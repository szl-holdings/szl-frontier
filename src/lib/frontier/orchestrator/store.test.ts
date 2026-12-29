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

  test(`${name}: updateRunIfActive writes an active run and refuses a finished or missing one`, async () => {
    const store = await make();
    await store.createRun(run("a", "op1", "2026-12-28T10:00:00.000Z", "WORKING"));
    assert.equal(await store.updateRunIfActive("a", { state: "CANCELLED" }), true);
    assert.equal(await store.updateRunIfActive("a", { state: "COMPLETE", verdict: "AGREE" }), false);
    const got = await store.getRun("a");
    assert.deepEqual([got?.state, got?.verdict], ["CANCELLED", null]);
    assert.equal(await store.updateRunIfActive("nope", { state: "FAILED" }), false);
  });

  test(`${name}: createRunWithinLimit admits up to the limit, even when raced`, async () => {
    const store = await make();
    const made = await Promise.all(
      ["a", "b", "c", "d"].map((id, i) => store.createRunWithinLimit(run(id, "op1", `2026-12-28T10:0${i}:00.000Z`), 2)),
    );
    assert.equal(made.filter(Boolean).length, 2);
    assert.equal(await store.countActive("op1"), 2);
    assert.equal(await store.createRunWithinLimit(run("z", "op2", "2026-12-28T11:00:00.000Z"), 2), true);
  });

  test(`${name}: a finished run frees its slot`, async () => {
    const store = await make();
    assert.equal(await store.createRunWithinLimit(run("a", "op1", "2026-12-28T10:00:00.000Z"), 2), true);
    assert.equal(await store.createRunWithinLimit(run("b", "op1", "2026-12-28T10:01:00.000Z"), 2), true);
    assert.equal(await store.createRunWithinLimit(run("c", "op1", "2026-12-28T10:02:00.000Z"), 2), false);
    assert.equal(await store.getRun("c"), null);
    await store.updateRunIfActive("a", { state: "COMPLETE" });
    assert.equal(await store.createRunWithinLimit(run("c", "op1", "2026-12-28T10:02:00.000Z"), 2), true);
    await store.updateRunIfActive("b", { state: "FAILED" });
    assert.equal(await store.createRunWithinLimit(run("d", "op1", "2026-12-28T10:03:00.000Z"), 2), true);
    assert.equal(await store.countActive("op1"), 2);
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

for (const [name, make] of backends) {
  test(name + " refuses all late step writes and partial plans", async () => {
    const store = await make();
    const when = "2026-12-28T10:00:00.000Z";
    await store.createRun(run("a", "op1", when));
    const step = steps("a")[0];
    await assert.rejects(store.putSteps("a", [step, step]));
    assert.deepEqual(await store.getSteps("a"), []);
    await store.putSteps("a", steps("a"));
    await store.updateRun("a", {state: "CANCELLED"});
    await assert.rejects(store.updateStep("a", 0, {state: "DONE", output: "late"}));
    await assert.rejects(store.putSteps("a", [step]));
    assert.deepEqual(await store.getSteps("a"), steps("a"));
  });
}

for (const [name, make] of backends) {
  test(name + " claims once and treats a proposal as terminal", async () => {
    const store = await make();
    const when = "2026-12-28T10:00:00.000Z";
    await store.createRun(run("a", "op1", when));
    const claims = await Promise.all([store.claimRun("a", when), store.claimRun("a", when)]);
    assert.equal(claims.filter(Boolean).length, 1);
    await store.updateRunIfActive("a", { state: "PROPOSED" });
    assert.equal(await store.countActive("op1"), 0);
    assert.equal(await store.updateRunIfActive("a", { state: "COMPLETE" }), false);
  });
}

for (const [name, make] of backends) {
  test(name + " commits output and receipt together and refuses a late result", async () => {
    const store = await make();
    const when = "2026-12-28T10:00:00.000Z";
    await store.createRun(run("a","op1",when,"WORKING"));
    await store.putSteps("a",steps("a"));
    const {chainReceipt} = await import("./receipt-chain.ts");
    const link = await chainReceipt({kind:"orchestrator-proposal",body:{executed:false},producedAt:when,prev:null});
    const proposal = {...steps("a")[1],state:"PROPOSED" as const, output:"draft"};
    assert.equal(await store.commitStep("a",proposal,[link],when),true);
    assert.equal((await store.getSteps("a"))[1].output, "draft");
    assert.deepEqual((await store.getRun("a"))?.receipts,[link]);
    await store.updateRun("a",{state:"CANCELLED"});
    assert.equal(await store.commitStep("a",{...proposal,index:0},[],when),false);
    assert.equal((await store.getSteps("a"))[0].output,null);
    assert.deepEqual((await store.getRun("a"))?.receipts,[link]);
  });
}

for (const [name, make] of backends) {
  test(name + " expires only stale active rows and preserves newer heartbeats", async () => {
    const s = await make();
    const old = "2026-12-28T10:00:00.000Z";
    const edge = "2026-12-28T10:15:00.000Z";
    const late = "2026-12-28T10:15:00.001Z";
    await s.createRun(run("a", "op1", old));
    await s.createRun(run("b", "op1", old, "WORKING"));
    await s.createRun(run("c", "op2", old));
    await s.createRun(run("d", "op1", old, "PROPOSED"));
    await s.expireStale("op1", edge);
    assert.equal(await s.countActive("op1"), 2);
    await s.updateRunIfActive("b", { updatedAt: edge });
    await s.updateRunIfActive("b", { updatedAt: old });
    await s.expireStale("op1", late, "c");
    assert.equal(await s.countActive("op1"), 2);
    await s.expireStale("op1", late);
    assert.equal((await s.getRun("a"))?.failureCode, "INTERRUPTED");
    assert.equal((await s.getRun("b"))?.updatedAt, edge);
    assert.equal((await s.getRun("b"))?.state, "WORKING");
    assert.equal((await s.getRun("c"))?.state, "QUEUED");
    assert.equal((await s.getRun("d"))?.state, "PROPOSED");
    assert.equal(await s.countActive("op1"), 1);
    assert.equal(await s.claimRun("c", late), false);
    assert.equal((await s.getRun("c"))?.failureCode, "INTERRUPTED");
    assert.equal(await s.countActive("op2"), 0);
  });
}

for (const [name, make] of backends) {
  test(name + " rejects late proposals and terminal writes before the next recovery read", async () => {
    const store = await make();
    const start = "2026-12-28T10:00:00.000Z";
    const late = "2026-12-28T10:15:00.001Z";
    await store.createRun(run("a", "op1", start, "WORKING"));
    await store.putSteps("a", steps("a"));
    const proposal = { ...steps("a")[1], state: "PROPOSED" as const, output: "obsolete" };
    assert.equal(await store.commitStep("a", proposal, [], late), false);
    assert.equal(await store.updateRunIfActive("a", { state: "PROPOSED", updatedAt: late }), false);
    assert.equal((await store.getSteps("a"))[1].output, null);
    await store.expireStale("op1", late);
    assert.equal((await store.getRun("a"))?.failureCode, "INTERRUPTED");
  });
}
