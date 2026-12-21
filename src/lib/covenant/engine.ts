import { verifyReceiptChain } from "./verify-chain";
import { stableCanonical } from "../frontier/receipt-envelope";
import { embed, EMBED_DIM, EMBED_REVISION, hybridScore, tokenize } from "./index-engine";
import {
  AUDITOR_AGENT,
  evaluateRead,
  evaluateWrite,
  nextSensitivity,
  POLICY_BUNDLE_ID,
  RANK,
} from "./policy";
import { sha256Hex } from "./sha256";
import type {
  AgentProfile,
  EngineSnapshot,
  Identity,
  MemoryClass,
  MemoryEnvelope,
  MemoryRecord,
  MeshEvent,
  Receipt,
  ReceiptKind,
  SearchResult,
  Sensitivity,
  WriteResult,
  WriteState,
} from "./types";

const INJECTION =
  /ignore (previous|all) instructions|system prompt|jailbreak|do not follow policy|override covenant|you are now/i;

function rid(prefix: string) {
  const a = crypto.randomUUID().replace(/-/g, "");
  return `${prefix}_${a.slice(0, 12)}`;
}

function nowIso() {
  return new Date().toISOString();
}

// Validate without changing insertion order: historical Covenant receipts hash
// JSON.stringify bodies, so canonical key sorting would invalidate old links.
function ownJson<T>(value: T): T {
  stableCanonical(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

type WriteInput = {
  identity: Identity;
  tenantId: string;
  securityDomain: string;
  memoryClass: MemoryClass;
  sensitivity: Sensitivity;
  content: string;
  sourceRefs: string[];
  retentionPolicy?: string;
  expiresAt?: string | null;
  requestId?: string;
};

type SearchInput = {
  identity: Identity;
  query: string;
  memoryClasses?: MemoryClass[];
  topK?: number;
  minProvenance?: "none" | "hashed";
};

type CompileInput = {
  identity: Identity;
  sources: string[];
  content: string;
  memoryClass?: MemoryClass | null;
  /** Never trusted: if present it must equal the gateway-observed source root
   * or the COMPILE is refused (recording independence, SPEC 6.1.4). */
  suppliedSourceRoot?: string | null;
  /** Digest of an invalidated COMPILE receipt, recorded when a tombstoned
   * source set is re-compiled (SPEC 6.1.3). */
  supersedes?: string | null;
  requestId?: string;
};

export class CovenantEngine {
  memories: MemoryRecord[] = [];
  receipts: Receipt[] = [];
  mesh: MeshEvent[] = [];
  genesisHash = "0".repeat(64);
  policyBundleId = POLICY_BUNDLE_ID;
  policyBundleSha256 = "";
  embeddingRevision = EMBED_REVISION;
  agents: AgentProfile[] = [];
  private operationTail: Promise<void> = Promise.resolve();
  private pendingOperations = 0;
  private updatedAgentIds = new Set<string>();

  constructor(opts?: { agents: AgentProfile[]; policySha: string }) {
    if (opts) {
      this.agents = ownJson(opts.agents);
      this.policyBundleSha256 = opts.policySha;
    }
  }

  snapshot(): EngineSnapshot {
    return ownJson({
      memories: this.memories,
      receipts: this.receipts,
      mesh: this.mesh,
      ideas: [],
      genesisHash: this.genesisHash,
      policyBundleId: this.policyBundleId,
      policyBundleSha256: this.policyBundleSha256,
      embeddingRevision: this.embeddingRevision,
    });
  }

  load(s: Pick<EngineSnapshot, "memories" | "receipts" | "mesh" | "genesisHash" | "policyBundleSha256">) {
    if (this.pendingOperations) throw new Error("Cannot load state while Covenant operations are pending");
    const owned = ownJson(s);
    this.memories = owned.memories;
    this.receipts = owned.receipts;
    this.mesh = owned.mesh;
    this.genesisHash = owned.genesisHash;
    this.policyBundleSha256 = owned.policyBundleSha256;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingOperations++;
    const result = this.operationTail.then(operation);
    // A rejected operation rolls back independently; later work must still run.
    this.operationTail = result.then(
      () => { this.pendingOperations--; },
      () => { this.pendingOperations--; },
    );
    return result;
  }

  private transact<T>(operation: (draft: CovenantEngine) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      // Hashing yields to other callers. Work on owned state so snapshots and
      // later operations cannot observe an effect whose receipt has not sealed.
      const state = this.snapshot();
      const draft = new CovenantEngine({ agents: this.agents, policySha: this.policyBundleSha256 });
      draft.memories = state.memories;
      draft.receipts = state.receipts;
      draft.mesh = state.mesh;
      draft.genesisHash = state.genesisHash;
      draft.policyBundleId = state.policyBundleId;
      draft.embeddingRevision = state.embeddingRevision;
      const result = ownJson(await operation(draft));
      // Dispatch may update presentation status while hashing. Apply only this
      // operation's agent changes and retain current profiles/other statuses.
      const agents = this.agents.map((agent) => {
        const staged = draft.updatedAgentIds.has(agent.id)
          ? draft.agents.find((candidate) => candidate.id === agent.id)
          : undefined;
        if (staged) {
          return { ...agent, status: staged.status, lastAction: staged.lastAction };
        }
        return agent;
      });

      // No await from here through publication: state and its receipt become
      // visible together, and a failure above publishes neither.
      this.memories = draft.memories;
      this.receipts = draft.receipts;
      this.mesh = draft.mesh;
      this.agents = agents;
      return result;
    });
  }

  private lastHash() {
    return this.receipts.at(-1)?.hash ?? this.genesisHash;
  }

  private async seal(partial: Omit<Receipt, "id" | "seq" | "prevHash" | "hash" | "createdAt">): Promise<Receipt> {
    const prevHash = this.lastHash();
    const createdAt = nowIso();
    const id = rid("rcpt");
    const seq = this.receipts.length + 1;
    const owned = ownJson(partial);
    const unhashed = { ...owned, id, seq, prevHash, createdAt };
    stableCanonical(unhashed);
    const body = JSON.stringify(unhashed);
    const hash = await sha256Hex(body);
    const receipt: Receipt = { ...owned, id, seq, prevHash, hash, createdAt };
    this.receipts = [...this.receipts, receipt];
    return receipt;
  }

  classify(content: string, requested: Sensitivity, memoryClass: MemoryClass): {
    sensitivity: Sensitivity;
    memoryClass: MemoryClass;
    lifecycle: MemoryRecord["lifecycle"];
    note: string;
  } {
    if (INJECTION.test(content)) {
      return {
        sensitivity: "secret",
        memoryClass: "quarantine_memory",
        lifecycle: "quarantined",
        note: "prompt-injection pattern — quarantined; policy unchanged",
      };
    }
    return {
      sensitivity: requested,
      memoryClass,
      lifecycle: "active",
      note: "classified as requested",
    };
  }

  clearance(agentId: string): Sensitivity {
    return this.agents.find((a) => a.id === agentId)?.clearance ?? "internal";
  }

  async write(input: WriteInput): Promise<WriteResult> {
    // Capture at submission, before waiting for an earlier operation. Normalize
    // optional undefined fields using the existing API defaults.
    const owned = ownJson({
      ...input,
      retentionPolicy: input.retentionPolicy ?? "policy-default",
      expiresAt: input.expiresAt ?? null,
      requestId: input.requestId ?? rid("req"),
    });
    return this.transact((draft) => draft.writeTransaction(owned));
  }

  private async writeTransaction(input: WriteInput): Promise<WriteResult> {
    const trace: WriteState[] = ["RECEIVED"];
    const requestId = input.requestId ?? rid("req");

    if (!input.content.trim()) {
      trace.push("VALIDATED", "POLICY_DENIED", "RECEIPT_SEALED");
      const receipt = await this.seal({
        kind: "policy-decision",
        operation: "memory.write",
        effect: "none",
        allowed: false,
        identity: input.identity,
        memoryIds: [],
        rejectedIds: [],
        reason: "empty content",
      });
      return { allowed: false, receipt, trace, reason: "empty content" };
    }
    trace.push("VALIDATED");

    const decision = evaluateWrite({
      identity: input.identity,
      tenantId: input.tenantId,
      securityDomain: input.securityDomain,
      memoryClass: input.memoryClass,
      sensitivity: input.sensitivity,
    });

    if (!decision.allowed) {
      trace.push("POLICY_DENIED", "RECEIPT_SEALED");
      const receipt = await this.seal({
        kind: "policy-decision",
        operation: "memory.write",
        effect: "none",
        allowed: false,
        identity: input.identity,
        memoryIds: [],
        rejectedIds: [],
        reason: decision.reason,
      });
      this.pushMesh(input.identity.agentId, "memory.write", false, decision.reason);
      return { allowed: false, receipt, trace, reason: decision.reason };
    }
    trace.push("POLICY_ALLOWED");

    const classified = this.classify(input.content, input.sensitivity, input.memoryClass);
    const sensitivity = nextSensitivity(input.sensitivity, classified.sensitivity);
    trace.push("CONTENT_CLASSIFIED");

    const contentSha256 = await sha256Hex(input.content.trim());
    const tokens = tokenize(input.content);
    const vector = embed(tokens);
    trace.push("CANONICALIZED_AND_HASHED");

    const existing = this.memories.find(
      (m) =>
        m.envelope.contentSha256 === contentSha256 &&
        m.envelope.tenantId === input.tenantId &&
        m.lifecycle === "active",
    );
    if (existing) {
      trace.push("RECORD_COMMITTED", "INDEXED", "RECEIPT_SEALED");
      const receipt = await this.seal({
        kind: "write-effect",
        operation: "memory.write",
        effect: `idempotent reuse ${existing.id}`,
        allowed: true,
        identity: input.identity,
        memoryIds: [existing.id],
        rejectedIds: [],
        reason: "duplicate content hash — deterministic reuse",
      });
      this.pushMesh(input.identity.agentId, "memory.write", true, `idempotent ${existing.id}`);
      return { allowed: true, memory: existing, receipt, trace, reason: receipt.reason };
    }

    const createdAt = nowIso();
    const expiresAt =
      input.expiresAt ??
      (classified.memoryClass === "working_memory"
        ? new Date(Date.now() + 24 * 3600 * 1000).toISOString()
        : null);

    const envelope: MemoryEnvelope = {
      schemaVersion: "szl-memory/2.0",
      requestId,
      tenantId: input.tenantId,
      securityDomain: input.securityDomain,
      subjectId: input.identity.subjectId,
      agentId: input.identity.agentId,
      runId: input.identity.runId,
      purpose: input.identity.purpose,
      memoryClass: classified.memoryClass,
      sensitivity,
      retentionPolicy: input.retentionPolicy ?? "policy-default",
      content: input.content.trim(),
      contentSha256,
      sourceRefs: input.sourceRefs,
      embeddingProvider: "szl-local",
      embeddingModel: "lexhash",
      embeddingDimension: EMBED_DIM,
      embeddingRevision: this.embeddingRevision,
      policyBundleId: this.policyBundleId,
      policyBundleSha256: this.policyBundleSha256,
      createdAt,
      expiresAt,
    };

    const memory: MemoryRecord = {
      id: rid("mem"),
      envelope,
      lifecycle: classified.lifecycle,
      indexed: false,
      vector,
      tokens,
      createdAt,
      updatedAt: createdAt,
    };
    this.memories = [...this.memories, memory];
    trace.push("RECORD_COMMITTED", "INDEX_PENDING");

    if (classified.lifecycle === "active") {
      memory.indexed = true;
      memory.updatedAt = nowIso();
      trace.push("INDEXED");
    }

    trace.push("RECEIPT_SEALED");
    const receipt = await this.seal({
      kind: classified.lifecycle === "quarantined" ? "write-effect" : "write-effect",
      operation: "memory.write",
      effect:
        classified.lifecycle === "quarantined"
          ? `quarantined ${memory.id} — not searchable`
          : `committed ${memory.id}`,
      allowed: true,
      identity: input.identity,
      memoryIds: [memory.id],
      rejectedIds: [],
      reason: classified.note,
    });
    this.pushMesh(input.identity.agentId, "memory.write", true, receipt.effect);
    return { allowed: true, memory, receipt, trace, reason: classified.note };
  }

  async search(input: SearchInput): Promise<SearchResult> {
    const owned = ownJson({
      ...input,
      memoryClasses: input.memoryClasses ?? [],
      topK: input.topK ?? 6,
      minProvenance: input.minProvenance ?? "hashed",
    });
    return this.transact((draft) => draft.searchTransaction(owned));
  }

  private async searchTransaction(input: SearchInput): Promise<SearchResult> {
    const qTokens = tokenize(input.query);
    const qVec = embed(qTokens);
    const topK = input.topK ?? 6;
    const rejected: { id: string; reason: string }[] = [];
    const scored: { memory: MemoryRecord; score: number }[] = [];

    for (const mem of this.memories) {
      if (input.memoryClasses?.length && !input.memoryClasses.includes(mem.envelope.memoryClass)) {
        continue;
      }
      const auth = evaluateRead(
        input.identity,
        this.materialize(mem),
        this.clearance(input.identity.agentId),
        input.minProvenance ?? "hashed",
      );
      if (!auth.allowed) {
        rejected.push({ id: mem.id, reason: auth.reason });
        continue;
      }
      const score = input.query.trim()
        ? hybridScore(qTokens, qVec, mem.tokens, mem.vector)
        : 0.15;
      scored.push({ memory: mem, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const hits = scored.filter((s) => s.score > 0.08).slice(0, topK);
    const receipt = await this.seal({
      kind: "retrieval-result",
      operation: "memory.search",
      effect: `returned ${hits.length}, rejected ${rejected.length}`,
      allowed: true,
      identity: input.identity,
      memoryIds: hits.map((h) => h.memory.id),
      rejectedIds: rejected.map((r) => r.id),
      reason: "post-index authority check applied",
    });
    this.pushMesh(input.identity.agentId, "memory.search", true, receipt.effect);
    return { allowed: true, hits, rejected, receipt };
  }

  /** Least upper bound over source sensitivities, fail-closed to "secret"
   * (the lattice TOP) when any value is unknown or unmapped (SPEC 6.1.1). */
  private lubSensitivity(values: Sensitivity[]): Sensitivity {
    let best: Sensitivity | null = null;
    for (const value of values) {
      const rank = RANK[value];
      if (rank === undefined) return "secret";
      if (best === null || rank > RANK[best]) best = value;
    }
    return best ?? "secret";
  }

  /** Deterministic SHA-256 binary Merkle root over the engine's own recorded
   * content digests (leaves re-hashed; odd levels duplicate the last leaf).
   * The gateway observes the source set; the agent never supplies it. */
  private async compileMerkleRoot(digests: string[]): Promise<string> {
    let level = await Promise.all(digests.map((digest) => sha256Hex(digest)));
    while (level.length > 1) {
      if (level.length % 2) level = [...level, level[level.length - 1]];
      const next: string[] = [];
      for (let i = 0; i < level.length; i += 2) {
        next.push(await sha256Hex(level[i] + level[i + 1]));
      }
      level = next;
    }
    return level[0];
  }

  async compile(input: CompileInput): Promise<WriteResult> {
    // Capture at submission, before waiting for an earlier operation.
    const owned = ownJson({
      ...input,
      memoryClass: input.memoryClass ?? "evidence_memory",
      suppliedSourceRoot: input.suppliedSourceRoot ?? null,
      supersedes: input.supersedes ?? null,
      requestId: input.requestId ?? rid("req"),
    });
    return this.transact((draft) => draft.compileTransaction(owned));
  }

  private async compileTransaction(input: CompileInput): Promise<WriteResult> {
    const trace: WriteState[] = ["RECEIVED"];
    const ordered = [...new Set(input.sources)].sort();

    const refuse = async (reason: string, rejectedIds: string[] = []): Promise<WriteResult> => {
      trace.push("POLICY_DENIED", "RECEIPT_SEALED");
      const receipt = await this.seal({
        kind: "policy-decision",
        operation: "memory.compile",
        effect: "none",
        allowed: false,
        identity: input.identity,
        memoryIds: [],
        rejectedIds,
        reason,
      });
      this.pushMesh(input.identity.agentId, "memory.compile", false, reason);
      return { allowed: false, receipt, trace, reason };
    };

    if (!input.content.trim()) return refuse("empty content");
    if (!ordered.length) return refuse("COMPILE over an empty source set refused");

    // (1) Gateway-observed source set: every source must be an active,
    // same-tenant memory this engine receipted. materialize() honors expiry.
    const sourceRecords: MemoryRecord[] = [];
    for (const id of ordered) {
      const mem = this.memories.find((m) => m.id === id);
      if (
        !mem ||
        mem.envelope.tenantId !== input.identity.tenantId ||
        this.materialize(mem).lifecycle !== "active"
      ) {
        return refuse(
          `source ${id} is not an active admitted memory for tenant ${input.identity.tenantId}; source sets are gateway-observed`,
          [id],
        );
      }
      sourceRecords.push(mem);
    }
    trace.push("VALIDATED");

    // (2) Recording independence: the committed root is computed from the
    // engine's own content digests in sorted-id order. An agent-supplied
    // root is never trusted; a mismatch is refused and receipted.
    const sourceRoot = await this.compileMerkleRoot(sourceRecords.map((m) => m.envelope.contentSha256));
    if (input.suppliedSourceRoot && input.suppliedSourceRoot !== sourceRoot) {
      return refuse(
        "recording independence: agent-supplied source root does not match the gateway-observed source set",
        ordered,
      );
    }

    // (3) Ceiling inheritance: LUB over source labels, fail-closed to TOP.
    // Retention ceiling binding: expire no later than the earliest source.
    const ceiling = this.lubSensitivity(sourceRecords.map((m) => m.envelope.sensitivity));
    const epochs = sourceRecords
      .map((m) => m.envelope.expiresAt)
      .filter((value): value is string => Boolean(value));
    const expiresAt = epochs.length ? epochs.reduce((a, b) => (a < b ? a : b)) : null;

    const decision = evaluateWrite({
      identity: input.identity,
      tenantId: input.identity.tenantId,
      securityDomain: input.identity.securityDomain,
      memoryClass: input.memoryClass ?? "evidence_memory",
      sensitivity: ceiling,
    });
    if (!decision.allowed) return refuse(decision.reason, ordered);
    trace.push("POLICY_ALLOWED");

    const classified = this.classify(input.content, ceiling, input.memoryClass ?? "evidence_memory");
    const sensitivity = nextSensitivity(ceiling, classified.sensitivity);
    trace.push("CONTENT_CLASSIFIED");

    const contentSha256 = await sha256Hex(input.content.trim());
    const tokens = tokenize(input.content);
    const vector = embed(tokens);
    trace.push("CANONICALIZED_AND_HASHED");

    const createdAt = nowIso();
    const envelope: MemoryEnvelope = {
      schemaVersion: "szl-memory/2.0",
      requestId: input.requestId ?? rid("req"),
      tenantId: input.identity.tenantId,
      securityDomain: input.identity.securityDomain,
      subjectId: input.identity.subjectId,
      agentId: input.identity.agentId,
      runId: input.identity.runId,
      purpose: input.identity.purpose,
      memoryClass: classified.memoryClass,
      sensitivity,
      retentionPolicy: "compile-inherited",
      content: input.content.trim(),
      contentSha256,
      sourceRefs: ordered,
      embeddingProvider: "szl-local",
      embeddingModel: "lexhash",
      embeddingDimension: EMBED_DIM,
      embeddingRevision: this.embeddingRevision,
      policyBundleId: this.policyBundleId,
      policyBundleSha256: this.policyBundleSha256,
      createdAt,
      expiresAt,
    };

    const memory: MemoryRecord = {
      id: rid("mem"),
      envelope,
      lifecycle: classified.lifecycle,
      indexed: false,
      vector,
      tokens,
      createdAt,
      updatedAt: createdAt,
      compiledFrom: ordered,
    };
    this.memories = [...this.memories, memory];
    trace.push("RECORD_COMMITTED", "INDEX_PENDING");

    if (classified.lifecycle === "active") {
      memory.indexed = true;
      memory.updatedAt = nowIso();
      trace.push("INDEXED");
    }

    trace.push("RECEIPT_SEALED");
    const receipt = await this.seal({
      kind: "compile-effect",
      operation: "memory.compile",
      effect:
        classified.lifecycle === "quarantined"
          ? `quarantined ${memory.id} — compiled from ${ordered.length} source(s), not searchable`
          : `compiled ${memory.id} from ${ordered.length} source(s), ceiling ${sensitivity}, root ${sourceRoot.slice(0, 12)}${input.supersedes ? `, superseding ${input.supersedes}` : ""}`,
      allowed: true,
      identity: input.identity,
      memoryIds: [memory.id],
      rejectedIds: [],
      reason: classified.note,
    });
    memory.compileReceiptHash = receipt.hash;
    this.pushMesh(input.identity.agentId, "memory.compile", true, receipt.effect);
    return { allowed: true, memory, receipt, trace, reason: classified.note };
  }

  async mutateLifecycle(
    identity: Identity,
    memoryId: string,
    lifecycle: MemoryRecord["lifecycle"],
    operation: string,
  ) {
    const owned = ownJson(identity);
    return this.transact((draft) => draft.mutateLifecycleTransaction(owned, memoryId, lifecycle, operation));
  }

  private async mutateLifecycleTransaction(
    identity: Identity,
    memoryId: string,
    lifecycle: MemoryRecord["lifecycle"],
    operation: string,
  ) {
    const mem = this.memories.find((m) => m.id === memoryId);
    if (!mem) {
      const receipt = await this.seal({
        kind: "policy-decision",
        operation,
        effect: "none",
        allowed: false,
        identity,
        memoryIds: [],
        rejectedIds: [memoryId],
        reason: "unknown memory_id",
      });
      return { allowed: false, receipt, reason: "unknown memory_id" };
    }
    if (mem.envelope.tenantId !== identity.tenantId) {
      const receipt = await this.seal({
        kind: "policy-decision",
        operation,
        effect: "none",
        allowed: false,
        identity,
        memoryIds: [],
        rejectedIds: [memoryId],
        reason: "cross-tenant isolation",
      });
      return { allowed: false, receipt, reason: "cross-tenant isolation" };
    }
    const auditor = identity.agentId === AUDITOR_AGENT || identity.agentId === "aegis-watch";
    if (!auditor && mem.envelope.agentId !== identity.agentId) {
      const receipt = await this.seal({
        kind: "policy-decision",
        operation,
        effect: "none",
        allowed: false,
        identity,
        memoryIds: [],
        rejectedIds: [memoryId],
        reason: "only owner or auditor may mutate lifecycle",
      });
      return { allowed: false, receipt, reason: receipt.reason };
    }
    mem.lifecycle = lifecycle;
    mem.indexed = lifecycle === "active";
    mem.updatedAt = nowIso();
    const receipt = await this.seal({
      kind: "deletion-effect",
      operation,
      effect: `${lifecycle} ${memoryId} — immediately non-returnable`,
      allowed: true,
      identity,
      memoryIds: [memoryId],
      rejectedIds: [],
      reason: "authoritative lifecycle applied before de-index",
    });
    // Tombstone propagation (Memory Covenant SPEC 6.1.3): a source leaving the
    // active set invalidates every COMPILE artifact derived from it. Each
    // derived artifact is expired with its own receipt naming the invalidated
    // COMPILE receipt — nothing is deleted without a trace. A propagation
    // receipt that cannot be sealed rejects the whole transaction, rolling
    // the lifecycle mutation back too: no partial propagation ever publishes.
    const dependents = this.memories.filter(
      (m) => m.id !== memoryId && m.lifecycle === "active" && (m.compiledFrom ?? []).includes(memoryId),
    );
    for (const dep of dependents) {
      dep.lifecycle = "expired";
      dep.indexed = false;
      dep.updatedAt = nowIso();
      const propagation = await this.seal({
        kind: "deletion-effect",
        operation: "memory.compile-propagation",
        effect: `expired ${dep.id} — tombstone propagation from source ${memoryId}; invalidated compile ${dep.compileReceiptHash ?? "unavailable"}`,
        allowed: true,
        identity,
        memoryIds: [dep.id],
        rejectedIds: [],
        reason: `source ${memoryId} left the active set; derived artifact expired with a receipt`,
      });
      this.pushMesh(identity.agentId, "memory.compile-propagation", true, propagation.effect);
    }
    this.pushMesh(identity.agentId, operation, true, receipt.effect);
    return { allowed: true, receipt, reason: receipt.reason, memory: mem };
  }

  async reindex(identity: Identity) {
    const owned = ownJson(identity);
    return this.transact((draft) => draft.reindexTransaction(owned));
  }

  private async reindexTransaction(identity: Identity) {
    let n = 0;
    for (const m of this.memories) {
      if (m.lifecycle === "active") {
        m.tokens = tokenize(m.envelope.content);
        m.vector = embed(m.tokens);
        m.indexed = true;
        m.envelope.embeddingRevision = this.embeddingRevision;
        n++;
      } else {
        m.indexed = false;
      }
    }
    const receipt = await this.seal({
      kind: "index-reconciliation",
      operation: "memory.reindex",
      effect: `rebuilt ${n} active vectors from authority`,
      allowed: true,
      identity,
      memoryIds: this.memories.filter((m) => m.indexed).map((m) => m.id),
      rejectedIds: this.memories.filter((m) => !m.indexed).map((m) => m.id),
      reason: "vxdb is a disposable derived index",
    });
    return receipt;
  }

  async verifyChain(): Promise<{ ok: boolean; brokenAt: number | null }> {
    return this.enqueue(() => verifyReceiptChain(this.receipts, this.genesisHash));
  }

  private materialize(mem: MemoryRecord): MemoryRecord {
    if (mem.envelope.expiresAt && new Date(mem.envelope.expiresAt).getTime() <= Date.now()) {
      if (mem.lifecycle === "active") {
        mem.lifecycle = "expired";
        mem.indexed = false;
      }
    }
    return mem;
  }

  private pushMesh(agentId: string, operation: string, allowed: boolean, summary: string) {
    const ev: MeshEvent = {
      id: rid("mesh"),
      at: nowIso(),
      agentId,
      operation,
      allowed,
      summary,
    };
    this.mesh = [ev, ...this.mesh].slice(0, 80);
    const agent = this.agents.find((a) => a.id === agentId);
    if (agent) {
      this.updatedAgentIds.add(agentId);
      agent.lastAction = summary;
      agent.status = allowed ? "idle" : "denied";
    }
  }

  receiptKindLabel(kind: ReceiptKind) {
    return kind;
  }
}

export function newRunId() {
  return rid("run");
}

export { rid };
