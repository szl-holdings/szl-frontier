import type { RunRecord } from "./store.ts";

/** A failed or cancelled run may retain a prefix of the transcript. It cannot
 * have a committed review, or a close receipt for a different outcome. */
export function contradictsUnreviewedState(run: RunRecord): boolean {
  if (run.verdict !== null || !Array.isArray(run.reviewReasons) || run.reviewReasons.length) return true;
  return run.receipts.some((link, index) => {
    if (link.kind !== "orchestrator-close") return false;
    const body = link.payload.body as Record<string, unknown> | null;
    return index !== run.receipts.length - 1 || run.state !== "FAILED" ||
      !body || body.runId !== run.id || body.state !== run.state || body.verdict !== null ||
      body.failureCode !== run.failureCode || body.callsUsed !== run.lease.callsUsed;
  });
}
