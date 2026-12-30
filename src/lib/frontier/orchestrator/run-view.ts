/** Display rules for the orchestrator Runs panel. Pure, so they are tested without a browser. */

import type { ReviewEvidence } from "./receipt-chain.ts";

export const RUN_SCHEMA = "szl.frontier.orchestrator-run/v1";

export type RunSummary = {
  evidence?: ReviewEvidence;
  latestReceipt?: string | null;
  executed: false;
  id: string;
  task: string;
  target: string;
  state: string;
  failureCode: string | null;
  verdict: string | null;
  reviewReasons: string[];
  createdAt: string;
  updatedAt: string;
  callsUsed: number | null;
  maxCalls: number | null;
  deferredSteps?: number;
};
export type RunStep = {
  executed: false;
  index: number;
  kind: "analysis" | "code";
  instruction: string;
  state: string;
  output: string | null;
};
export type RunDetail = RunSummary & {
  steps: RunStep[];
  receipts: {
    kind: string;
    digestSha256: string;
    payload?: { body?: { completion?: Record<string, unknown> } };
  }[];
  chain: { ok: boolean };
};
type StageUsage = {
  stage: string;
  worker: "Kimi K3.1 Pro" | "Nemotron 3.5 Super";
  attempts: number;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
};

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Derive accounting exclusively from the server's matched detail snapshot.
 * A partial run can reserve attempts without returning completion metadata.
 * Do not report an apparent zero or partial total for such a run. */
export function stageUsage(detail: RunDetail): StageUsage[] | null {
  if (detail.evidence !== "MATCHED" || !detail.chain.ok || !detail.steps.length ||
      detail.receipts.length !== detail.steps.length + 3 ||
      detail.receipts.at(-1)?.kind !== "orchestrator-close" ||
      detail.receipts.at(-1)?.digestSha256 !== detail.latestReceipt) return null;
  const rows: StageUsage[] = [];
  let attempts = 0;
  for (const [index, link] of detail.receipts.slice(0, -1).entries()) {
    const review = index === detail.steps.length + 1;
    const step = detail.steps[index - 1];
    const stage = review ? "Review" : index === 0 ? "Plan" : step.kind === "code" ? "Proposal" : "Analysis";
    const model = review ? "nemotron-3.5-super" : "kimi-k3.1-pro";
    const c = link.payload?.body?.completion;
    if (link.kind !== `orchestrator-${stage.toLowerCase()}` || !c ||
        (c.model !== model && c.model !== model + ":cloud")) return null;
    const calls = count(c.attempts);
    if (!calls || !Number.isSafeInteger(attempts + calls)) return null;
    attempts += calls;
    rows.push({
      stage: index === 0 || review ? stage : `${index}. ${stage}`,
      worker: review ? "Nemotron 3.5 Super" : "Kimi K3.1 Pro",
      attempts: calls, latencyMs: count(c.latencyMs),
      inputTokens: count(c.inputTokens), outputTokens: count(c.outputTokens),
    });
  }
  return attempts === detail.callsUsed ? rows : null;
}

/** Count attempts beyond the first for each model call. The client timer
 * already includes retry waits. Never impute a duration for an old receipt. */
export function stageTotals(rows: readonly Pick<StageUsage, "attempts" | "latencyMs">[]) {
  if (!rows.length) return null;
  let attempts = 0;
  let timeMs: number | null = 0;
  for (const row of rows) {
    const n = count(row.attempts);
    if (!n || !Number.isSafeInteger(attempts + n)) return null;
    attempts += n;
    const ms = count(row.latencyMs);
    if (ms === null || timeMs === null || !Number.isSafeInteger(timeMs + ms)) timeMs = null;
    else timeMs += ms;
  }
  return { retries: attempts - rows.length, timeMs };
}

/** Token counts cover the accepted replies. Omit the entire total when a
 * counter is absent or the sum cannot be represented exactly. */
export function totalTokens(rows: readonly Pick<StageUsage, "inputTokens" | "outputTokens">[]): number | null {
  if (!rows.length) return null;
  let total = 0;
  for (const row of rows) {
    for (const counter of [row.inputTokens, row.outputTokens]) {
      const value = count(counter);
      if (value === null || !Number.isSafeInteger(total + value)) return null;
      total += value;
    }
  }
  return total;
}

export type RunEnvelope = { scope?: string; canStart?: boolean; error?: string; run?: RunDetail; runs?: RunSummary[] };

/** Accept a server reply only when it carries the non-authorizing envelope. */
export function readRunEnvelope(input: unknown): RunEnvelope | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const data = input as Record<string, unknown>;
  if (data.schema !== RUN_SCHEMA) return null;
  if (data.productionAuthorization !== false || data.authority !== "NONE") return null;
  if (data.scope !== undefined && (typeof data.scope !== "string" || !/^[a-f0-9]{64}$/.test(data.scope))) return null;
  if (data.error !== undefined && typeof data.error !== "string") return null;
  if (data.canStart !== undefined && typeof data.canStart !== "boolean") return null;
  if (data.runs !== undefined && (!Array.isArray(data.runs) || !data.runs.every(validSummary))) return null;
  if (data.run !== undefined && !validDetail(data.run)) return null;
  return data as RunEnvelope;
}

function validSummary(value: unknown): value is RunSummary {
  const row = value as RunSummary | undefined;
  if (!row || row.executed !== false || typeof row.id !== "string" || !row.id ||
      typeof row.task !== "string" || typeof row.target !== "string" ||
      !(isActiveState(row.state) || ["FAILED", "CANCELLED", "COMPLETE", "DISPUTED", "PROPOSED"].includes(row.state)) ||
      !["MATCHED", "MISMATCH", "INCOMPLETE"].includes(row.evidence ?? "") ||
      typeof row.updatedAt !== "string" || !Number.isFinite(Date.parse(row.updatedAt)) ||
      typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt)) ||
      !Array.isArray(row.reviewReasons) || !row.reviewReasons.every(r => typeof r === "string") ||
      !(row.failureCode === null || typeof row.failureCode === "string") ||
      !(row.verdict === null || ["AGREE", "DISAGREE", "ABSTAIN"].includes(row.verdict))) return false;
  if (row.evidence === "MISMATCH") {
    return row.verdict === null && row.reviewReasons.length === 0 && row.latestReceipt === null &&
      row.callsUsed === null && row.maxCalls === null;
  }
  if (row.callsUsed === null || row.maxCalls === null || !Number.isInteger(row.callsUsed) ||
      !Number.isInteger(row.maxCalls) || row.callsUsed < 0 || row.callsUsed > row.maxCalls) return false;
  if (row.evidence === "MATCHED") {
    return row.failureCode === null && !!row.latestReceipt && (row.state === "DISPUTED"
      ? row.verdict === "DISAGREE" || row.verdict === "ABSTAIN"
      : (row.state === "COMPLETE" || row.state === "PROPOSED") && row.verdict === "AGREE");
  }
  return true;
}

function validDetail(value: unknown): value is RunDetail {
  if (!validSummary(value)) return false;
  const row = value as RunDetail;
  return Array.isArray(row.steps) && row.steps.every((s, index) => s?.executed === false &&
    s.index === index && ["code", "analysis"].includes(s.kind) && typeof s.state === "string" &&
    typeof s.instruction === "string" && (s.output === null || typeof s.output === "string")) &&
    Array.isArray(row.receipts) && typeof row.chain?.ok === "boolean" &&
    (row.evidence === "MISMATCH"
      ? row.receipts.length === 0 && row.steps.every(step => step.output === null)
      : row.chain.ok && row.receipts.every(link => typeof link?.kind === "string" &&
        typeof link.digestSha256 === "string" && /^[a-f0-9]{64}$/.test(link.digestSha256)) &&
        (row.receipts.at(-1)?.digestSha256 ?? null) === row.latestReceipt &&
        (row.evidence !== "MATCHED" || (row.steps.length > 0 && row.receipts.length === row.steps.length + 3)));
}

const REFUSALS: Record<string, string> = {
  UNAUTHENTICATED: "Sign in to start or view runs.",
  OPERATOR_CHANGED: "Your signed-in account changed. Refresh before starting another run.",
  NOT_OPERATOR: "Your account is not on the operator list for the orchestrator.",
  CROSS_SITE_BLOCKED: "This request came from another site and was blocked.",
  MODEL_DISABLED: "Model requests are disabled. You can still read existing runs.",
  REQUEST_CONFLICT: "This submission ID already belongs to another task.",
  RUN_LIMIT: "You already have two runs in progress. Wait for one to finish or cancel it.",
  TASK_EMPTY: "Enter a task first.",
  TASK_TOO_LONG: "The task is too long. Keep it under 4,000 characters.",
  TARGET_DENIED: "That repository is not on the orchestrator allow-list.",
  INVALID_BODY: "The request was not understood.",
  NOT_FOUND: "That run was not found.",
  ALREADY_TERMINAL: "That run has already finished.",
  SERVER_UNAVAILABLE: "The orchestrator is unavailable right now. Try again shortly.",
};

export function refusalMessage(status: number, code: string | null | undefined): string {
  return (code && REFUSALS[code]) || `The server refused the request (HTTP ${status}).`;
}

const FAILURES: Record<string, string> = {
  INTERRUPTED: "interrupted, the run stopped responding",
  MODEL_DISABLED: "model requests are disabled",
  MODEL_CLOUD_DISABLED: "cloud requests are disabled",
  MODEL_BAD_ENDPOINT: "the provider endpoint is unavailable",
  MODEL_NO_API_KEY: "the model key is not configured",
  MODEL_HTTP_STATUS: "the model provider refused the request",
  MODEL_TIMEOUT: "the model provider timed out",
  MODEL_DEADLINE: "the model provider took too long",
  MODEL_RETRY_AFTER_LIMIT: "the provider requested a longer wait than this run allows",
  MODEL_RETRY_AFTER_INVALID: "the provider returned an invalid retry interval",
  MODEL_RETRIES_EXHAUSTED: "the model provider was unavailable",
  MODEL_INCOMPLETE: "the model answer was cut off",
  MODEL_EMPTY: "the model returned nothing",
  MODEL_BAD_RESPONSE: "the model provider sent an unreadable answer",
  PLAN_UNPARSEABLE: "the planner did not return a valid plan",
  PLAN_EMPTY: "the planner returned an empty plan",
  PLAN_TOO_LONG: "the plan had more than eight steps",
  PLAN_BAD_STEP: "the plan had an invalid step",
  REVIEW_UNPARSEABLE: "the reviewer did not return a valid verdict",
  LEASE_EXHAUSTED: "the run reached its model call limit",
  LEASE_EXPIRED: "the run ran out of time",
  INTERNAL_ERROR: "an internal error stopped the run",
};

export type BadgeTone = "default" | "allow" | "deny" | "pending";

export function stateBadge(
  state: string,
  failureCode: string | null,
  deferredSteps = 0,
): { label: string; tone: BadgeTone } {
  switch (state) {
    case "PROPOSED":
      return { label: "Reviewed proposal · unexecuted", tone: "pending" };
    case "COMPLETE":
      // The reviewer agreed, but code steps were only planned: never show that as done.
      return deferredSteps > 0
        ? { label: "Reviewed: code steps not executed", tone: "pending" }
        : { label: "Complete", tone: "allow" };
    case "DISPUTED":
      return { label: "Disputed by reviewer", tone: "deny" };
    case "CANCELLED":
      return { label: "Cancelled", tone: "default" };
    case "FAILED":
      return {
        label: `Failed: ${(failureCode && FAILURES[failureCode]) || failureCode || "unknown reason"}`,
        tone: "deny",
      };
    default:
      return { label: state.charAt(0) + state.slice(1).toLowerCase(), tone: "pending" };
  }
}

export function isActiveState(state: string): boolean {
  return ["QUEUED", "PLANNING", "WORKING", "REVIEWING"].includes(state);
}

export function stepNote(state: string): string | null {
  if (state === "PROPOSED") return "Proposal only. No code has run.";
  if (state === "DEFERRED_NO_WORKER") return "Not executed: code worker not yet available";
  if (state === "PENDING") return "Waiting";
  if (state === "FAILED") return "Failed";
  return null;
}

export function reviewBadge(run: RunSummary): ReturnType<typeof stateBadge> {
  if (run.evidence === "MISMATCH") return { label: "Receipt mismatch", tone: "deny" };
  if (["COMPLETE", "PROPOSED", "DISPUTED"].includes(run.state) && run.evidence !== "MATCHED") {
    return { label: "Review unconfirmed", tone: "pending" };
  }
  if (run.state === "DISPUTED" && run.verdict === "ABSTAIN") {
    return { label: "Reviewer abstained", tone: "pending" };
  }
  return stateBadge(run.state, run.failureCode, run.deferredSteps ?? 0);
}

export function evidenceLabel(run: RunDetail): string {
  if (!run.chain.ok || run.evidence === "MISMATCH") return "Receipt mismatch. Review withheld.";
  if (run.evidence === "MATCHED") return "Recorded review matches the task and outputs. Unsigned.";
  if (run.receipts.length === 0) return "No receipts yet.";
  return "No complete review confirmed.";
}

/** Never let an earlier detail request overrule a more recent list snapshot. */
export function sameSnapshot(row: RunSummary, detail: RunDetail | null): detail is RunDetail {
  return !!detail && row.id === detail.id && row.updatedAt === detail.updatedAt &&
    row.task === detail.task && row.target === detail.target && row.state === detail.state &&
    row.evidence === detail.evidence && row.latestReceipt === detail.latestReceipt &&
    row.verdict === detail.verdict && row.callsUsed === detail.callsUsed;
}

/** A momentary list failure should not retire the refresh loop. */
export function pollDelay(transientFailures: number, active: boolean): number | null {
  if (transientFailures > 0) return Math.min(30_000, 3_000 * 2 ** Math.min(transientFailures - 1, 4));
  return active ? 3_000 : null;
}
