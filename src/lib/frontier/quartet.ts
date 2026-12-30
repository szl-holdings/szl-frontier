/** Read-only Quartet v1. A graph change requires an explicit review of this pin. */
export const GRAPH_SHA256 = "4faf100da42a01e2b28621fb8d01b83cfa6777884cd8bae01d79078b7eaf8d90";
export const FRESH_MS = 120_000;
declare const __QUARTET_REVISION__: string | null;

export function buildRevision(): string | null {
  return typeof __QUARTET_REVISION__ === "undefined" ? null : __QUARTET_REVISION__;
}

export interface QuartetGraph {
  graph_id: string;
  title: string;
  quartet: { id: string; name: string; responsibility: string }[];
  nodes: { id: string; label: string; kind: string; status: string }[];
  edges: [string, string][];
  promotion_gates: string[];
}

// v1 contains only strings, ASCII keys, lists and records. Match Python's
// sorted, compact UTF-8 encoding including the final newline.
function canonical(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") throw new Error("Unexpected Quartet value");
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(
    (key) => JSON.stringify(key) + ":" + canonical(record[key]),
  ).join(",") + "}";
}

export async function checkedGraph(value: unknown): Promise<QuartetGraph> {
  const bytes = new TextEncoder().encode(canonical(value) + "\n");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== GRAPH_SHA256) throw new Error("Unrecognized Quartet graph");
  return value as QuartetGraph;
}

function receipt(graph: QuartetGraph, revision: string) {
  return {
    schema_version: "szl.quartet.receipt.v1",
    graph_id: graph.graph_id,
    source_revision: revision,
    actor: "frontier/quartet",
    payload_sha256: GRAPH_SHA256,
    promotion: "HOLD",
    gates: graph.promotion_gates,
  };
}

export function snapshot(graph: QuartetGraph, revision: string | null, checkedAt: number) {
  return {
    schema: "szl.frontier.quartet/v1",
    graph,
    checkedAt,
    expiresAt: checkedAt + FRESH_MS,
    binding: revision ? "SOURCE_MATCH" : "UNBOUND_PREVIEW",
    receipt: revision ? receipt(graph, revision) : null,
    productionAuthorization: false,
    toolExecution: false,
    promotion: "HOLD",
  } as const;
}

export type Snapshot = ReturnType<typeof snapshot>;

// JSON object order is insignificant, including inside a receipt. Keep array
// order and primitive types exact. The graph is already checked and shared.
function sameJson(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    return Array.isArray(actual) && Array.isArray(expected) &&
      actual.length === expected.length && expected.every((item, i) => sameJson(actual[i], item));
  }
  const a = actual as Record<string, unknown>;
  const b = expected as Record<string, unknown>;
  const keys = Object.keys(b);
  return Object.keys(a).length === keys.length &&
    keys.every((key) => Object.hasOwn(a, key) && sameJson(a[key], b[key]));
}

export async function replay(value: unknown, revision: string | null, now: number): Promise<Snapshot> {
  if (revision !== null && (typeof revision !== "string" || !/^[0-9a-f]{40}$/.test(revision))) {
    throw new Error("Quartet drift");
  }
  const candidate = value as Snapshot;
  if (
    !Number.isSafeInteger(now) || now < 0 ||
    !Number.isSafeInteger(candidate?.checkedAt) || candidate.checkedAt < 0 ||
    !Number.isSafeInteger(candidate.checkedAt + FRESH_MS) || candidate.checkedAt > now + 5_000 ||
    candidate.checkedAt + FRESH_MS <= now
  ) throw new Error("Expired Quartet observation");
  const expected = snapshot(await checkedGraph(candidate.graph), revision, candidate.checkedAt);
  // Reconstruct every field. Reject extra capabilities and altered attribution.
  if (!sameJson(candidate, expected)) throw new Error("Quartet drift");
  return expected;
}
