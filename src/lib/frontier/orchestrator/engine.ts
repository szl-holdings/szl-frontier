/**
 * Orchestrator run engine: one planner model, one independent reviewer model.
 *
 * Operator task -> planner writes a strict JSON plan -> analysis steps are
 * answered by the planner model, code is proposed as inert text -> the reviewer returns AGREE / DISAGREE / ABSTAIN. The verdict
 * is advisory and cannot execute code. Every model
 * call is counted against the run's lease, and every stage appends a
 * hash-only receipt to the run's chain. Nothing here grants authority.
 */
import type { OllamaRequest, OllamaResult } from "../../ai/ollama-client.ts";
import { isPersistableText } from "../../persistable-text.ts";
import { consumeCall, issueEvaluationLease, LeaseError } from "../leases.ts";
import { sha256Hex, stableCanonical, type ReceiptKind } from "../receipt-envelope.ts";
import { chainReceipt, hasReviewReasons, REQUEST_VERSION, DEFAULT_PLANNER_MODEL, DEFAULT_REVIEWER_MODEL, planRequest, workerRequest, reviewRequest, type ChainLink } from "./receipt-chain.ts";
import {
  parsePlan,
  parseVerdict,
  type Verdict,
} from "./parse.ts";
import {
  isTerminal,
  STALE_AFTER_MS,
  type RunPatch,
  type RunRecord,
  type RunState,
  type RunStore,
  type StepRecord,
} from "./store.ts";

export { DEFAULT_PLANNER_MODEL, DEFAULT_REVIEWER_MODEL };
export const MAX_CALLS_PER_RUN = 10; // plan + eight steps + review, including retries
export const MAX_ACTIVE_RUNS = 2;
export const MAX_TASK_CHARS = 4000;
export { STALE_AFTER_MS };
export const LEASE_TTL_SECONDS = 3600;
export const ALLOWED_TARGETS: readonly string[] = ["szl-holdings/szl-frontier"];

export type EngineDeps = {
  store: RunStore;
  complete: (req: OllamaRequest, beforeAttempt: () => Promise<void>) => Promise<OllamaResult>;
  admission: () => string | null;
  now: () => number;
  newId: () => string;
  plannerModel?: string;
  reviewerModel?: string;
};

export type StartInput = { operatorId: string; operatorEmail: string; task: string; target: string; requestId?: string };
export type StartRefusal = "TASK_EMPTY" | "TASK_TOO_LONG" | "TARGET_DENIED" | "RUN_LIMIT" | "SAME_MODEL" | "MODEL_DISABLED" | "INVALID_BODY" | "REQUEST_CONFLICT";
export type StartResult = { ok: true; run: RunRecord; replay?: boolean } | { ok: false; code: StartRefusal };

const models = (deps: EngineDeps) => ({
  planner: deps.plannerModel ?? DEFAULT_PLANNER_MODEL,
  reviewer: deps.reviewerModel ?? DEFAULT_REVIEWER_MODEL,
});
const isoNow = (deps: EngineDeps): string => new Date(deps.now()).toISOString();

/** A non-terminal run untouched for longer than the stale window reads as interrupted. */
export function withStaleCheck(run: RunRecord, nowMs: number): RunRecord {
  if (isTerminal(run.state)) return run;
  if (nowMs - Date.parse(run.updatedAt) <= STALE_AFTER_MS) return run;
  return { ...run, state: "FAILED", failureCode: "INTERRUPTED" };
}

export async function startRun(deps: EngineDeps, input: StartInput): Promise<StartResult> {
  const task = input.task.trim();
  if (!isPersistableText(task)) return { ok: false, code: "INVALID_BODY" };
  if (!task) return { ok: false, code: "TASK_EMPTY" };
  if (task.length > MAX_TASK_CHARS) return { ok: false, code: "TASK_TOO_LONG" };
  if (!ALLOWED_TARGETS.includes(input.target)) return { ok: false, code: "TARGET_DENIED" };
  const { planner, reviewer } = models(deps);
  if (deps.admission() !== null) return { ok: false, code: "MODEL_DISABLED" };
  if (planner.replace(/:cloud$/, "") === reviewer.replace(/:cloud$/, "")) return { ok: false, code: "SAME_MODEL" };

  const nowIso = isoNow(deps);
  await deps.store.expireStale(input.operatorId, nowIso);
  const id = input.requestId
    ? await sha256Hex(stableCanonical([input.operatorId, input.requestId]))
    : deps.newId();
  const run: RunRecord = {
    id,
    operatorId: input.operatorId,
    operatorEmail: input.operatorEmail,
    task,
    target: input.target,
    state: "QUEUED",
    failureCode: null,
    verdict: null,
    reviewReasons: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    lease: issueEvaluationLease({
      capability: "orchestrator.run",
      subject: input.operatorId,
      scope: ["orchestrator"],
      ttlSeconds: LEASE_TTL_SECONDS,
      maxCalls: MAX_CALLS_PER_RUN,
      allowedTargets: [input.target],
      nowIso,
    }),
    receipts: [],
  };
  // The store admits the run only while the operator is under the limit, atomically.
  if (!(await deps.store.createRunWithinLimit(run, MAX_ACTIVE_RUNS))) {
    if (input.requestId) {
      const prior = await deps.store.getRun(id);
      if (prior && prior.operatorId === input.operatorId) {
        if (prior.task !== task || prior.target !== input.target) return {ok:false, code:"REQUEST_CONFLICT"};
        return {ok:true, run:prior, replay:true};
      }
    }
    return { ok: false, code: "RUN_LIMIT" };
  }
  return { ok: true, run };
}

export type CancelResult = { ok: true } | { ok: false; code: "NOT_FOUND" | "ALREADY_TERMINAL" };

export async function cancelRun(deps: EngineDeps, runId: string, operatorId: string): Promise<CancelResult> {
  const at = isoNow(deps);
  await deps.store.expireStale(operatorId, at, runId);
  const run = await deps.store.getRun(runId);
  if (!run || run.operatorId !== operatorId) return { ok: false, code: "NOT_FOUND" };
  // Conditional write: a run that finished in the meantime is never overwritten.
  const cancelled = await deps.store.updateRunIfActive(runId, {
    state: "CANCELLED",
    updatedAt: at,
  });
  return cancelled ? { ok: true } : { ok: false, code: "ALREADY_TERMINAL" };
}

/** Thrown inside executeRun to end the run with a failure code. */
class RunFailure extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
/** Thrown when the run was cancelled (or otherwise ended) underneath the executor. */
class RunStopped extends Error {}

export async function executeRun(deps: EngineDeps, runId: string): Promise<void> {
  const first = await deps.store.getRun(runId);
  if (!first || first.state !== "QUEUED") return;
  const { planner, reviewer } = models(deps);
  const { store } = deps;
  let heartbeat = Date.parse(first.updatedAt);
  const stamp = () => new Date(Math.max(heartbeat, deps.now())).toISOString();
  const freshStamp = async () => {
    const at = stamp();
    if (Date.parse(at) - heartbeat > STALE_AFTER_MS) {
      await store.expireStale(first.operatorId, at, runId);
      throw new RunStopped();
    }
    return at;
  };
  let lease = first.lease;
  let receipts: ChainLink[] = first.receipts;

  /**
   * Every write to the run goes through here: it lands only while the run is
   * still active. Once the run is cancelled or reaped, the executor stops and
   * nothing more is recorded.
   */
  const write = async (patch: RunPatch): Promise<void> => {
    const updatedAt = await freshStamp();
    const written = await store.updateRunIfActive(runId, { ...patch, updatedAt });
    if (!written) throw new RunStopped();
    heartbeat = Date.parse(updatedAt);
  };
  const advance = (state: RunState): Promise<void> => write({ state });
  const link = (kind: ReceiptKind, body: Record<string, unknown>): Promise<ChainLink> =>
    chainReceipt({
      kind,
      body: { runId, ...body },
      prev: receipts.at(-1) ?? null,
      producedAt: stamp(),
    });
  const receipt = async (kind: ReceiptKind, body: Record<string, unknown>): Promise<void> => {
    const next = [...receipts, await link(kind, body)];
    await write({ receipts: next });
    receipts = next;
  };
  // The client invokes this immediately before each HTTP attempt, including retries.
  const beforeAttempt = async (): Promise<void> => {
    if (deps.admission() !== null) throw new RunFailure("MODEL_DISABLED");
    let charged;
    try {
      charged = consumeCall(lease, first.target, stamp());
    } catch (err) {
      throw new RunFailure(err instanceof LeaseError ? err.code : "LEASE_ERROR");
    }
    await write({ lease: charged });
    // Recheck after a slow reservation. A cancellation can win while the
    // database acknowledgement is in flight. Never refund an uncertain call.
    const reserved = await store.getRun(runId);
    if (!reserved || isTerminal(reserved.state)) throw new RunStopped();
    if (deps.admission() !== null) throw new RunFailure("MODEL_DISABLED");
    await freshStamp();
    lease = charged;
  };
  const call = async (req: OllamaRequest) => {
    const result = await deps.complete(req, beforeAttempt);
    await write({}); // the run may have been cancelled while the model was answering
    if (!result.ok) throw new RunFailure(`MODEL_${result.code}`);
    if (!isPersistableText(result.text)) throw new RunFailure("MODEL_BAD_RESPONSE");
    return result;
  };
  /** The close receipt and the final state are one write, so they cannot disagree. */
  const close = async (
    state: RunState,
    failureCode: string | null,
    verdict: Verdict | null,
    reasons: string[],
  ): Promise<void> => {
    const next = [
      ...receipts,
      await link("orchestrator-close", { state, failureCode, verdict, callsUsed: lease.callsUsed }),
    ];
    await write({ receipts: next, state, failureCode, verdict, reviewReasons: reasons });
    receipts = next;
  };

  // Only a confirmed claimant may record a terminal outcome.
  const claimedAt = stamp();
  if (!(await store.claimRun(runId, claimedAt))) return;
  heartbeat = Date.parse(claimedAt);
  try {
    if (deps.admission() !== null) throw new RunFailure("MODEL_DISABLED");
    if (planner.replace(/:cloud$/, "") === reviewer.replace(/:cloud$/, "")) throw new RunFailure("SAME_MODEL");
    const planned = await call(planRequest(planner, first.task));
    const plan = parsePlan(planned.text);
    if (!plan.ok) throw new RunFailure(plan.code);
    const steps: StepRecord[] = plan.steps.map((step, index) => ({
      runId,
      index,
      kind: step.kind,
      instruction: step.instruction,
      state: "PENDING",
      output: null,
    }));
    await freshStamp();
    await store.putSteps(runId, steps);
    await receipt("orchestrator-plan", {
      requestVersion: REQUEST_VERSION,
      model: planner,
      target: first.target,
      taskSha256: await sha256Hex(first.task),
      planSha256: await sha256Hex(stableCanonical(plan.steps)),
      stepCount: steps.length,
      completionDigestSha256: planned.receipt.digestSha256,
      completion: planned.receipt.payload,
    });

    await advance("WORKING");
    for (const step of steps) {
      const proposal = step.kind === "code";
      let answered;
      try {
        answered = await call(workerRequest(planner, first.task, step));
      } catch (err) {
        // Only a real failure marks the step; a cancelled run is left as it was.
        if (err instanceof RunFailure) {
          await freshStamp();
          await store.updateStep(runId, step.index, { state: "FAILED" }).catch(() => undefined);
        }
        throw err;
      }
      step.state = proposal ? "PROPOSED" : "DONE";
      step.output = answered.text;
      const next = [...receipts, await link(proposal ? "orchestrator-proposal" : "orchestrator-analysis", {
        executed: false,
        model: planner,
        stepIndex: step.index,
        outputSha256: await sha256Hex(answered.text),
        completionDigestSha256: answered.receipt.digestSha256,
        completion: answered.receipt.payload,
      })];
      const savedAt = await freshStamp();
      if (!(await store.commitStep(runId, step, next, savedAt))) throw new RunStopped();
      heartbeat = Date.parse(savedAt);
      receipts = next;
    }

    await advance("REVIEWING");
    const reviewed = await call(reviewRequest(reviewer, first.task, steps));
    const verdict = parseVerdict(reviewed.text);
    if (!verdict.ok) throw new RunFailure(verdict.code);
    if (!hasReviewReasons(verdict.reasons)) throw new RunFailure("REVIEW_UNPARSEABLE");
    await receipt("orchestrator-review", {
      model: reviewer,
      verdict: verdict.verdict,
      reasonsSha256: await sha256Hex(stableCanonical(verdict.reasons)),
      completionDigestSha256: reviewed.receipt.digestSha256,
      completion: reviewed.receipt.payload,
    });
    const finalState: RunState = verdict.verdict !== "AGREE" ? "DISPUTED"
      : steps.some(step => step.kind === "code") ? "PROPOSED" : "COMPLETE";
    await close(finalState, null, verdict.verdict, verdict.reasons);
  } catch (err) {
    if (err instanceof RunStopped) return;
    const code = err instanceof RunFailure ? err.code : "INTERNAL_ERROR";
    try {
      // A successful database write can lose its acknowledgement. Close from
      // the stored chain so a late error cannot erase a committed proposal.
      const saved = await store.getRun(runId);
      if (!saved || isTerminal(saved.state)) return;
      heartbeat = Math.max(heartbeat, Date.parse(saved.updatedAt));
      lease = saved.lease;
      receipts = saved.receipts;
      await close("FAILED", code, null, []);
    } catch {
      // The run ended underneath us or storage is down; the stale check covers it.
    }
  }
}
