/** Run storage contract plus an in-memory implementation for tests and previews. */
import type { CapabilityLease } from "../leases.ts";
import type { ChainLink } from "./receipt-chain.ts";
import type { PlanStep, Verdict } from "./parse.ts";

export type RunState =
  | "QUEUED"
  | "PLANNING"
  | "WORKING"
  | "REVIEWING"
  | "PROPOSED"
  | "COMPLETE"
  | "DISPUTED"
  | "FAILED"
  | "CANCELLED";

export const TERMINAL_STATES: readonly RunState[] = ["PROPOSED", "COMPLETE", "DISPUTED", "FAILED", "CANCELLED"];
export const isTerminal = (state: RunState): boolean => TERMINAL_STATES.includes(state);

export const STALE_AFTER_MS = 900_000;
export const staleCutoff = (at: string) => new Date(Date.parse(at) - STALE_AFTER_MS).toISOString();
const later = (a: string, b: string) => Date.parse(a) >= Date.parse(b) ? a : b;

export type StepState = "PENDING" | "PROPOSED" | "DONE" | "FAILED" | "DEFERRED_NO_WORKER";

export type RunRecord = {
  id: string;
  operatorId: string;
  operatorEmail: string;
  task: string;
  target: string;
  state: RunState;
  failureCode: string | null;
  verdict: Verdict | null;
  reviewReasons: string[];
  createdAt: string;
  updatedAt: string;
  lease: CapabilityLease;
  receipts: ChainLink[];
};

export type StepRecord = {
  runId: string;
  index: number;
  kind: PlanStep["kind"];
  instruction: string;
  state: StepState;
  output: string | null;
};

export type RunPatch = Partial<
  Pick<
    RunRecord,
    "state" | "failureCode" | "verdict" | "reviewReasons" | "lease" | "receipts" | "updatedAt"
  >
>;
export type StepPatch = Partial<Pick<StepRecord, "state" | "output">>;

export interface RunStore {
  createRun(run: RunRecord): Promise<void>;
  /** Create the run only if the operator has fewer than `limit` active runs. Atomic. */
  createRunWithinLimit(run: RunRecord, limit: number): Promise<boolean>;
  expireStale(operatorId: string, at: string, onlyId?: string): Promise<void>;
  claimRun(id: string, updatedAt: string): Promise<boolean>;
  getRun(id: string): Promise<RunRecord | null>;
  listRuns(operatorId: string, limit: number): Promise<RunRecord[]>;
  countActive(operatorId: string): Promise<number>;
  updateRun(id: string, patch: RunPatch): Promise<void>;
  /** Apply the patch only while the run is not finished. False when it is finished or missing. */
  updateRunIfActive(id: string, patch: RunPatch): Promise<boolean>;
  putSteps(runId: string, steps: StepRecord[]): Promise<void>;
  updateStep(runId: string, index: number, patch: StepPatch): Promise<void>;
  commitStep(runId: string, step: StepRecord, receipts: ChainLink[], updatedAt: string): Promise<boolean>;
  getSteps(runId: string): Promise<StepRecord[]>;
}

const copy = <T>(value: T): T => structuredClone(value);

export function createMemoryStore(): RunStore {
  const runs = new Map<string, RunRecord>();
  const steps = new Map<string, StepRecord[]>();
  return {
    async createRun(run) {
      if (runs.has(run.id)) throw new Error("RUN_EXISTS");
      runs.set(run.id, copy(run));
    },
    async createRunWithinLimit(run, limit) {
      // No await between the count and the insert, so concurrent callers cannot interleave.
      const active = [...runs.values()].filter(
        (r) => r.operatorId === run.operatorId && !isTerminal(r.state),
      ).length;
      if (active >= limit || runs.has(run.id)) return false;
      runs.set(run.id, copy(run));
      return true;
    },
    async expireStale(operatorId, at, onlyId) {
      const cutoff = Date.parse(staleCutoff(at));
      for (const [id, run] of runs) {
        if (run.operatorId !== operatorId || (onlyId !== undefined && id !== onlyId)) continue;
        if (isTerminal(run.state) || Date.parse(run.updatedAt) >= cutoff) continue;
        runs.set(id, { ...run, state: "FAILED", failureCode: "INTERRUPTED", updatedAt: at });
      }
    },
    async claimRun(id, updatedAt) {
      const run = runs.get(id);
      if (run?.state !== "QUEUED") return false;
      if (Date.parse(run.updatedAt) < Date.parse(staleCutoff(updatedAt))) {
        runs.set(id, { ...run, state: "FAILED", failureCode: "INTERRUPTED", updatedAt });
        return false;
      }
      runs.set(id, { ...run, state: "PLANNING", updatedAt: later(run.updatedAt, updatedAt) });
      return true;
    },
    async getRun(id) {
      const run = runs.get(id);
      return run ? copy(run) : null;
    },
    async listRuns(operatorId, limit) {
      return [...runs.values()]
        .filter((r) => r.operatorId === operatorId)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, limit)
        .map(copy);
    },
    async countActive(operatorId) {
      return [...runs.values()].filter((r) => r.operatorId === operatorId && !isTerminal(r.state))
        .length;
    },
    async updateRun(id, patch) {
      const run = runs.get(id);
      if (!run) throw new Error("RUN_NOT_FOUND");
      runs.set(id, { ...run, ...copy(patch) });
    },
    async updateRunIfActive(id, patch) {
      const run = runs.get(id);
      if (!run || isTerminal(run.state)) return false;
      if (patch.updatedAt && Date.parse(run.updatedAt) < Date.parse(staleCutoff(patch.updatedAt))) return false;
      runs.set(id, { ...run, ...copy(patch), updatedAt: later(run.updatedAt, patch.updatedAt ?? run.updatedAt) });
      return true;
    },
    async putSteps(runId, list) {
      const run = runs.get(runId);
      if (!run || isTerminal(run.state)) throw new Error("RUN_STOPPED");
      if (steps.has(runId) || !list.length || list.some(s => s.runId !== runId) ||
          new Set(list.map(s => s.index)).size !== list.length) throw new Error("INVALID_PLAN");
      steps.set(runId, copy(list).sort((a, b) => a.index - b.index));
    },
    async updateStep(runId, index, patch) {
      const run = runs.get(runId);
      if (!run || isTerminal(run.state)) throw new Error("RUN_STOPPED");
      const list = steps.get(runId);
      const at = list?.findIndex((s) => s.index === index) ?? -1;
      if (!list || at < 0) throw new Error("STEP_NOT_FOUND");
      list[at] = { ...list[at], ...patch };
    },
    async commitStep(runId, step, receipts, updatedAt) {
      const run = runs.get(runId);
      if (!run || run.state !== "WORKING" || Date.parse(run.updatedAt) < Date.parse(staleCutoff(updatedAt))) return false;
      const target = steps.get(runId)?.find(s => s.index === step.index);
      if (!target || target.state !== "PENDING") return false;
      const saved = copy(receipts);
      target.output = step.output;
      target.state = step.state;
      runs.set(runId, { ...run, receipts: saved, updatedAt: later(run.updatedAt, updatedAt) });
      return true;
    },
    async getSteps(runId) {
      return copy(steps.get(runId) ?? []);
    },
  };
}
