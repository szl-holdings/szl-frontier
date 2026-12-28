/** Hash-chained receipts for orchestrator runs. A chain proves order and integrity, never authority. */
import {
  sealReceipt,
  sha256Hex,
  stableCanonical,
  type ReceiptEnvelope,
  type ReceiptKind,
} from "../receipt-envelope.ts";

export type ChainedPayload<T> = { prevDigestSha256: string | null; index: number; body: T };
export type ChainLink<T = unknown> = ReceiptEnvelope<ChainedPayload<T>>;

export type ChainVerdict =
  | { ok: true }
  | { ok: false; index: number; code: "DIGEST_MISMATCH" | "PREV_MISMATCH" | "INDEX_MISMATCH" };

export async function chainReceipt<T>(opts: {
  kind: ReceiptKind;
  body: T;
  prev: ChainLink | null;
  producedAt?: string;
}): Promise<ChainLink<T>> {
  return sealReceipt<ChainedPayload<T>>({
    kind: opts.kind,
    producedAt: opts.producedAt,
    payload: {
      prevDigestSha256: opts.prev ? opts.prev.digestSha256 : null,
      index: opts.prev ? opts.prev.payload.index + 1 : 0,
      body: opts.body,
    },
  });
}

export async function verifyChain(chain: ChainLink[]): Promise<ChainVerdict> {
  let prevDigest: string | null = null;
  for (let i = 0; i < chain.length; i++) {
    const link = chain[i];
    if (link.payload.index !== i) return { ok: false, index: i, code: "INDEX_MISMATCH" };
    if ((await sha256Hex(stableCanonical(link.payload))) !== link.digestSha256) {
      return { ok: false, index: i, code: "DIGEST_MISMATCH" };
    }
    if (link.payload.prevDigestSha256 !== prevDigest) {
      return { ok: false, index: i, code: "PREV_MISMATCH" };
    }
    prevDigest = link.digestSha256;
  }
  return { ok: true };
}
