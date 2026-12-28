import { test } from "node:test";
import assert from "node:assert/strict";
import { issueEvaluationLease } from "../leases.ts";
import { createMemoryStore, type RunRecord, type RunStore, type StepRecord } from "./store.ts";
import { createSqlStore, type SqlLike } from "./sql-store.ts";

function run(id: string, operatorId: string, createdAt: string, state: RunRecord["state"] = "QUEUED"): RunRecord {
  return {
    id,
    operatorId,
    operatorEmail: `${operatorId}@example.test`,
    task: `task ${id}`,
    target: "szl-holdings/szl-frontier",
    state,
    failureCode: null,
    verdict: null,
    reviewReasons: [],
    createdAt,
    updatedAt: createdAt,
    lease: issueEvaluationLease({
      capability: "orchestrator.run",
      subject: operatorId,
      scope: ["orchestrator"],
      ttlSeconds: 3600,
      maxCalls: 200,
      allowedTargets: ["szl-holdings/szl-frontier"],
      nowIso: createdAt,
    }),
    receipts: [],
  };
}
const steps = (runId: string): StepRecord[] => [
  { runId, index: 0, kind: "analysis", instruction: "a", state: "PENDING", output: null },
  { runId, index: 1, kind: "code", instruction: "b", state: "PENDING", output: null },
];

async function pgliteSql(): Promise<SqlLike> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  await pg.waitReady;
  return { query: async <T>(text: string, params: unknown[] = []) => (await pg.query<T>(text, params)).rows };
}

const backends: [string, () => Promise<RunStore>][] = [
  ["memory", async () => createMemoryStore()],
  ["sql", async () => { const sql = await pgliteSql(); return createSqlStore(async () => sql); }],
];

for (const [name, make] of backends) {
  test(`${name}: create then get round-trips`, async () => {
    const store = await make();
    const r = run("r1", "op1", "2026-12-28T10:00:00.000Z");
    await store.createRun(r);
    assert.deepEqual(await store.getRun("r1"), r);
  });

  test(`${name}: unknown run is null`, async () => {
    const store = await make();
    assert.equal(await store.getRun("nope"), null);
  });

  test(`${name}: countActive counts only that operator's non-terminal runs`, async () => {
    const store = await make();
    await store.createRun(run("a", "op1", "2026-12-28T10:00:00.000Z", "WORKING"));
    await store.createRun(run("b", "op1", "2026-12-28T10:01:00.000Z", "COMPLETE"));
    await store.createRun(run("c", "op1", "2026-12-28T10:02:00.000Z", "QUEUED"));
    await store.createRun(run("d", "op2", "2026-12-28T10:03:00.000Z", "WORKING"));
    assert.equal(await store.countActive("op1"), 2);
    assert.equal(await store.countActive("op3"), 0);
  });

  test(`${name}: listRuns is newest first, capped, and scoped to the operator`, async () => {
    const store = await make();
    await store.createRun(run("a", "op1", "2026-12-28T10:00:00.000Z"));
    await store.createRun(run("b", "op1", "2026-12-28T10:05:00.000Z"));
    await store.createRun(run("c", "op1", "2026-12-28T10:02:00.000Z"));
    await store.createRun(run("d", "op2", "2026-12-28T10:09:00.000Z"));
    assert.deepEqual((await store.listRuns("op1", 2)).map((r) => r.id), ["b", "c"]);
  });

  test(`${name}: updateRun patches fields and rejects an unknown id`, async () => {
    const store = await make();
    await store.createRun(run("a", "op1", "2026-12-28T10:00:00.000Z"));
    await store.updateRun("a", { state: "FAILED", failureCode: "X", updatedAt: "2026-12-28T10:01:00.000Z", verdict: "DISAGREE", reviewReasons: ["r"] });
    const got = await store.getRun("a");
    assert.equal(got?.state, "FAILED");
    assert.equal(got?.failureCode, "X");
    assert.equal(got?.verdict, "DISAGREE");
    assert.deepEqual(got?.reviewReasons, ["r"]);
    assert.equal(got?.updatedAt, "2026-12-28T10:01:00.000Z");
    assert.equal(got?.task, "task a");
    await assert.rejects(store.updateRun("nope", { state: "FAILED" }), /RUN_NOT_FOUND/);
  });

  test(`${name}: returned records are copies`, async () => {
    const store = await make();
    await store.createRun(run("a", "op1", "2026-12-28T10:00:00.000Z"));
    const got = await store.getRun("a");
    got!.reviewReasons.push("mutated");
    got!.state = "COMPLETE";
    const again = await store.getRun("a");
    assert.deepEqual(again?.reviewReasons, []);
    assert.equal(again?.state, "QUEUED");
  });

  test(`${name}: steps are stored in order and patched by index`, async () => {
    const store = await make();
    await store.createRun(run("a", "op1", "2026-12-28T10:00:00.000Z"));
    await store.putSteps("a", steps("a").reverse());
    await store.updateStep("a", 1, { state: "DEFERRED_NO_WORKER" });
    await store.updateStep("a", 0, { state: "DONE", output: "answer" });
    assert.deepEqual(await store.getSteps("a"), [
      { runId: "a", index: 0, kind: "analysis", instruction: "a", state: "DONE", output: "answer" },
      { runId: "a", index: 1, kind: "code", instruction: "b", state: "DEFERRED_NO_WORKER", output: null },
    ]);
    assert.deepEqual(await store.getSteps("other"), []);
  });
}

test("sql: the store creates its own schema once, on first use, on an empty database", async () => {
  const sql = await pgliteSql();
  let ddl = 0;
  const counting: SqlLike = {
    query: (text, params) => {
      if (/create table/i.test(text)) ddl += 1;
      return sql.query(text, params);
    },
  };
  const store = createSqlStore(async () => counting);
  assert.equal(await store.getRun("nope"), null);
  assert.equal(await store.countActive("op1"), 0);
  assert.equal(ddl, 2); // one statement per table, each sent once across both calls
});
