import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FRESH_MS, replay } from "../src/lib/frontier/quartet.ts";
import { serveQuartet } from "../src/lib/frontier/quartet-server.ts";

const graph = JSON.parse(readFileSync(new URL("../quartet/graph.json", import.meta.url), "utf8"));
const head = "a".repeat(40);
const matching = async (origin) => {
  assert.equal(origin, "https://szlholdings-szl-frontier.hf.space");
  return head;
};

test("bound observation replays with the exact Python receipt", async () => {
  const response = await serveQuartet(graph, head, false, matching);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  const expected = execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", "-c", [
    "import json, sys",
    "sys.path.insert(0, 'python')",
    "from szl_frontier.quartet import load_graph, receipt",
    "print(json.dumps(receipt(load_graph('quartet/graph.json'), source_revision='a'*40, actor='frontier/quartet')))",
  ].join("\n")], { encoding: "utf8" });
  assert.deepEqual(data.receipt, JSON.parse(expected));
  assert.deepEqual(await replay(data, head, data.checkedAt), data);
  assert.equal(data.productionAuthorization, false);
  assert.equal(data.toolExecution, false);
  assert.equal(data.promotion, "HOLD");
});

test("a preview cannot mint a receipt or stand in for a bound response", async () => {
  const preview = await serveQuartet(graph, null, true, async () => { throw Error(); });
  const data = await preview.json();
  assert.equal(data.binding, "UNBOUND_PREVIEW");
  assert.equal(data.receipt, null);
  await replay(data, null, data.checkedAt);
  await assert.rejects(replay(data, head, data.checkedAt));
});

test("source absence, drift, interruption and graph tampering fail closed", async () => {
  for (const response of await Promise.all([
    serveQuartet(graph, null, false, matching),
    serveQuartet(graph, "main", false, matching),
    serveQuartet(graph, head, false, async () => "b".repeat(40)),
    serveQuartet(graph, head, false, async () => null),
    serveQuartet(graph, head, false, async () => { throw Error("interrupted"); }),
    serveQuartet({ ...graph, edges: graph.edges.slice(1) }, head, false, matching),
    serveQuartet({ ...graph, title: "changed" }, null, true),
  ])) {
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "QUARTET_UNAVAILABLE", promotion: "HOLD", productionAuthorization: false,
    });
  }
  assert.equal((await serveQuartet(graph, head, false, matching)).status, 200);
});

test("replay denies stale, future, mismatched, privileged and partial observations", async () => {
  const data = await (await serveQuartet(graph, head, false, matching)).json();
  for (const change of [
    { graph: { ...graph, quartet: [] } }, { toolExecution: true }, { productionAuthorization: true },
    { expiresAt: data.expiresAt + 1 }, { promotion: "GO" }, { receipt: { ...data.receipt, actor: "other" } },
  ]) await assert.rejects(replay({ ...data, ...change }, head, data.checkedAt));
  await assert.rejects(replay(data, "b".repeat(40), data.checkedAt));
  await assert.rejects(replay(data, head, data.checkedAt + FRESH_MS));
  await assert.rejects(replay(data, head, data.checkedAt - 5001));
});

test("replay accepts the last fresh millisecond and the exact clock skew limit", async () => {
  const data = await (await serveQuartet(graph, head, false, matching)).json();
  for (const now of [data.checkedAt - 5_000, data.expiresAt - 1]) {
    assert.deepEqual(await replay(data, head, now), data);
  }
  for (const now of [data.checkedAt - 5_001, data.expiresAt]) {
    await assert.rejects(replay(data, head, now), /Expired Quartet observation/);
  }
});

test("replay rejects invalid clocks even when the observation is otherwise intact", async () => {
  const data = await (await serveQuartet(graph, head, false, matching)).json();
  for (const now of [NaN, undefined, String(data.checkedAt), data.checkedAt + 0.5]) {
    await assert.rejects(replay(data, head, now), /Expired Quartet observation/);
  }
  const preEpoch = { ...data, checkedAt: -1, expiresAt: FRESH_MS - 1 };
  await assert.rejects(replay(preEpoch, head, 0), /Expired Quartet observation/);
  await assert.rejects(replay({ ...data, checkedAt: 0, expiresAt: FRESH_MS }, head, -1),
    /Expired Quartet observation/);
  const max = Number.MAX_SAFE_INTEGER;
  const overflow = { ...data, checkedAt: max, expiresAt: max + FRESH_MS };
  await assert.rejects(replay(overflow, head, max), /Expired Quartet observation/);
  const stale = { ...data, checkedAt: 0, expiresAt: FRESH_MS };
  await assert.rejects(replay(stale, head, NaN), /Expired Quartet observation/);
});

test("source binding requires an immutable revision even for a matching observation", async () => {
  const data = await (await serveQuartet(graph, head, false, matching)).json();
  for (const revision of ["main", "A".repeat(40), "a".repeat(39)]) {
    const receipt = { ...data.receipt, source_revision: revision };
    await assert.rejects(replay({ ...data, receipt }, revision, data.checkedAt), /Quartet drift/);
  }
});
