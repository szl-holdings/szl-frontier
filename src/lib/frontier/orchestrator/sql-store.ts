/**
 * Postgres / PGlite run store.
 *
 * The schema is applied by the store itself, once per process, with idempotent
 * statements. It is not a file under migrations/: the deploy build has no
 * database URL, so a migration file there would never reach the production
 * database, and it would make every build with a URL open a connection.
 */
import type { CapabilityLease } from "../leases.ts";
import type { ChainLink } from "./receipt-chain.ts";
import type { Verdict } from "./parse.ts";
import {
  TERMINAL_STATES,
  staleCutoff,
  type RunPatch,
  type RunRecord,
  type RunState,
  type RunStore,
  type StepRecord,
} from "./store.ts";

/** The `.query()` half of `Sql` from `@/lib/db`; kept structural so tests need no bundler. */
export type SqlLike = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
};

type RunRow = {
  id: string;
  operator_id: string;
  operator_email: string;
  task: string;
  target: string;
  state: string;
  failure_code: string | null;
  verdict: string | null;
  review_reasons: unknown;
  lease: unknown;
  receipts: unknown;
  created_at: Date | string;
  updated_at: Date | string;
};
type StepRow = {
  run_id: string;
  idx: number;
  kind: string;
  instruction: string;
  state: string;
  output: string | null;
};

const iso = (value: Date | string): string => new Date(value).toISOString();
const json = <T>(value: unknown): T => (typeof value === "string" ? JSON.parse(value) : value) as T;

function toRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    operatorId: row.operator_id,
    operatorEmail: row.operator_email,
    task: row.task,
    target: row.target,
    state: row.state as RunState,
    failureCode: row.failure_code,
    verdict: row.verdict as Verdict | null,
    reviewReasons: json<string[]>(row.review_reasons),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    lease: json<CapabilityLease>(row.lease),
    receipts: json<ChainLink[]>(row.receipts),
  };
}

const PATCH_COLUMNS = {
  state: ["state", (v: unknown) => v],
  failureCode: ["failure_code", (v: unknown) => v],
  verdict: ["verdict", (v: unknown) => v],
  reviewReasons: ["review_reasons", (v: unknown) => JSON.stringify(v)],
  lease: ["lease", (v: unknown) => JSON.stringify(v)],
  receipts: ["receipts", (v: unknown) => JSON.stringify(v)],
  updatedAt: ["updated_at", (v: unknown) => v],
} as const;

export const ORCHESTRATOR_SCHEMA: readonly string[] = [
  `create table if not exists orchestrator_runs (
     id text primary key,
     operator_id text not null,
     operator_email text not null,
     task text not null,
     target text not null,
     state text not null,
     slot integer not null default 0,
     failure_code text,
     verdict text,
     review_reasons jsonb not null default '[]'::jsonb,
     lease jsonb not null,
     receipts jsonb not null default '[]'::jsonb,
     created_at timestamptz not null,
     updated_at timestamptz not null
   )`,
  `create index if not exists orchestrator_runs_operator_created_idx
     on orchestrator_runs (operator_id, created_at desc)`,
  // An operator's active runs each hold a distinct slot. The database enforces
  // the active-run limit: a finished run leaves the index and frees its slot.
  `create unique index if not exists orchestrator_runs_active_slot_idx
     on orchestrator_runs (operator_id, slot)
     where state in ('QUEUED', 'PLANNING', 'WORKING', 'REVIEWING')`,
  `create table if not exists orchestrator_steps (
     run_id text not null references orchestrator_runs (id) on delete cascade,
     idx integer not null,
     kind text not null,
     instruction text not null,
     state text not null,
     output text,
     primary key (run_id, idx)
   )`,
];

export function createSqlStore(rawSql: () => Promise<SqlLike>): RunStore {
  let ready: Promise<SqlLike> | null = null;
  const getSql = (): Promise<SqlLike> => {
    ready ??= (async () => {
      const sql = await rawSql();
      for (const statement of ORCHESTRATOR_SCHEMA) await sql.query(statement);
      return sql;
    })().catch((err) => {
      ready = null; // a failed setup is retried on the next call
      throw err;
    });
    return ready;
  };
  /** Insert into one slot. False when another active run of this operator holds it. */
  const insert = async (run: RunRecord, slot: number): Promise<boolean> => {
    const sql = await getSql();
    const rows = await sql.query(
      `insert into orchestrator_runs
         (id, operator_id, operator_email, task, target, state, failure_code, verdict,
          review_reasons, lease, receipts, created_at, updated_at, slot)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14)
       on conflict do nothing
       returning id`,
      [
        run.id,
        run.operatorId,
        run.operatorEmail,
        run.task,
        run.target,
        run.state,
        run.failureCode,
        run.verdict,
        JSON.stringify(run.reviewReasons),
        JSON.stringify(run.lease),
        JSON.stringify(run.receipts),
        run.createdAt,
        run.updatedAt,
        slot,
      ],
    );
    return rows.length > 0;
  };
  /** Shared by updateRun and updateRunIfActive. Returns whether a row was written. */
  const patchRun = async (id: string, patch: RunPatch, activeOnly: boolean): Promise<boolean> => {
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const key of Object.keys(PATCH_COLUMNS) as (keyof typeof PATCH_COLUMNS)[]) {
      if (!(key in patch)) continue;
      const [column, encode] = PATCH_COLUMNS[key];
      params.push(encode(patch[key]));
      const cast =
        column === "review_reasons" || column === "lease" || column === "receipts" ? "::jsonb" : "";
      sets.push(activeOnly && column === "updated_at"
        ? `updated_at = greatest(updated_at, $${params.length}::timestamptz)`
        : `${column} = $${params.length}${cast}`);
    }
    let guard = "";
    if (activeOnly) {
      params.push([...TERMINAL_STATES]);
      guard = ` and not (state = any($${params.length}::text[]))`;
      if (patch.updatedAt) {
        params.push(staleCutoff(patch.updatedAt));
        guard += ` and updated_at >= $${params.length}::timestamptz`;
      }
    }
    const sql = await getSql();
    // A delayed executor must never queue behind a newer writer and then
    // publish its old answer. Fail the statement on a busy parent row.
    const target = activeOnly
      ? `id in (select id from orchestrator_runs where id = $1${guard} for update nowait)`
      : "id = $1";
    const rows = sets.length
      ? await sql.query(
          `update orchestrator_runs set ${sets.join(", ")} where ${target} returning id`,
          params,
        )
      : await sql.query(`select id from orchestrator_runs where id = $1${guard}`, params);
    return rows.length > 0;
  };
  return {
    async createRun(run) {
      // Storage-level create with no limit: take the first free slot.
      for (let slot = 0; slot < 10_000; slot++) {
        if (await insert(run, slot)) return;
      }
      throw new Error("RUN_SLOTS_EXHAUSTED");
    },
    async createRunWithinLimit(run, limit) {
      for (let slot = 0; slot < limit; slot++) {
        if (await insert(run, slot)) return true;
      }
      return false;
    },
    async expireStale(operatorId, at, onlyId) {
      const sql = await getSql();
      // Recheck freshness on the write so a newer heartbeat wins.
      await sql.query(
        `update orchestrator_runs
         set state='FAILED', failure_code='INTERRUPTED', updated_at=$2::timestamptz
         where operator_id=$1 and state in ('QUEUED','PLANNING','WORKING','REVIEWING')
           and updated_at < $3::timestamptz and ($4::text is null or id=$4::text)`,
        [operatorId, at, staleCutoff(at), onlyId ?? null],
      );
    },
    async claimRun(id, updatedAt) {
      const sql = await getSql();
      const rows = await sql.query<{ state: string }>(
        `update orchestrator_runs
         set state=case when updated_at < $3::timestamptz then 'FAILED' else 'PLANNING' end,
             failure_code=case when updated_at < $3::timestamptz then 'INTERRUPTED' else null end,
             updated_at=greatest(updated_at, $2::timestamptz)
         where id in (select id from orchestrator_runs where id=$1 and state='QUEUED' for update nowait) returning state`,
        [id, updatedAt, staleCutoff(updatedAt)],
      );
      return rows[0]?.state === "PLANNING";
    },
    async getRun(id) {
      const sql = await getSql();
      const rows = await sql.query<RunRow>("select * from orchestrator_runs where id = $1", [id]);
      return rows[0] ? toRun(rows[0]) : null;
    },
    async listRuns(operatorId, limit) {
      const sql = await getSql();
      const rows = await sql.query<RunRow>(
        "select * from orchestrator_runs where operator_id = $1 order by created_at desc limit $2",
        [operatorId, limit],
      );
      return rows.map(toRun);
    },
    async countActive(operatorId) {
      const sql = await getSql();
      const rows = await sql.query<{ n: number | string | bigint }>(
        "select count(*) as n from orchestrator_runs where operator_id = $1 and not (state = any($2::text[]))",
        [operatorId, [...TERMINAL_STATES]],
      );
      return Number(rows[0]?.n ?? 0);
    },
    async updateRun(id, patch) {
      if (!(await patchRun(id, patch, false))) throw new Error("RUN_NOT_FOUND");
    },
    async updateRunIfActive(id, patch) {
      return patchRun(id, patch, true);
    },
    async putSteps(runId, steps) {
      if (!steps.length || steps.some(s => s.runId !== runId)) throw new Error("INVALID_PLAN");
      const sql = await getSql();
      // One statement binds the whole plan to an active, locked run. A duplicate
      // index fails atomically and an existing plan is never deleted.
      const rows = await sql.query(
        `with active as (
           select id from orchestrator_runs where id = $1 and not (state = any($2::text[])) for update nowait
         )
         insert into orchestrator_steps (run_id, idx, kind, instruction, state, output)
         select active.id, s.idx, s.kind, s.instruction, s.state, s.output
         from active cross join jsonb_to_recordset($3::jsonb)
           as s(idx int, kind text, instruction text, state text, output text)
         where not exists (select 1 from orchestrator_steps where run_id = $1)
         returning idx`,
        [runId, [...TERMINAL_STATES], JSON.stringify(steps.map(s => ({ ...s, idx: s.index })))],
      );
      if (rows.length !== steps.length) throw new Error("RUN_STOPPED_OR_PLAN_EXISTS");
    },
    async updateStep(runId, index, patch) {
      const sets: string[] = [];
      const params: unknown[] = [runId, index, [...TERMINAL_STATES]];
      if ("state" in patch) {
        params.push(patch.state);
        sets.push(`state = $${params.length}`);
      }
      if ("output" in patch) {
        params.push(patch.output);
        sets.push(`output = $${params.length}`);
      }
      if (sets.length === 0) return;
      const sql = await getSql();
      const rows = await sql.query(
        `with active as (select id from orchestrator_runs where id = $1 and not (state = any($3::text[])) for update nowait)
         update orchestrator_steps set ${sets.join(", ")} where run_id in (select id from active) and idx = $2 returning idx`,
        params,
      );
      if (rows.length === 0) throw new Error("STEP_NOT_FOUND");
    },
    async commitStep(runId, step, receipts, updatedAt) {
      const sql = await getSql();
      // Lock the parent before writing. A cancelled run cannot acquire a late
      // output. Failure of either write rolls back the statement as a whole.
      const rows = await sql.query(
        `with owner as (
           select id from orchestrator_runs where id=$1 and state='WORKING'
             and updated_at >= $7::timestamptz for update nowait
         ), saved as (
           update orchestrator_steps set state=$3, output=$4
           where run_id in (select id from owner) and idx=$2 and state='PENDING'
           returning run_id
         )
         update orchestrator_runs set receipts=$5::jsonb, updated_at=greatest(updated_at, $6::timestamptz)
         where id in (select run_id from saved) returning id`,
        [runId, step.index, step.state, step.output, JSON.stringify(receipts), updatedAt, staleCutoff(updatedAt)],
      );
      return rows.length === 1;
    },
    async getSteps(runId) {
      const sql = await getSql();
      const rows = await sql.query<StepRow>(
        "select * from orchestrator_steps where run_id = $1 order by idx asc",
        [runId],
      );
      return rows.map(
        (row): StepRecord => ({
          runId: row.run_id,
          index: row.idx,
          kind: row.kind as StepRecord["kind"],
          instruction: row.instruction,
          state: row.state as StepRecord["state"],
          output: row.output,
        }),
      );
    },
  };
}
