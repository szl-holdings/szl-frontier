import { test } from "node:test";
import assert from "node:assert/strict";
import { boundedJson } from "../../actions/bounded-json.ts";
import { completeOllama, ollamaAdmission, type OllamaResult } from "../../ai/ollama-client.ts";
import { evidenceLabel, readRunEnvelope, reviewBadge, stageUsage, stateBadge } from "./run-view.ts";
import { createMemoryStore } from "./store.ts";
import { STALE_AFTER_MS, executeRun, type EngineDeps } from "./engine.ts";
import { RUN_SCHEMA, guarded, handleCancel, handleCreate, handleGet, handleList, type HttpDeps } from "./http.ts";

const OP = { id: "u1", email: "Owner@Example.test" };
const ALLOW = [{ id: "u1", email: "owner@example.test" }];
const TARGET = "szl-holdings/szl-frontier";

function harness(user: HttpDeps["user"] = OP, allowlist = ALLOW) {
  const store = createMemoryStore();
  let clock = Date.parse("2026-12-28T12:00:00.000Z");
  let n = 0;
  const scheduled: string[] = [];
  const engine: EngineDeps = {
    store,
    now: () => clock,
    newId: () => `run-${++n}`,
    admission: () => null,
    complete: async (): Promise<OllamaResult> => ({ ok: false, code: "NO_API_KEY", error: "x", attempts: 0 }),
  };
  const deps: HttpDeps = { engine, user, allowlist, schedule: (id) => scheduled.push(id) };
  return { store, deps, scheduled, engine, advance: (ms: number) => { clock += ms; } };
}
type Body = Record<string, unknown>;
const body = (r: { body: unknown }) => r.body as Body;

test("a signed-out caller gets 401 on every handler and nothing is created", async () => {
  const h = harness(null);
  for (const r of [await handleCreate(h.deps, { task: "t" }), await handleList(h.deps), await handleGet(h.deps, "x"), await handleCancel(h.deps, "x")]) {
    assert.equal(r.status, 401);
    assert.equal(body(r).error, "UNAUTHENTICATED");
  }
  assert.deepEqual(h.scheduled, []);
});

test("a signed-in non-operator gets 403 and nothing is created", async () => {
  for (const user of [{ id: "u2", email: "other@example.test" }, { id: "u3", email: null }]) {
    const h = harness(user);
    const r = await handleCreate(h.deps, { task: "t" });
    assert.equal(r.status, 403);
    assert.equal(body(r).error, "NOT_OPERATOR");
    assert.equal((await handleList(h.deps)).status, 403);
    assert.deepEqual(await h.store.listRuns(user.id, 10), []);
    assert.deepEqual(h.scheduled, []);
  }
});

test("an empty allow-list lets nobody in", async () => {
  const h = harness(OP, []);
  assert.equal((await handleCreate(h.deps, { task: "t" })).status, 403);
});

test("a matching email without its bound application account grants no run access", async () => {
  const h = harness();
  const id = (body(await handleCreate(h.deps, { task: "existing" })).run as Body).id as string;
  const mismatch = { ...h.deps, user: { ...OP, id: "different-account" } };
  for (const r of [
    await handleCreate(mismatch, { task: "blocked" }), await handleList(mismatch),
    await handleGet(mismatch, id), await handleCancel(mismatch, id),
  ]) {
    assert.equal(r.status, 403);
    assert.equal(body(r).error, "NOT_OPERATOR");
  }
  assert.deepEqual(h.scheduled, [id]);
  assert.equal((await h.store.getRun(id))?.state, "QUEUED");
});

test("an operator creates a run: 202, scheduled once, target defaulted", async () => {
  const h = harness();
  const r = await handleCreate(h.deps, { task: "compare things" });
  assert.equal(r.status, 202);
  const run = body(r).run as Body;
  assert.equal(body(r).schema, RUN_SCHEMA);
  assert.equal(body(r).productionAuthorization, false);
  assert.equal(body(r).authority, "NONE");
  assert.equal(run.state, "QUEUED");
  assert.equal(run.target, TARGET);
  assert.equal(run.task, "compare things");
  assert.equal("operatorEmail" in run, false);
  assert.deepEqual(h.scheduled, [run.id]);
});

test("malformed bodies are 400 and create nothing", async () => {
  const h = harness();
  for (const bad of [null, [], "x", {}, { task: 5 }, { task: "t", target: 7 }, { task: "t", extra: true }]) {
    const r = await handleCreate(h.deps, bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(body(r).error, "INVALID_BODY");
  }
  for (const [bad, code] of [[{ task: "  " }, "TASK_EMPTY"], [{ task: "x".repeat(4001) }, "TASK_TOO_LONG"], [{ task: "t", target: "szl-holdings/other" }, "TARGET_DENIED"]] as const) {
    const r = await handleCreate(h.deps, bad);
    assert.equal(r.status, 400);
    assert.equal(body(r).error, code);
  }
  assert.deepEqual(h.scheduled, []);
  assert.deepEqual(await h.store.listRuns("u1", 10), []);
});

test("a third active run is 429 RUN_LIMIT, unscheduled, with no row", async () => {
  const h = harness();
  await handleCreate(h.deps, { task: "a" });
  await handleCreate(h.deps, { task: "b" });
  const r = await handleCreate(h.deps, { task: "c" });
  assert.equal(r.status, 429);
  assert.equal(body(r).error, "RUN_LIMIT");
  assert.equal(h.scheduled.length, 2);
  assert.equal((await h.store.listRuns("u1", 10)).length, 2);
});

test("escaped NUL and lone surrogates in a task are refused before storage or scheduling", async () => {
  const h = harness();
  const submit = async (task: string) => handleCreate(h.deps, await boundedJson(new Request("https://example.test/", {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"task":"' + task + '"}',
  }), 20_000));
  for (const task of ["a\\u0000b", "a\\ud800b", "a\\udfffb"]) {
    const reply = await submit(task);
    assert.equal(reply.status, 400);
    assert.equal(reply.body.error, "INVALID_BODY");
  }
  assert.deepEqual(h.scheduled, []);
  assert.deepEqual(await h.store.listRuns(OP.id, 10), []);
  assert.equal((await submit("a\\ud83d\\ude80b")).status, 202);
  assert.equal((await h.store.getRun(h.scheduled[0]))?.task, "a🚀b");
});

test("list returns only the caller's runs, newest first, without steps or receipts", async () => {
  const h = harness();
  await handleCreate(h.deps, { task: "a" });
  h.advance(1000);
  await handleCreate(h.deps, { task: "b" });
  const other = { id: "u9", email: "another@example.test" };
  const otherDeps: HttpDeps = { ...h.deps, user: other, allowlist: [...ALLOW, other] };
  const r = await handleList(h.deps);
  assert.equal(r.status, 200);
  const runs = body(r).runs as Body[];
  assert.deepEqual(runs.map((x) => x.task), ["b", "a"]);
  assert.equal("steps" in runs[0], false);
  assert.equal("receipts" in runs[0], false);
  assert.deepEqual(body(await handleList(otherDeps)).runs, []);
});

test("get returns the run with steps, receipts and a chain check", async () => {
  const h = harness();
  const id = (body(await handleCreate(h.deps, { task: "a" })).run as Body).id as string;
  await executeRun(h.engine, id);
  const r = await handleGet(h.deps, id);
  assert.equal(r.status, 200);
  const run = body(r).run as Body;
  assert.equal(run.state, "FAILED");
  assert.equal(run.failureCode, "MODEL_NO_API_KEY");
  assert.deepEqual(run.steps, []);
  assert.equal((run.receipts as unknown[]).length, 1);
  assert.deepEqual(run.chain, { ok: true });
  assert.equal(run.callsUsed, 0);
  assert.equal(run.maxCalls, 10);
});

test("another operator's run reads as 404, for get and cancel", async () => {
  const h = harness();
  const id = (body(await handleCreate(h.deps, { task: "a" })).run as Body).id as string;
  const second = { id: "u2", email: "second@example.test" };
  const intruder: HttpDeps = { ...h.deps, user: second, allowlist: [second] };
  for (const r of [await handleGet(intruder, id), await handleCancel(intruder, id), await handleGet(h.deps, "missing")]) {
    assert.equal(r.status, 404);
    assert.equal(body(r).error, "NOT_FOUND");
  }
  assert.equal((await h.store.getRun(id))?.state, "QUEUED");
});

test("cancel ends an active run and a second cancel is 409", async () => {
  const h = harness();
  const id = (body(await handleCreate(h.deps, { task: "a" })).run as Body).id as string;
  const r = await handleCancel(h.deps, id);
  assert.equal(r.status, 200);
  assert.equal((body(r).run as Body).state, "CANCELLED");
  const again = await handleCancel(h.deps, id);
  assert.equal(again.status, 409);
  assert.equal(body(again).error, "ALREADY_TERMINAL");
});

test("a stale non-terminal run reads as FAILED / INTERRUPTED in get and list", async () => {
  const h = harness();
  const id = (body(await handleCreate(h.deps, { task: "a" })).run as Body).id as string;
  h.advance(STALE_AFTER_MS + 1);
  const run = body(await handleGet(h.deps, id)).run as Body;
  assert.deepEqual([run.state, run.failureCode], ["FAILED", "INTERRUPTED"]);
  const listed = (body(await handleList(h.deps)).runs as Body[])[0];
  assert.equal(await h.store.countActive(OP.id), 0);
  assert.deepEqual([listed.state, listed.failureCode], ["FAILED", "INTERRUPTED"]);
});

test("a cross-site request is 403 before any work runs", async () => {
  const h = harness();
  let ran = false;
  const blocked = Object.assign(new Error("Forbidden: cross-site request blocked"), { status: 403 });
  const r = await guarded(() => { throw blocked; }, async () => { ran = true; return handleCreate(h.deps, { task: "t" }); });
  assert.equal(r.status, 403);
  assert.equal(body(r).error, "CROSS_SITE_BLOCKED");
  assert.equal(ran, false);
  assert.deepEqual(await h.store.listRuns("u1", 10), []);
});

test("guarded passes results through and hides unexpected errors", async () => {
  const h = harness();
  assert.equal((await guarded(() => {}, () => handleList(h.deps))).status, 200);
  const tooBig = Object.assign(new Error("BODY_TOO_LARGE"), { status: 413, name: "PreviewHttpError" });
  const big = await guarded(() => {}, async () => { throw tooBig; });
  assert.deepEqual([big.status, body(big).error], [413, "BODY_TOO_LARGE"]);
  const crash = await guarded(() => {}, async () => { throw new Error("connection string postgres://secret"); });
  assert.deepEqual([crash.status, body(crash).error], [503, "SERVER_UNAVAILABLE"]);
  assert.ok(!JSON.stringify(crash.body).includes("secret"));
});

test("list and get report how many code steps were not executed", async () => {
  const h = harness();
  const id = (body(await handleCreate(h.deps, { task: "a" })).run as Body).id as string;
  await h.store.putSteps(id, [
    { runId: id, index: 0, kind: "analysis", instruction: "a", state: "DONE", output: "x" },
    { runId: id, index: 1, kind: "code", instruction: "b", state: "DEFERRED_NO_WORKER", output: null },
  ]);
  assert.equal((body(await handleList(h.deps)).runs as Body[])[0].deferredSteps, 1);
  assert.equal((body(await handleGet(h.deps, id)).run as Body).deferredSteps, 1);
});

test("a disabled model route stays readable but never schedules work", async () => {
  const h = harness();
  h.engine.admission = () => "CLOUD_DISABLED";
  assert.equal(body(await handleList(h.deps)).canStart, false);
  const refused = await handleCreate(h.deps, { task: "review" });
  assert.equal(refused.status, 503);
  assert.equal(body(refused).error, "MODEL_DISABLED");
  assert.equal(h.scheduled.length, 0);
  assert.equal(await h.store.countActive(OP.id), 0);
});

test("retries with the same operator and request key schedule a single consultation", async () => {
  const h = harness();
  const data = {task: "draft", requestId: "test-idempotency-key-1"};
  const results = await Promise.all([handleCreate(h.deps, data),handleCreate(h.deps, data)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200,202]);
  assert.equal(h.scheduled.length, 1);
  assert.equal((body(results[0]).run as Body).id, (body(results[1]).run as Body).id);
  assert.equal((await handleCreate(h.deps, {...data,task: "changed"})).status, 409);
  assert.equal((await handleCreate(h.deps, {...data,requestId:"test-idempotency-key-2"})).status, 202);
  assert.equal(h.scheduled.length, 2);
});

test("a retried code request keeps one reviewed proposal from the chat client to the Runs panel", async () => {
  const h = harness();
  const env = { OLLAMA_BASE_URL: "http://127.0.0.1:11434", SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" };
  const request = { task: "Propose a range check. Answer in one sentence.", requestId: "same-submission-1234" };
  const proposal = "Return age >= 0 && age < 90000. Check both endpoints.";
  const replies = [
    JSON.stringify({ steps: [{ kind: "code", instruction: "Propose a range check and tests." }] }),
    proposal,
    JSON.stringify({ verdict: "AGREE", reasons: ["Both boundaries covered."] }),
  ];
  const models: string[] = [];
  h.engine.admission = () => ollamaAdmission(env);
  h.engine.complete = (req, beforeAttempt) => completeOllama(req, {
    env, beforeAttempt,
    fetch: async (url, init) => {
      assert.equal(url, env.OLLAMA_BASE_URL + "/api/chat");
      const { model, messages, think, options } = JSON.parse(String(init?.body));
      const index = models.push(model) - 1;
      assert.equal(think, false);
      assert.equal(options.num_predict, index === 2 ? 1024 : 2048);
      if (index === 0) assert.deepEqual(JSON.parse(messages[1].content), { task: request.task });
      if (index === 2) {
        const transcript = JSON.parse(messages[1].content);
        assert.equal(transcript.steps[0].output, proposal);
        assert.equal(transcript.steps[0].executed, false);
      }
      return Response.json({
        model, message: { role: "assistant", content: replies[index] },
        prompt_eval_count: 100 + index, eval_count: index === 2 ? undefined : 20 + index,
        done: true, done_reason: "stop",
      });
    },
  });
  assert.equal((await handleCreate(h.deps, request)).status, 202);
  const id = h.scheduled[0];
  await executeRun(h.engine, id);
  const replay = await handleCreate(h.deps, request);
  assert.equal(replay.status, 200);
  assert.deepEqual(h.scheduled, [id]);
  assert.deepEqual(models, ["kimi-k3.1-pro:cloud", "kimi-k3.1-pro:cloud", "nemotron-3.5-super:cloud"]);
  const run = readRunEnvelope(replay.body)?.run;
  assert.ok(run);
  assert.deepEqual(run, readRunEnvelope((await handleGet(h.deps, id)).body)?.run);
  assert.equal(run.callsUsed, 3);
  assert.equal(run.state, "PROPOSED");
  assert.equal(stateBadge(run.state, run.failureCode).tone, "pending");
  assert.equal(run.steps[0].output, proposal);
  assert.equal(run.executed, false);
  assert.equal(run.steps[0].executed, false);
  assert.equal(run.chain.ok, true);
  assert.equal(run.evidence, "MATCHED");
  assert.match(evidenceLabel(run), /Unsigned/);
  assert.equal(run.receipts.length, 4);
  assert.equal(JSON.stringify(run.receipts).includes(proposal), false);
  const usage = stageUsage(run);
  assert.ok(usage);
  assert.deepEqual(usage.map(({stage, worker, attempts, inputTokens, outputTokens}) =>
    [stage, worker, attempts, inputTokens, outputTokens]), [
    ["Plan", "Kimi K3.1 Pro", 1, 100, 20],
    ["1. Proposal", "Kimi K3.1 Pro", 1, 101, 21],
    ["Review", "Nemotron 3.5 Super", 1, 102, null],
  ]);
  assert.ok(usage.every(row => row.latencyMs !== null && row.latencyMs >= 0));
  assert.equal(stageUsage({...run, callsUsed: 4}), null);
  assert.equal(stageUsage({...run, evidence: "INCOMPLETE"}), null);
  assert.equal(stageUsage({...run, evidence: "MISMATCH"}), null);
  assert.equal(stageUsage({...run, chain: {ok:false}}), null);
  assert.equal(stageUsage({...run, latestReceipt: null}), null);
});

async function reviewed(verdict = "AGREE") {
  const h = harness();
  const texts = [
    JSON.stringify({ steps: [{ kind: "code", instruction: "Draft one test" }] }),
    "assert.equal(1, 1)",
    JSON.stringify({ verdict, reasons: ["Synthetic review"] }),
  ];
  const env = { OLLAMA_BASE_URL: "http://127.0.0.1:11434", SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" };
  h.engine.complete = (req, beforeAttempt) => completeOllama(req, {
    env, beforeAttempt,
    fetch: async (_url, init) => Response.json({
      model: JSON.parse(String(init?.body)).model,
      message: { role: "assistant", content: texts.shift() }, done: true, done_reason: "stop",
    }),
  });
  await handleCreate(h.deps, { task: "Draft a test" });
  const [id] = h.scheduled;
  await executeRun(h.engine, id);
  const run = await h.store.getRun(id);
  assert.ok(run);
  const steps = await h.store.getSteps(id);
  return { h, id, run, steps };
}

test("a changed result is withheld even with the original intact chain", async () => {
  const { h, id, steps } = await reviewed();
  h.store.getSteps = async () => [{ ...steps[0], output: "unreviewed change" }];
  const reply = await handleGet(h.deps, id);
  const detail = readRunEnvelope(reply.body)?.run;
  assert.ok(detail);
  assert.equal(detail.chain.ok, true);
  assert.equal(detail.evidence, "MISMATCH");
  assert.equal(detail.steps[0].output, null);
  assert.equal(detail.verdict, null);
  assert.deepEqual(detail.reviewReasons, []);
  assert.doesNotMatch(JSON.stringify(reply.body), /unreviewed change|Draft one test|Draft a test/);
  assert.match(evidenceLabel(detail), /mismatch/);
  const listed = readRunEnvelope((await handleList(h.deps)).body)?.runs?.[0];
  assert.ok(listed);
  assert.equal(listed.evidence, "MISMATCH");
  assert.equal(reviewBadge(listed).tone, "deny");
  assert.equal(listed.verdict, null);
});

test("an empty or truncated receipt list cannot confirm a terminal result", async () => {
  const { h, id, run } = await reviewed();
  for (const count of [0, 1, 2, 3]) {
    await h.store.updateRun(id, { receipts: run.receipts.slice(0, count) });
    const detail = readRunEnvelope((await handleGet(h.deps, id)).body)?.run;
    assert.equal(detail?.evidence, "MISMATCH");
    assert.equal(detail?.steps[0].output, null);
  }
});

test("abstention remains distinct from disagreement", async () => {
  for (const verdict of ["ABSTAIN", "DISAGREE"]) {
    const { h, id } = await reviewed(verdict);
    const detail = readRunEnvelope((await handleGet(h.deps, id)).body)?.run;
    assert.ok(detail);
    assert.equal(detail.evidence, "MATCHED");
    assert.equal(reviewBadge(detail).tone, verdict === "ABSTAIN" ? "pending" : "deny");
  }
});

test("an operator can see a queued run without implying a review", async () => {
  const h = harness();
  const detail = readRunEnvelope((await handleCreate(h.deps, {task:"test"})).body)?.run;
  assert.ok(detail);
  assert.equal(detail.evidence, "INCOMPLETE");
  assert.equal(evidenceLabel(detail), "No receipts yet.");
});

test("changes to the review, call count or requested task invalidate the displayed result", async () => {
  const { h, id, run, steps } = await reviewed();
  const mismatches = [
    { task: "other" }, { target: "other" }, { state: "COMPLETE" as const },
    { verdict: "DISAGREE" as const }, { reviewReasons: ["edited"] },
    { lease: { ...run.lease, callsUsed: 4 } },
    { lease: { ...run.lease, callsUsed: run.lease.maxCalls + 1 } },
    { receipts: [...run.receipts, run.receipts[3]] },
    { receipts: run.receipts.map((r, i) => i === 1 ? {...r, kind: "orchestrator-analysis" as const} : r) },
  ];
  for (const change of mismatches) {
    h.store.getRun = async () => ({...run, ...change});
    assert.equal(readRunEnvelope((await handleGet(h.deps, id)).body)?.run?.evidence, "MISMATCH");
  }
  h.store.getRun = async () => run;
  for (const change of [{runId:"other"}, {index:2}, {instruction:"other"}, {state:"DONE" as const}]) {
    h.store.getSteps = async () => [{...steps[0], ...change}];
    assert.equal(readRunEnvelope((await handleGet(h.deps, id)).body)?.run?.evidence, "MISMATCH");
  }
});

test("relabeling a reviewed proposal cannot reveal results as an interrupted run", async () => {
  const { h, id, run } = await reviewed();
  for (const state of ["FAILED", "CANCELLED", "WORKING"] as const) {
    for (const fields of [{}, { verdict: null, reviewReasons: [] }]) {
      h.store.getRun = async () => ({ ...run, state, ...fields });
      const row = readRunEnvelope((await handleGet(h.deps, id)).body)?.run;
      assert.equal(row?.evidence, "MISMATCH");
      assert.equal(row?.steps[0].output, null);
      assert.equal(row?.verdict, null);
    }
  }
});

test("a malformed link affects only the corresponding summary", async () => {
  const { h, run } = await reviewed();
  const other = { ...run, id: "malformed", receipts: [null] as unknown as typeof run.receipts };
  h.store.listRuns = async () => [other, run];
  const rows = readRunEnvelope((await handleList(h.deps)).body)?.runs;
  assert.deepEqual(rows?.map(row => row.evidence), ["MISMATCH", "MATCHED"]);
});

test("valid Unicode and truncated review reasons still match after reopening SQL storage", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { createSqlStore } = await import("./sql-store.ts");
  const pg = new PGlite();
  try {
    await pg.waitReady;
    const reopen = () => createSqlStore(async () => ({
      query: async <T>(text: string, params: unknown[]) => (await pg.query<T>(text, params)).rows,
    }));
    const h = harness();
    h.engine.store = reopen();
    const prefix = "x".repeat(999);
    const replies = [
      JSON.stringify({ steps: [{ kind: "code", instruction: "Draft a test 🚀" }] }),
      "Check that 🚀 round-trips.",
      JSON.stringify({ verdict: "AGREE", reasons: [prefix + "🚀", "Valid 🚀"] }),
    ];
    h.engine.complete = (req, beforeAttempt) => completeOllama(req, {
      env: { OLLAMA_BASE_URL: "http://127.0.0.1:11434", SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" },
      beforeAttempt,
      fetch: async (_url, init) => Response.json({
        model: JSON.parse(String(init?.body)).model,
        message: { role: "assistant", content: replies.shift() }, done: true, done_reason: "stop",
      }),
    });
    assert.equal((await handleCreate(h.deps, { task: "Test 🚀" })).status, 202);
    const [id] = h.scheduled;
    await executeRun(h.engine, id);
    h.engine.store = reopen();
    const run = readRunEnvelope((await handleGet(h.deps, id)).body)?.run;
    assert.equal(run?.evidence, "MATCHED");
    assert.equal(run?.steps[0].output, "Check that 🚀 round-trips.");
    assert.deepEqual(run?.reviewReasons, [prefix, "Valid 🚀"]);
    assert.equal(run?.callsUsed, 3);
  } finally {
    await pg.close();
  }
});

test("a reopened SQL store hides changed output even with an intact receipt chain", async () => {
  const { h, id, run: saved, steps: originalSteps } = await reviewed();
  const { PGlite } = await import("@electric-sql/pglite");
  const { createSqlStore } = await import("./sql-store.ts");
  const pg = new PGlite();
  try {
    await pg.waitReady;
    const reopen = () => createSqlStore(async () => ({
      query: async <T>(text: string, params: unknown[]) => (await pg.query<T>(text, params)).rows,
    }));
    const store = reopen();
    await store.createRun({ ...saved, state: "WORKING" });
    await store.putSteps(id, originalSteps);
    await store.updateRun(id, { state: "PROPOSED" });
    const reader = { ...h.deps, engine: { ...h.engine, store: reopen() } };
    const read = async () => readRunEnvelope((await handleGet(reader, id)).body)?.run;
    assert.equal((await read())?.evidence, "MATCHED");
    await pg.query("update orchestrator_steps set output = $1 where run_id = $2", ["changed", id]);
    const hidden = await read();
    assert.equal(hidden?.evidence, "MISMATCH");
    assert.equal(hidden?.steps[0].output, null);
    assert.deepEqual(hidden?.receipts, []);
    assert.equal(hidden?.verdict, null);
    assert.equal(hidden?.chain.ok, true);
    const list = readRunEnvelope((await handleList(reader)).body);
    assert.equal(list?.runs?.[0].evidence, "MISMATCH");
  } finally {
    await pg.close();
  }
});

test("listing recovers abandoned slots even with model work disabled", async () => {
  const h = harness();
  await handleCreate(h.deps, { task: "review" });
  h.advance(STALE_AFTER_MS + 1);
  h.engine.admission = () => "CLOUD_DISABLED";
  const list = await handleList(h.deps);
  assert.equal(list.status, 200);
  assert.equal(await h.store.countActive(OP.id), 0);
  assert.equal((await h.store.getRun(h.scheduled[0]))?.failureCode, "INTERRUPTED");
});

test("a browser draft cannot be replayed as a different signed-in operator", async () => {
  const h = harness();
  const scope = readRunEnvelope((await handleList(h.deps)).body)?.scope;
  assert.match(scope ?? "", /^[a-f0-9]{64}$/);
  const other = { id: "other", email: "other@example.test" };
  const swapped = { ...h.deps, user: other, allowlist: [other] };
  assert.notEqual(scope, readRunEnvelope((await handleList(swapped)).body)?.scope);
  const response = await handleCreate(swapped, { task: "old draft", scope });
  assert.equal(response.status, 403);
  assert.equal(response.body.error, "OPERATOR_CHANGED");
  assert.equal(h.scheduled.length, 0);
});

test("a provider wait beyond policy closes the run and a replay cannot charge again", async () => {
  const h = harness();
  const request = { task: "Propose a range check", requestId: "provider-wait-replay-1" };
  let calls = 0;
  h.engine.complete = (req, beforeAttempt) => completeOllama(req, {
    env: { OLLAMA_BASE_URL: "http://127.0.0.1:11434", SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" },
    beforeAttempt,
    fetch: async () => {
      calls++;
      return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
    },
    sleep: async () => assert.fail("unexpected retry"),
  });
  assert.equal((await handleCreate(h.deps, request)).status, 202);
  const id = h.scheduled[0];
  await executeRun(h.engine, id);
  const replay = await handleCreate(h.deps, request);
  assert.equal(replay.status, 200);
  const run = readRunEnvelope(replay.body)?.run;
  assert.ok(run);
  assert.equal(run.failureCode, "MODEL_RETRY_AFTER_LIMIT");
  assert.equal(run.state, "FAILED");
  assert.equal(run.callsUsed, 1);
  assert.equal(run.chain.ok, true);
  assert.equal(run.evidence, "INCOMPLETE");
  assert.equal(run.executed, false);
  assert.equal(run.receipts.at(-1)?.kind, "orchestrator-close");
  assert.deepEqual(reviewBadge(run), { label: "Failed: the provider requested a longer wait than this run allows", tone: "deny" });
  assert.equal(calls, 1);
  assert.deepEqual(h.scheduled, [id]);
  assert.equal(await h.store.countActive(OP.id), 0);
});
