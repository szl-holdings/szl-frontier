import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replay } from "../src/lib/frontier/quartet.ts";
import { serveQuartet } from "../src/lib/frontier/quartet-server.ts";

const graph = JSON.parse(readFileSync(new URL("../quartet/graph.json", import.meta.url), "utf8"));
const head = "b".repeat(40);
const identity = {
  schema: "szl.runtime-source/v1",
  source_repository: "szl-holdings/szl-frontier",
  surface: "SZLHOLDINGS/szl-frontier",
  authority: "protected-github-source",
  source_revision: head,
};

test("Python independently replays the HTTP snapshot and rejects drift", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "quartet-readback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deployment = join(dir, "deployment.json");
  const snapshot = join(dir, "snapshot.json");
  const run = (source, body, revision = head) => {
    writeFileSync(deployment, JSON.stringify(source));
    writeFileSync(snapshot, typeof body === "string" ? body : JSON.stringify(body));
    return spawnSync(process.platform === "win32" ? "python" : "python3", [
      "-B", "scripts/check_quartet_runtime.py", "--revision", revision,
      "--deployment", deployment, "--snapshot", snapshot,
    ], { encoding: "utf8" });
  };
  const data = await (await serveQuartet(graph, head, false, async () => head)).json();
  const first = run(identity, data);
  assert.equal(first.status, 0, first.stderr);
  const report = JSON.parse(first.stdout);
  assert.equal(report.payload_sha256, data.receipt.payload_sha256);
  assert.equal(report.productionAuthorization, false);
  assert.equal(report.promotion, "HOLD");
  const reverseKeys = (obj) => Object.fromEntries(Object.entries(obj).reverse());
  for (const reordered of [
    reverseKeys(data),
    { ...data, graph: reverseKeys(data.graph) },
    { ...data, graph: { ...data.graph, nodes: data.graph.nodes.map(reverseKeys) } },
    { ...data, receipt: reverseKeys(data.receipt) },
  ]) {
    const result = run(identity, reordered);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await replay(reordered, head, data.checkedAt), data);
  }
  assert.equal(run(identity, data, "a".repeat(40)).status, 1);
  assert.equal(run({ ...identity, surface: "other" }, data).status, 1);
  for (const change of [
    { checkedAt: 0, expiresAt: 120_000 }, { checkedAt: true }, { expiresAt: data.expiresAt + 1 },
    { receipt: { ...data.receipt, actor: "other" } }, { graph: { ...graph, title: "changed" } },
    { graph: { ...graph, nodes: [...graph.nodes].reverse() } },
    { receipt: { ...data.receipt, gates: [...data.receipt.gates].reverse() } },
    { receipt: { ...data.receipt, extra: false } },
    { receipt: { ...data.receipt, actor: undefined } },
    { promotion: "GO" }, { toolExecution: 0 }, { productionAuthorization: 0 },
    { binding: "UNBOUND_PREVIEW" }, { extra: false },
  ]) {
    const changed = JSON.parse(JSON.stringify({ ...data, ...change }));
    const rejection = run(identity, changed);
    assert.equal(rejection.status, 1);
    assert.match(rejection.stderr, /^Quartet readback failed:/);
    await assert.rejects(replay(changed, head, data.checkedAt));
  }
  const duplicate = '{"schema":"shadowed",' + JSON.stringify(data).slice(1);
  assert.match(run(identity, duplicate).stderr, /duplicate field/);
  assert.equal(run(identity, data).status, 0);
});
