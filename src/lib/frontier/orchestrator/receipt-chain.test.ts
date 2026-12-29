import { test } from "node:test";
import assert from "node:assert/strict";
import { chainReceipt, verifyChain } from "./receipt-chain.ts";

test("first link has null prev and index 0", async () => {
  const a = await chainReceipt({ kind: "orchestrator-plan", body: { x: 1 }, prev: null });
  assert.equal(a.payload.prevDigestSha256, null);
  assert.equal(a.payload.index, 0);
});

test("second link binds the first digest", async () => {
  const a = await chainReceipt({ kind: "orchestrator-plan", body: { x: 1 }, prev: null });
  const b = await chainReceipt({ kind: "orchestrator-review", body: { y: 2 }, prev: a });
  assert.equal(b.payload.prevDigestSha256, a.digestSha256);
  assert.equal(b.payload.index, 1);
  assert.deepEqual(await verifyChain([a, b]), { ok: true });
});

test("edited body is caught", async () => {
  const a = await chainReceipt({ kind: "orchestrator-plan", body: { x: 1 }, prev: null });
  const b = await chainReceipt({ kind: "orchestrator-review", body: { y: 2 }, prev: a });
  const forged = { ...a, payload: { ...a.payload, body: { x: 9 } } };
  assert.deepEqual(await verifyChain([forged, b]), { ok: false, index: 0, code: "DIGEST_MISMATCH" });
});

test("reordered chain is caught", async () => {
  const a = await chainReceipt({ kind: "orchestrator-plan", body: { x: 1 }, prev: null });
  const b = await chainReceipt({ kind: "orchestrator-review", body: { y: 2 }, prev: a });
  assert.deepEqual(await verifyChain([b, a]), { ok: false, index: 0, code: "INDEX_MISMATCH" });
});

test("a link that names the wrong previous digest is caught", async () => {
  const a = await chainReceipt({ kind: "orchestrator-plan", body: { x: 1 }, prev: null });
  const other = await chainReceipt({ kind: "orchestrator-plan", body: { x: 2 }, prev: null });
  const b = await chainReceipt({ kind: "orchestrator-review", body: { y: 2 }, prev: other });
  assert.deepEqual(await verifyChain([a, b]), { ok: false, index: 1, code: "PREV_MISMATCH" });
});

test("empty chain verifies", async () => {
  assert.deepEqual(await verifyChain([]), { ok: true });
});

test("unreadable or authorizing envelopes fail the check without crashing history", async () => {
  const a = await chainReceipt({ kind: "orchestrator-plan", body: { x: 1 }, prev: null });
  for (const link of [null, {...a, payload: null}, {...a, authority:"OWNER"}, {...a, productionAuthorization:true}]) {
    assert.deepEqual(await verifyChain([link as unknown as typeof a]), {ok:false,index:0,code:"MALFORMED_LINK"});
  }
});
