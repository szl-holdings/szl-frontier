import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkedGraph, snapshot } from "../src/lib/frontier/quartet.ts";

const file = (path) => readFileSync(new URL("../" + path, import.meta.url));
const source = file("public/quartet/proofs/Quartet.lean");
const graph = JSON.parse(file("quartet/graph.json").toString("utf8"));

test("the conditional proof matches the panel pin and fits its read limit", () => {
  const panel = file("src/components/quartet-panel.tsx").toString("utf8");
  const hash = createHash("sha256").update(source).digest("hex");
  assert.ok(source.length > 0 && source.length <= 16384);
  assert.ok(panel.includes('const PROOF_SHA = "' + hash + '"'));
  assert.ok(panel.includes('fetch("/quartet/proofs/Quartet.lean"'));
});

test("BCHM review is a role, and the conditional artifact never promotes the graph", async () => {
  const checked = await checkedGraph(graph);
  const incoming = checked.edges.filter(([, to]) => to === "bchm").map(([id]) => id);
  const assigned = checked.quartet.filter(role => incoming.includes(role.id));
  const inputs = checked.nodes.filter(node => incoming.includes(node.id));
  assert.deepEqual(assigned.map(role => role.id), ["referee"]);
  assert.deepEqual(inputs.map(node => node.id), ["section_extension"]);
  assert.equal(checked.nodes.find(node => node.id === "bchm").status, "proposed");
  for (const rev of [null, "a".repeat(40)]) {
    const view = snapshot(checked, rev, 1000);
    assert.equal(view.promotion, "HOLD");
    assert.equal(view.productionAuthorization, false);
    assert.equal(view.toolExecution, false);
    assert.equal(Boolean(view.receipt), rev !== null);
  }
});
