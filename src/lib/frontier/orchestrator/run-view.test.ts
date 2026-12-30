import { test } from "node:test";
import assert from "node:assert/strict";
import { sameSnapshot, pollDelay, stageTotals, stageUsage, totalTokens, type RunDetail, isActiveState, readRunEnvelope, refusalMessage, stateBadge, stepNote } from "./run-view.ts";

const envelope = (extra: Record<string, unknown>) => ({ schema: "szl.frontier.orchestrator-run/v1", productionAuthorization: false, authority: "NONE", ...extra });

test("only responses that carry the non-authorizing envelope are accepted", () => {
  assert.equal(readRunEnvelope(envelope({ runs: [] }))?.runs?.length, 0);
  for (const bad of [null, [], "x", { runs: [] }, envelope({ productionAuthorization: true }), envelope({ authority: "OPERATOR" }), { ...envelope({}), schema: "other" }]) {
    assert.equal(readRunEnvelope(bad), null);
  }
});

test("invalid list or detail shapes cannot reach the Runs panel", () => {
  for (const bad of [
    { runs: {} }, { runs: [null] }, { run: { id: "missing-fields" } },
    { canStart: "true" }, { error: {} }, { runs: [{ executed: true }] },
  ]) assert.equal(readRunEnvelope(envelope(bad)), null);
});

test("each refusal has its own plain message", () => {
  assert.match(refusalMessage(401, "UNAUTHENTICATED"), /Sign in/);
  assert.match(refusalMessage(403, "NOT_OPERATOR"), /not on the operator list/);
  assert.match(refusalMessage(403, "CROSS_SITE_BLOCKED"), /another site/);
  assert.match(refusalMessage(429, "RUN_LIMIT"), /two runs/);
  assert.match(refusalMessage(400, "TASK_TOO_LONG"), /4,000/);
  assert.match(refusalMessage(400, "TASK_EMPTY"), /Enter a task/);
  assert.match(refusalMessage(503, "SERVER_UNAVAILABLE"), /unavailable/);
  assert.match(refusalMessage(500, null), /HTTP 500/);
});

test("run states map to a label and tone", () => {
  assert.deepEqual(stateBadge("COMPLETE", null), { label: "Complete", tone: "allow" });
  assert.deepEqual(stateBadge("DISPUTED", null), { label: "Disputed by reviewer", tone: "deny" });
  assert.deepEqual(stateBadge("CANCELLED", null), { label: "Cancelled", tone: "default" });
  assert.deepEqual(stateBadge("PLANNING", null), { label: "Planning", tone: "pending" });
  assert.deepEqual(stateBadge("FAILED", "INTERRUPTED"), { label: "Failed: interrupted, the run stopped responding", tone: "deny" });
  assert.deepEqual(stateBadge("FAILED", "MODEL_NO_API_KEY"), { label: "Failed: the model key is not configured", tone: "deny" });
  assert.deepEqual(stateBadge("FAILED", "PLAN_UNPARSEABLE"), { label: "Failed: the planner did not return a valid plan", tone: "deny" });
  assert.deepEqual(stateBadge("FAILED", "SOMETHING_NEW"), { label: "Failed: SOMETHING_NEW", tone: "deny" });
});

test("active means not finished, so the panel keeps polling", () => {
  for (const s of ["QUEUED", "PLANNING", "WORKING", "REVIEWING"]) assert.equal(isActiveState(s), true);
  for (const s of ["COMPLETE", "DISPUTED", "FAILED", "CANCELLED", "UNKNOWN"]) assert.equal(isActiveState(s), false);
});

test("a deferred code step says it was not executed", () => {
  assert.equal(stepNote("DEFERRED_NO_WORKER"), "Not executed: code worker not yet available");
  assert.equal(stepNote("PENDING"), "Waiting");
  assert.equal(stepNote("FAILED"), "Failed");
  assert.equal(stepNote("DONE"), null);
});

test("a completed run with unexecuted code steps is not shown as plainly complete", () => {
  assert.deepEqual(stateBadge("COMPLETE", null, 2), { label: "Reviewed: code steps not executed", tone: "pending" });
  assert.deepEqual(stateBadge("COMPLETE", null, 0), { label: "Complete", tone: "allow" });
  assert.deepEqual(stateBadge("DISPUTED", null, 2), { label: "Disputed by reviewer", tone: "deny" });
});

test("a reviewed proposal remains distinct from executed work", () => {
  assert.equal(stateBadge("PROPOSED", null).tone, "pending");
  assert.equal(isActiveState("PROPOSED"), false);
  assert.equal(stepNote("PROPOSED"), "Proposal only. No code has run.");
});

test("an earlier proposal is never rendered under a refreshed mismatch or different receipt", () => {
  const run: RunDetail = {
    id: "r", task: "test", target: "example", state: "PROPOSED", failureCode: null,
    verdict: "AGREE", reviewReasons: [], createdAt: "t", updatedAt: "t", callsUsed: 3,
    maxCalls: 10, executed: false, steps: [], receipts: [], chain: {ok:true},
    evidence: "MATCHED", latestReceipt: "a".repeat(64),
  };
  assert.equal(sameSnapshot(run, run), true);
  assert.equal(sameSnapshot({...run, evidence:"MISMATCH"}, run), false);
  assert.equal(sameSnapshot({...run, latestReceipt:"b".repeat(64)}, run), false);
  assert.equal(sameSnapshot({...run, updatedAt:"later"}, run), false);
  assert.equal(sameSnapshot(run, null), false);
});

test("stage rows keep retry attempts, preserve zero and withhold unobserved usage", () => {
  const link = (kind: string, model: string, attempts: number) => ({
    kind, digestSha256: "a".repeat(64),
    payload: { body: { completion: { model, attempts, latencyMs: 7 } } },
  });
  const run: RunDetail = {
    id: "r", task: "review", target: "example", state: "DISPUTED", failureCode: null,
    verdict: "ABSTAIN", reviewReasons: [], createdAt: "t", updatedAt: "t", callsUsed: 4,
    maxCalls: 10, executed: false, chain: {ok:true}, evidence: "MATCHED", latestReceipt: "b".repeat(64),
    steps: [{index:0, kind:"analysis", instruction:"inspect", state:"DONE", output:"answer", executed:false}],
    receipts: [
      link("orchestrator-plan", "kimi-k3.1-pro", 2),
      link("orchestrator-analysis", "kimi-k3.1-pro:cloud", 1),
      link("orchestrator-review", "nemotron-3.5-super", 1),
      {kind:"orchestrator-close", digestSha256:"b".repeat(64)},
    ],
  };
  const completion = run.receipts[1].payload!.body!.completion!;
  Object.assign(completion, { inputTokens: 0, outputTokens: "PRIVATE_SENTINEL", latencyMs: -1 });
  const rows = stageUsage(run);
  assert.ok(rows);
  assert.deepEqual(rows.map(r => r.attempts), [2, 1, 1]);
  assert.deepEqual(rows.map(r => r.inputTokens), [null, 0, null]);
  assert.deepEqual(rows.map(r => r.outputTokens), [null, null, null]);
  assert.deepEqual(rows.map(r => r.latencyMs), [7, null, 7]);
  assert.deepEqual(stageTotals(rows), { retries: 1, timeMs: null });
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_SENTINEL/);
  completion.model = "nemotron-3.5-super";
  assert.equal(stageUsage(run), null);
  completion.model = "kimi-k3.1-pro";
  completion.attempts = true;
  assert.equal(stageUsage(run), null);
  delete run.receipts[1].payload;
  assert.equal(stageUsage(run), null);
});

test("transient refresh failures back off and recover even with an empty list", () => {
  assert.equal(pollDelay(0, false), null);
  assert.equal(pollDelay(1, false), 3000);
  assert.equal(pollDelay(2, true), 6000);
  assert.equal(pollDelay(40, false), 30000);
  assert.equal(pollDelay(0, true), 3000);
});

test("accepted token totals require complete safe counters and preserve measured zero", () => {
  const zero = { inputTokens: 0, outputTokens: 0 };
  assert.equal(totalTokens([]), null);
  assert.equal(totalTokens([zero]), 0);
  assert.equal(totalTokens([{ inputTokens: 2, outputTokens: 3 }, zero, { inputTokens: 5, outputTokens: 7 }]), 17);
  for (const bad of [null, undefined, true, "5", -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ["inputTokens", "outputTokens"]) {
      assert.equal(totalTokens([zero, { ...zero, [key]: bad }]), null);
    }
  }
  const max = { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 };
  assert.equal(totalTokens([max]), Number.MAX_SAFE_INTEGER);
  assert.equal(totalTokens([max, { inputTokens: 0, outputTokens: 1 }]), null);
});

test("retry counts and cumulative call time respect per-stage boundaries", () => {
  const zero = { attempts: 1, latencyMs: 0 };
  assert.equal(stageTotals([]), null);
  assert.deepEqual(stageTotals([zero]), { retries: 0, timeMs: 0 });
  assert.deepEqual(stageTotals([{ attempts: 3, latencyMs: 11 }, zero, { attempts: 2, latencyMs: 23 }]),
    { retries: 3, timeMs: 34 });
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(stageTotals([{ ...zero, latencyMs: max }, zero]), { retries: 0, timeMs: max });
  assert.deepEqual(stageTotals([{ ...zero, latencyMs: max }, { attempts: 2, latencyMs: 1 }]),
    { retries: 1, timeMs: null });
  assert.equal(stageTotals([{ ...zero, attempts: max }, zero]), null);
  assert.equal(stageTotals([{ ...zero, attempts: 0 }]), null);
  for (const invalid of [null, undefined, true, "5", -1, 0.5, Infinity, NaN, max + 1]) {
    const bad = { ...zero, ["latencyMs" as string]: invalid };
    assert.deepEqual(stageTotals([zero, bad, zero]), { retries: 0, timeMs: null });
    assert.equal(stageTotals([zero, { ...zero, ["attempts" as string]: invalid }]), null);
  }
});
