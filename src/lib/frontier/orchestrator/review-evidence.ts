// SPDX-License-Identifier: Apache-2.0
import { RECEIPT_ENVELOPE_SCHEMA, sha256Hex, stableCanonical } from "../receipt-envelope.ts";
import { verifyChain } from "./receipt-chain.ts";
import type { RunRecord, StepRecord } from "./store.ts";

export type ReviewEvidence = "MATCH" | "MISMATCH" | "UNREVIEWED";

/** Check the saved result against its unsigned receipts. No release authority is inferred. */
export async function reviewEvidence(run: RunRecord, steps: StepRecord[]): Promise<ReviewEvidence> {
  const links = run.receipts;
  const reviewed = ["PROPOSED", "COMPLETE", "DISPUTED"].includes(run.state);
  if (!reviewed) return "UNREVIEWED";
  if (!steps.length || links.length !== steps.length + 3 || run.failureCode !== null ||
      !(await verifyChain(links)).ok) return "MISMATCH";
  for (const link of links) {
    const body = link.payload.body as Record<string, unknown> | null;
    if (!body || body.runId !== run.id || link.schema !== RECEIPT_ENVELOPE_SCHEMA ||
        link.authority !== "NONE" || link.productionAuthorization !== false) return "MISMATCH";
  }

  const [plan] = links;
  const review = links[links.length - 2];
  const close = links[links.length - 1];
  const p = plan.payload.body as Record<string, unknown>;
  const r = review.payload.body as Record<string, unknown>;
  const c = close.payload.body as Record<string, unknown>;
  const instructions = steps.map(({ kind, instruction }) => ({ kind, instruction }));
  if (plan.kind !== "orchestrator-plan" || p.stepCount !== steps.length ||
      p.taskSha256 !== await sha256Hex(run.task) ||
      p.planSha256 !== await sha256Hex(stableCanonical(instructions))) return "MISMATCH";

  for (const [i, step] of steps.entries()) {
    const link = links[i + 1];
    const body = link.payload.body as Record<string, unknown>;
    const proposal = step.kind === "code";
    if ((!proposal && step.kind !== "analysis") || step.index !== i || step.runId !== run.id ||
        step.state !== (proposal ? "PROPOSED" : "DONE") || typeof step.output !== "string" ||
        link.kind !== (proposal ? "orchestrator-proposal" : "orchestrator-analysis") ||
        body.executed !== false || body.stepIndex !== i || body.model !== p.model ||
        body.outputSha256 !== await sha256Hex(step.output)) return "MISMATCH";
  }
  const outcome = run.verdict !== "AGREE" ? "DISPUTED" :
    steps.some(step => step.kind === "code") ? "PROPOSED" : "COMPLETE";
  if (!run.verdict || !["AGREE", "DISAGREE", "ABSTAIN"].includes(run.verdict) ||
      run.state !== outcome || review.kind !== "orchestrator-review" ||
      r.verdict !== run.verdict || r.reasonsSha256 !== await sha256Hex(stableCanonical(run.reviewReasons)) ||
      close.kind !== "orchestrator-close" || c.state !== run.state || c.verdict !== run.verdict ||
      c.failureCode !== null || c.callsUsed !== run.lease.callsUsed) return "MISMATCH";
  return "MATCH";
}
