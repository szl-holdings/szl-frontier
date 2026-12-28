/** Run storage contract plus an in-memory implementation for tests and previews. */
import type { CapabilityLease } from "../leases.ts";
import type { ChainLink } from "./receipt-chain.ts";
import type { PlanStep, Verdict } from "./parse.ts";

export type RunState =
  | "QUEUED"
  | "PLANNING"
  | "WORKING"
  | "REVIEWING"
  | "COMPLETE"
  | "DISPUTED"
  | "FAILED"
  | "CANCELLED";

export const TERMINAL_STATES: readonly RunState[] = ["COMPLETE", "DISPUTED", "FAILED", "CANCELLED"];
export const isTerminal = (state: RunState): boolean => TERMINAL_STATES.includes(state);

export type StepState = "PENDING" | "DONE" | "FAILED" | "DEFERRED_NO_WORKER";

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
  getRun(id: string): Promise<RunRecord | null>;
  listRuns(operatorId: string, limit: number): Promise<RunRecord[]>;
  countActive(operatorId: string): Promise<number>;
  updateRun(id: string, patch: RunPatch): Promise<void>;
  putSteps(runId: string, steps: StepRecord[]): Promise<void>;
  updateStep(runId: string, index: number, patch: StepPatch): Promise<void>;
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
    async putSteps(runId, list) {
      steps.set(runId, copy(list).sort((a, b) => a.index - b.index));
    },
    async updateStep(runId, index, patch) {
      const list = steps.get(runId);
      const at = list?.findIndex((s) => s.index === index) ?? -1;
      if (!list || at < 0) throw new Error("STEP_NOT_FOUND");
      list[at] = { ...list[at], ...patch };
    },
    async getSteps(runId) {
      return copy(steps.get(runId) ?? []);
    },
  };
}
