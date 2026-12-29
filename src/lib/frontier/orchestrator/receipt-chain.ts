/** Hash-chained receipts for orchestrator runs. A chain proves order and integrity, never authority. */
import {
  assertEnvelopeHolds,
  sealReceipt,
  sha256Hex,
  stableCanonical,
  type ReceiptEnvelope,
  type ReceiptKind,
} from "../receipt-envelope.ts";

import { MAX_PLAN_STEPS } from "./parse.ts";
import type { RunRecord, StepRecord } from "./store.ts";

export type ChainedPayload<T> = { prevDigestSha256: string | null; index: number; body: T };
export type ChainLink<T = unknown> = ReceiptEnvelope<ChainedPayload<T>>;

export type ChainVerdict =
  | { ok: true }
  | { ok: false; index: number; code: "MALFORMED_LINK" | "DIGEST_MISMATCH" | "PREV_MISMATCH" | "INDEX_MISMATCH" };

export async function chainReceipt<T>(opts: {
  kind: ReceiptKind;
  body: T;
  prev: ChainLink | null;
  producedAt?: string;
}): Promise<ChainLink<T>> {
  return sealReceipt<ChainedPayload<T>>({
    kind: opts.kind,
    producedAt: opts.producedAt,
    payload: {
      prevDigestSha256: opts.prev ? opts.prev.digestSha256 : null,
      index: opts.prev ? opts.prev.payload.index + 1 : 0,
      body: opts.body,
    },
  });
}

export async function verifyChain(chain: ChainLink[]): Promise<ChainVerdict> {
  if (!Array.isArray(chain)) return { ok: false, index: 0, code: "MALFORMED_LINK" };
  let prevDigest: string | null = null;
  for (let i = 0; i < chain.length; i++) {
    const link = chain[i];
    let digest: string;
    try {
      assertEnvelopeHolds(link);
      if (link.payload.index !== i) return { ok: false, index: i, code: "INDEX_MISMATCH" };
      digest = await sha256Hex(stableCanonical(link.payload));
    } catch {
      return { ok: false, index: i, code: "MALFORMED_LINK" };
    }
    if (digest !== link.digestSha256) {
      return { ok: false, index: i, code: "DIGEST_MISMATCH" };
    }
    if (link.payload.prevDigestSha256 !== prevDigest) {
      return { ok: false, index: i, code: "PREV_MISMATCH" };
    }
    prevDigest = link.digestSha256;
  }
  return { ok: true };
}

export type ReviewEvidence = "MATCHED" | "MISMATCH" | "INCOMPLETE";

const validDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value);

function modelId(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.trim() !== value) return null;
  const id = value.toLowerCase().replace(/:cloud$/, "");
  return id && !id.endsWith(":cloud") ? id : null;
}

/** Only compare a closed review with the persisted text. An intact prefix
 * on a cancelled or failed run is useful history, never a complete review.
 * These are unsigned consistency checks, not independent execution evidence.
 */
export async function reviewEvidence(
  run: RunRecord,
  steps: StepRecord[],
  chain: ChainVerdict,
): Promise<ReviewEvidence> {
  if (!chain.ok) return "MISMATCH";
  if (!["PROPOSED", "COMPLETE", "DISPUTED"].includes(run.state)) return "INCOMPLETE";
  const links = run.receipts;
  if (!steps.length || steps.length > MAX_PLAN_STEPS || links.length !== steps.length + 3 ||
      run.failureCode !== null || !Array.isArray(run.reviewReasons) ||
      !run.reviewReasons.every((reason) => typeof reason === "string")) return "MISMATCH";

  // A plan, one result per ordered step, one independent review, one close.
  const bodyAt = (index: number, kind: ReceiptKind) => {
    const link = links[index];
    const body = link.payload.body as Record<string, unknown> | null;
    if (link.kind !== kind || !body || body.runId !== run.id) throw new Error("LINK_MISMATCH");
    if (kind !== "orchestrator-close" && !validDigest(body.completionDigestSha256)) {
      throw new Error("MISSING_COMPLETION");
    }
    return body;
  };
  try {
    const plan = bodyAt(0, "orchestrator-plan");
    const planner = modelId(plan.model);
    const instructions = steps.map(({ kind, instruction }) => ({ kind, instruction }));
    if (!planner || plan.stepCount !== steps.length ||
        plan.taskSha256 !== await sha256Hex(run.task) ||
        plan.planSha256 !== await sha256Hex(stableCanonical(instructions))) return "MISMATCH";
    // Older plans did not record a target. Keep them readable without a match claim.
    if (plan.target !== undefined && plan.target !== run.target) return "MISMATCH";
    for (const [i, step] of steps.entries()) {
      const code = step.kind === "code";
      const row = bodyAt(i + 1, code ? "orchestrator-proposal" : "orchestrator-analysis");
      if (step.runId !== run.id || step.index !== i || row.stepIndex !== i ||
          (!code && step.kind !== "analysis") || step.state !== (code ? "PROPOSED" : "DONE") ||
          typeof step.output !== "string" || !step.output.trim() || row.executed !== false ||
          row.model !== plan.model || row.outputSha256 !== await sha256Hex(step.output)) return "MISMATCH";
    }
    const review = bodyAt(steps.length + 1, "orchestrator-review");
    const reviewer = modelId(review.model);
    if (!reviewer || reviewer === planner || !run.verdict ||
        !["AGREE", "DISAGREE", "ABSTAIN"].includes(run.verdict) ||
        review.verdict !== run.verdict ||
        review.reasonsSha256 !== await sha256Hex(stableCanonical(run.reviewReasons))) return "MISMATCH";
    const close = bodyAt(steps.length + 2, "orchestrator-close");
    const expected = run.verdict !== "AGREE" ? "DISPUTED"
      : steps.some((step) => step.kind === "code") ? "PROPOSED" : "COMPLETE";
    const used = run.lease.callsUsed;
    if (close.state !== expected || run.state !== expected || close.verdict !== run.verdict ||
        close.failureCode !== null || close.callsUsed !== used || !Number.isSafeInteger(used) ||
        used < steps.length + 2 || used > run.lease.maxCalls) return "MISMATCH";
    return plan.target === undefined ? "INCOMPLETE" : "MATCHED";
  } catch {
    return "MISMATCH";
  }
}
