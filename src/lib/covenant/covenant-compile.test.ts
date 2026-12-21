import assert from "node:assert/strict";
import test from "node:test";
import { CovenantEngine } from "./engine.ts";
import type { Identity, MemoryRecord, Sensitivity } from "./types";

function identity(purpose: Identity["purpose"] = "evidence-write"): Identity {
  return {
    tenantId: "szl-core",
    securityDomain: "memory-plane",
    subjectId: "test-subject",
    agentId: "test-writer",
    runId: "test-run",
    purpose,
  };
}

function writeInput(
  content: string,
  sensitivity: Sensitivity = "internal",
  expiresAt: string | null = null,
) {
  return {
    identity: identity(),
    tenantId: "szl-core",
    securityDomain: "memory-plane",
    memoryClass: "evidence_memory" as const,
    sensitivity,
    content,
    sourceRefs: ["test://original"],
    expiresAt,
  };
}

test("COMPILE inherits the strict LUB ceiling and fails closed on unknown labels", async () => {
  const engine = new CovenantEngine();
  const a = await engine.write(writeInput("alpha source evidence"));
  const b = await engine.write(writeInput("beta source evidence", "confidential"));
  assert.equal(a.allowed && b.allowed, true);
  const compiled = await engine.compile({
    identity: identity(),
    sources: [a.memory!.id, b.memory!.id],
    content: "combined alpha beta summary",
  });
  assert.equal(compiled.allowed, true);
  assert.equal(compiled.memory!.envelope.sensitivity, "confidential", "LUB(internal, confidential) is confidential");
  assert.deepEqual([...(compiled.memory!.compiledFrom ?? [])].sort(), [a.memory!.id, b.memory!.id].sort());
  assert.match(compiled.memory!.compileReceiptHash ?? "", /^[a-f0-9]{64}$/);
  assert.equal(compiled.receipt.kind, "compile-effect");
  assert.equal(compiled.receipt.operation, "memory.compile");
  assert.equal((await engine.verifyChain()).ok, true);

  // Fail-closed: an unknown (unmapped) source label can never lower the ceiling.
  const forged = await engine.write(writeInput("gamma unlabeled evidence", "ultra-secret" as Sensitivity));
  assert.equal(forged.allowed, true);
  const compiledForged = await engine.compile({
    identity: identity(),
    sources: [a.memory!.id, forged.memory!.id],
    content: "summary over a partially unlabeled set",
  });
  assert.equal(compiledForged.allowed, true);
  assert.equal(compiledForged.memory!.envelope.sensitivity, "secret", "unknown label fails closed to lattice TOP");
  assert.equal((await engine.verifyChain()).ok, true);
});

test("tombstoning a source expires derived artifacts with receipts; re-compilation supersedes", async () => {
  const engine = new CovenantEngine();
  const early = "2031-01-01T00:00:00.000Z";
  const a = await engine.write(writeInput("alpha source evidence", "internal", early));
  const b = await engine.write(writeInput("beta source evidence", "public", null));
  assert.equal(a.allowed && b.allowed, true);
  const compiled = await engine.compile({
    identity: identity(),
    sources: [a.memory!.id, b.memory!.id],
    content: "combined summary v1",
  });
  assert.equal(compiled.allowed, true);
  assert.equal(compiled.memory!.envelope.expiresAt, early, "retention ceiling binds to the earliest source epoch");
  const invalidated = compiled.memory!.compileReceiptHash!;

  const served = await engine.search({ identity: identity("governed-recall"), query: "combined summary" });
  assert.equal(served.hits.some((h) => h.memory.id === compiled.memory!.id), true);

  const expired = await engine.mutateLifecycle(identity(), a.memory!.id, "tombstoned", "memory.delete");
  assert.equal(expired.allowed, true);

  const dep = engine.memories.find((m) => m.id === compiled.memory!.id) as MemoryRecord;
  assert.equal(dep.lifecycle, "expired", "derived artifact expired, never silently deleted");
  const propagation = engine.receipts.find((r) => r.operation === "memory.compile-propagation");
  assert.ok(propagation, "propagation must be receipted");
  assert.ok(propagation!.effect.includes(invalidated), "propagation receipt names the invalidated COMPILE receipt");

  const afterTombstone = await engine.search({ identity: identity("governed-recall"), query: "combined summary" });
  assert.equal(afterTombstone.hits.some((h) => h.memory.id === compiled.memory!.id), false);

  const recompiled = await engine.compile({
    identity: identity(),
    sources: [b.memory!.id],
    content: "combined summary v2",
    supersedes: invalidated,
  });
  assert.equal(recompiled.allowed, true);
  assert.ok(recompiled.receipt.effect.includes(`superseding ${invalidated}`), "superseding receipt references the invalidated one");
  assert.equal(recompiled.memory!.compiledFrom!.length, 1, "re-compilation covers only the remaining source");

  const servedV2 = await engine.search({ identity: identity("governed-recall"), query: "combined summary" });
  assert.equal(servedV2.hits.some((h) => h.memory.id === recompiled.memory!.id), true);
  assert.equal((await engine.verifyChain()).ok, true);
});

test("an agent-supplied source root is refused; gateway-observed roots proceed", async () => {
  const engine = new CovenantEngine();
  const a = await engine.write(writeInput("trustworthy source evidence"));
  assert.equal(a.allowed, true);

  const forgedRoot = "de".repeat(32);
  const refused = await engine.compile({
    identity: identity(),
    sources: [a.memory!.id],
    content: "summary asserting a root the engine never observed",
    suppliedSourceRoot: forgedRoot,
  });
  assert.equal(refused.allowed, false);
  assert.match(refused.reason, /recording independence/);
  assert.equal(refused.receipt.operation, "memory.compile");
  assert.ok(refused.receipt.hash, "refusals are receipted too");
  assert.equal(engine.memories.length, 1, "the refused COMPILE must not store a derived artifact");

  const honest = await engine.compile({
    identity: identity(),
    sources: [a.memory!.id],
    content: "summary over the observed source set",
  });
  assert.equal(honest.allowed, true);
  assert.notEqual(honest.memory!.compileReceiptHash, forgedRoot);

  // A foreign-tenant source can never join a gateway-observed source set.
  const foreign = await engine.write({
    ...writeInput("foreign tenant evidence"),
    identity: { ...identity(), tenantId: "other-tenant" },
    tenantId: "other-tenant",
  });
  assert.equal(foreign.allowed, true);
  const crossCompile = await engine.compile({
    identity: identity(),
    sources: [foreign.memory!.id],
    content: "summary attempting to cite a foreign-tenant source",
  });
  assert.equal(crossCompile.allowed, false);
  assert.match(crossCompile.reason, /gateway-observed/);
  assert.equal((await engine.verifyChain()).ok, true);
});
