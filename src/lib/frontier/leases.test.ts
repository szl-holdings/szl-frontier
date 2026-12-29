import assert from "node:assert/strict";
import test from "node:test";
import { assertUsable, consumeCall, evaluationLeaseBook, issueEvaluationLease, leaseState } from "./leases.ts";

test("issued evaluation lease is usable on allowed target", () => {
  const lease = issueEvaluationLease({
    capability: "observe",
    subject: "operator",
    scope: ["public"],
    ttlSeconds: 60,
    maxCalls: 2,
    allowedTargets: ["huggingface.co"],
    nowIso: "2026-09-20T16:10:00Z",
  });
  assert.equal(lease.state, "ISSUED");
  assert.equal(lease.productionAuthorization, false);
  assertUsable(lease, "huggingface.co", "2026-09-20T16:10:30Z");
});

test("expired and production stamps fail closed", () => {
  const lease = issueEvaluationLease({
    capability: "observe",
    subject: "operator",
    scope: ["public"],
    ttlSeconds: 1,
    maxCalls: 1,
    allowedTargets: ["huggingface.co"],
    nowIso: "2026-09-20T16:10:00Z",
  });
  assert.equal(leaseState(lease, "2026-09-20T16:10:02Z"), "EXPIRED");
  assert.throws(() => assertUsable(lease, "huggingface.co", "2026-09-20T16:10:02Z"), /LEASE_EXPIRED/);
  assert.throws(
    () => assertUsable({ ...lease, productionAuthorization: false, state: "ISSUED" }, "a-11-oy.com", "2026-09-20T16:10:00Z"),
    /LEASE_TARGET_DENIED/,
  );
});

test("publisher deploy lease is revoked in the evaluation book", () => {
  const book = evaluationLeaseBook();
  const deploy = book.leases.find((l) => l.capability === "publisher.deploy");
  assert.equal(deploy?.state, "REVOKED");
  assert.equal(book.productionAuthorization, false);
});

function freshLease(maxCalls: number) {
  return issueEvaluationLease({
    capability: "orchestrator.run",
    subject: "op-1",
    scope: ["orchestrator"],
    ttlSeconds: 3600,
    maxCalls,
    allowedTargets: ["szl-holdings/szl-frontier"],
    nowIso: "2026-12-28T00:00:00Z",
  });
}
const AT = "2026-12-28T00:10:00Z";

test("consumeCall counts a call and leaves its input untouched", () => {
  const lease = freshLease(2);
  const next = consumeCall(lease, "szl-holdings/szl-frontier", AT);
  assert.equal(next.callsUsed, 1);
  assert.equal(next.state, "ISSUED");
  assert.equal(lease.callsUsed, 0);
});

test("consumeCall exhausts at the cap and then refuses", () => {
  const one = consumeCall(freshLease(2), "szl-holdings/szl-frontier", AT);
  const two = consumeCall(one, "szl-holdings/szl-frontier", AT);
  assert.equal(two.callsUsed, 2);
  assert.equal(two.state, "EXHAUSTED");
  assert.throws(() => consumeCall(two, "szl-holdings/szl-frontier", AT), { code: "LEASE_EXHAUSTED" });
});

test("consumeCall refuses a target outside the lease", () => {
  assert.throws(() => consumeCall(freshLease(2), "szl-holdings/a11oy", AT), { code: "LEASE_TARGET_DENIED" });
});

test("consumeCall refuses an expired lease", () => {
  assert.throws(() => consumeCall(freshLease(2), "szl-holdings/szl-frontier", "2026-12-28T02:00:00Z"), { code: "LEASE_EXPIRED" });
});
