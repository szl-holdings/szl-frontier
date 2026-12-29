/**
 * Operator run API as pure handlers: identity and the allow-list are passed
 * in, so every rule here is testable without a server. The routes under
 * src/routes/api/orchestrator/ only resolve the session and call these.
 */
import { sha256Hex } from "../receipt-envelope.ts";
import { isOperator, type OperatorBinding } from "../../auth/operators.ts";
import { reviewEvidence, verifyChain, type ReviewEvidence } from "./receipt-chain.ts";
import {
  ALLOWED_TARGETS,
  cancelRun,
  startRun,
  type EngineDeps,
} from "./engine.ts";
import type { RunRecord, StepRecord } from "./store.ts";

export const RUN_SCHEMA = "szl.frontier.orchestrator-run/v1";
export const LIST_LIMIT = 20;

export type HttpUser = { id: string; email: string | null };
export type HttpDeps = {
  engine: EngineDeps;
  user: HttpUser | null;
  allowlist: readonly OperatorBinding[];
  /** Start executing a queued run in the background. Called once per created run. */
  schedule: (runId: string) => void;
};
export type HttpResult = { status: number; body: Record<string, unknown> };

const envelope = (fields: Record<string, unknown>): Record<string, unknown> => ({
  schema: RUN_SCHEMA,
  productionAuthorization: false,
  authority: "NONE",
  ...fields,
});
// Opaque scope for browser drafts. Authorization always comes from the session.
const draftScope = (id: string) => sha256Hex(JSON.stringify(["orchestrator-draft/v1", id]));
const refuse = (status: number, error: string): HttpResult => ({ status, body: envelope({ error }) });

/** 401 for no session, 403 for a session that is not an allow-listed operator. */
function gate(deps: HttpDeps): { user: HttpUser } | HttpResult {
  if (!deps.user) return refuse(401, "UNAUTHENTICATED");
  if (!isOperator(deps.user, deps.allowlist)) return refuse(403, "NOT_OPERATOR");
  return { user: deps.user };
}

function summary(view: RunRecord, steps: StepRecord[], evidence: ReviewEvidence): Record<string, unknown> {
  return {
    id: view.id,
    task: evidence === "MISMATCH" ? "Saved task withheld" : view.task,
    target: view.target,
    state: view.state,
    failureCode: view.failureCode,
    evidence,
    latestReceipt: evidence === "MISMATCH" ? null : view.receipts.at(-1)?.digestSha256 ?? null,
    verdict: evidence === "MISMATCH" ? null : view.verdict,
    reviewReasons: evidence === "MISMATCH" ? [] : view.reviewReasons,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    callsUsed: evidence === "MISMATCH" ? null : view.lease.callsUsed,
    maxCalls: evidence === "MISMATCH" ? null : view.lease.maxCalls,
    executed: false,
    deferredSteps: steps.filter((step) => step.state === "DEFERRED_NO_WORKER").length,
  };
}

async function detail(deps: HttpDeps, run: RunRecord): Promise<Record<string, unknown>> {
  const steps = await deps.engine.store.getSteps(run.id);
  const chain = await verifyChain(run.receipts);
  const evidence = await reviewEvidence(run, steps, chain);
  return {
    ...summary(run, steps, evidence),
    steps: steps.map((step, index) => ({
      index: evidence === "MISMATCH" ? index : step.index,
      kind: step.kind,
      instruction: evidence === "MISMATCH" ? "" : step.instruction,
      state: step.state,
      output: evidence === "MISMATCH" ? null : step.output,
      executed: false,
    })),
    receipts: chain.ok && evidence !== "MISMATCH" ? run.receipts : [],
    chain,
  };
}

export async function handleCreate(deps: HttpDeps, body: unknown): Promise<HttpResult> {
  const who = gate(deps);
  if ("status" in who) return who;
  if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "INVALID_BODY");
  const { task, target, requestId, scope, ...rest } = body as {
    task?: unknown; target?: unknown; requestId?: unknown; scope?: unknown;
  };
  if (scope !== undefined && scope !== await draftScope(who.user.id)) return refuse(403, "OPERATOR_CHANGED");
  if (requestId !== undefined && (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId))) return refuse(400, "INVALID_BODY");
  if (typeof task !== "string" || Object.keys(rest).length > 0) return refuse(400, "INVALID_BODY");
  if (target !== undefined && typeof target !== "string") return refuse(400, "INVALID_BODY");

  const started = await startRun(deps.engine, {
    operatorId: who.user.id,
    operatorEmail: who.user.email ?? "",
    task,
    requestId,
    target: target ?? ALLOWED_TARGETS[0],
  });
  if (!started.ok) {
    const status = { RUN_LIMIT: 429, MODEL_DISABLED: 503, REQUEST_CONFLICT: 409 };
    return refuse(status[started.code as keyof typeof status] ?? 400, started.code);
  }
  if (started.replay) return { status: 200, body: envelope({ run: await detail(deps, started.run) }) };
  deps.schedule(started.run.id);
  return { status: 202, body: envelope({ run: await detail(deps, started.run) }) };
}

export async function handleList(deps: HttpDeps): Promise<HttpResult> {
  const who = gate(deps);
  if ("status" in who) return who;
  await deps.engine.store.expireStale(who.user.id, new Date(deps.engine.now()).toISOString());
  const runs = await deps.engine.store.listRuns(who.user.id, LIST_LIMIT);
  const summaries = await Promise.all(runs.map(async (run) => {
    const steps = await deps.engine.store.getSteps(run.id);
    const evidence = await reviewEvidence(run, steps, await verifyChain(run.receipts));
    return summary(run, steps, evidence);
  }));
  return {
    status: 200,
    body: envelope({ scope: await draftScope(who.user.id), canStart: deps.engine.admission() === null, runs: summaries }),
  };
}

export async function handleGet(deps: HttpDeps, runId: string): Promise<HttpResult> {
  const who = gate(deps);
  if ("status" in who) return who;
  await deps.engine.store.expireStale(who.user.id, new Date(deps.engine.now()).toISOString(), runId);
  const run = await deps.engine.store.getRun(runId);
  // Another operator's run is indistinguishable from a missing one.
  if (!run || run.operatorId !== who.user.id) return refuse(404, "NOT_FOUND");
  return { status: 200, body: envelope({ run: await detail(deps, run) }) };
}

export async function handleCancel(deps: HttpDeps, runId: string): Promise<HttpResult> {
  const who = gate(deps);
  if ("status" in who) return who;
  const cancelled = await cancelRun(deps.engine, runId, who.user.id);
  if (!cancelled.ok) {
    return refuse(cancelled.code === "NOT_FOUND" ? 404 : 409, cancelled.code);
  }
  const run = await deps.engine.store.getRun(runId);
  if (!run) return refuse(404, "NOT_FOUND");
  return { status: 200, body: envelope({ run: await detail(deps, run) }) };
}

/**
 * Run the same-site guard, then the handler, and turn any thrown error into a
 * refusal. Only short codes leave the server: error text is never echoed.
 */
export async function guarded(
  assertSameSite: () => void,
  work: () => Promise<HttpResult>,
): Promise<HttpResult> {
  try {
    assertSameSite();
  } catch {
    return refuse(403, "CROSS_SITE_BLOCKED");
  }
  try {
    return await work();
  } catch (err) {
    const e = err as { name?: unknown; status?: unknown; message?: unknown } | null;
    if (e?.name === "PreviewHttpError" && typeof e.status === "number" && typeof e.message === "string") {
      return refuse(e.status, e.message);
    }
    if (e?.status === 401) return refuse(401, "UNAUTHENTICATED");
    return refuse(503, "SERVER_UNAVAILABLE");
  }
}
