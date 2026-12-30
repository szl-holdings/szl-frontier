// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, stat, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inspectSolo, runSolo, soloCommand } from "./frontier-solo.mjs";

const task = "Draft one test for addition.";
const proposal = "assert.equal(2 + 2, 4);";
const plan = { steps: [{ kind: "code", instruction: task }] };
const tags = {
  "kimi-k3.1-pro": "f9d7b437bb5a35bfa7eb046527b99b662a6bf826d5be107d144d0564610d7e3e",
  "nemotron-3.5-super": "fa8199a1ecf9c22adb289822c52f8f8b7c3820a1ad23b581c53278997dd801be"
};
function fixture(verdict = "AGREE") {
  const calls = [];
  const answers = [JSON.stringify(plan), proposal, JSON.stringify({ verdict, reasons: ["Reviewed the draft."] })];
  const fetchImpl = async (url, init) => {
    if (url === "http://127.0.0.1:11434/api/tags") {
      return Response.json({ models: Object.entries(tags).map(([name, digest]) => ({
        name: name + ":cloud", remote_host: "https://ollama.com", remote_model: name, digest,
      })) });
    }
    const { model } = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    const content = answers[calls.length];
    calls.push([url, init.method, model, headers.has("authorization"), headers.has("cookie")]);
    return Response.json({ model, done: true, done_reason: "stop",
      message: { role: "assistant", content }, prompt_eval_count: 9, eval_count: 3 });
  };
  return { calls, fetchImpl };
}

test("invalid input or missing explicit cloud permission never calls Ollama", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("unexpected fetch"); };
  for (const [input, allowCloud] of [[task, undefined], [task, false], [task, "true"], [" ", true], ["bad\0task", true]]) {
    await assert.rejects(runSolo(input, { allowCloud, fetchImpl }));
  }
  await assert.rejects(soloCommand(["run", "out"], [Buffer.from(task)], fetchImpl));
  assert.equal(calls, 0);
});

for (const [verdict, state] of [["AGREE", "PROPOSED"], ["DISAGREE", "DISPUTED"], ["ABSTAIN", "DISPUTED"]]) {
  test("solo JSON round trip preserves " + verdict + " without execution", async () => {
    const { fetchImpl, calls } = fixture(verdict);
    const record = await runSolo(task, { allowCloud: true, fetchImpl });
    const models = ["kimi-k3.1-pro:cloud", "kimi-k3.1-pro:cloud", "nemotron-3.5-super:cloud"];
    assert.deepEqual(calls, models.map(m => ["http://127.0.0.1:11434/api/chat", "POST", m, false, false]));
    assert.equal(record.run.lease.callsUsed, 3);
    assert.equal(record.run.receipts.length, 4);
    assert.deepEqual([record.authority, record.productionAuthorization, record.executed], ["NONE", false, false]);
    const anchor = record.run.receipts.at(-1).digestSha256;
    const view = await inspectSolo(JSON.parse(JSON.stringify(record)), anchor);
    assert.deepEqual([view.state, view.evidence, view.verdict, view.anchor], [state, "MATCHED", verdict, anchor]);
    assert.equal(view.usage.length, 3);
    assert.equal(view.totalTokens, 36);
    assert.equal(view.steps.length, 1);
    assert.equal(view.steps[0].output, proposal);
    assert.equal(view.steps[0].executed, false);
  });
}

test("inspection refuses changed output, receipt or independent anchor", async () => {
  const record = await runSolo(task, { allowCloud: true, fetchImpl: fixture().fetchImpl });
  const anchor = record.run.receipts.at(-1).digestSha256;
  const a = structuredClone(record), b = structuredClone(record);
  a.steps[0].output = "altered";
  b.run.receipts[1].payload.body.executed = true;
  await assert.rejects(inspectSolo(a, anchor));
  await assert.rejects(inspectSolo(b, anchor));
  await assert.rejects(inspectSolo(record, (anchor[0] === "0" ? "1" : "0") + anchor.slice(1)));
});

test("no transport retry and no second step", async () => {
  for (const response of [new Response(null, { status: 429 }), Response.json({
    model: "kimi-k3.1-pro", done: true, done_reason: "stop",
    message: { role: "assistant", content: JSON.stringify({ steps: [...plan.steps, ...plan.steps] }) },
  })]) {
    let calls = 0;
    const record = await runSolo(task, { allowCloud: true, fetchImpl: async () => { calls++; return response; } });
    assert.equal(calls, 1);
    assert.equal(record.run.state, "FAILED");
    assert.equal(record.run.lease.callsUsed, 1);
  }
});

test("model drift blocks the run before any task leaves the host", async () => {
  const { fetchImpl, calls } = fixture();
  await assert.rejects(soloCommand(["run", "unused", "--allow-cloud"], [Buffer.from(task)], async (...args) => {
    const body = await (await fetchImpl(...args)).json();
    body.models[1].digest = "a".repeat(64);
    return Response.json(body);
  }), /MODEL_TAG_DRIFT/);
  assert.equal(calls.length, 0);
});

test("reserve output once, then check the saved bytes and receipts without any network", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "frontier-solo-")), "run.json");
  const { fetchImpl, calls } = fixture();
  const args = ["run", path, "--allow-cloud"];
  const r = await soloCommand(args, [Buffer.from(task)], fetchImpl);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  await assert.rejects(soloCommand(args, [Buffer.from(task)], fetchImpl), { code: "EEXIST" });
  assert.equal(calls.length, 3);
  let requests = 0;
  const verify = () => soloCommand(["verify", path, r.anchor, r.fileSha256], null, () => { requests++; });
  assert.equal((await verify()).steps[0].output, proposal);
  await appendFile(path, " ");
  await assert.rejects(verify(), /FILE_MISMATCH/);
  assert.equal(requests, 0);
});
