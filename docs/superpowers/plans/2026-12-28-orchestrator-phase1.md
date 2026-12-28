# Frontier Orchestrator Phase 1 (Models in the App) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in, allow-listed operator can submit a task in Frontier's Agent mesh page and watch a run in which Kimi plans and answers analysis steps and Nemotron independently reviews, with a verifiable receipt chain.

**Architecture:** A framework-free run engine under `src/lib/frontier/orchestrator/` drives a small state machine over a `RunStore` interface (in-memory for tests, SQL for the app). Model calls go through a new Ollama client that copies the Grok client's limits and hash-only receipts. Two API routes expose runs to operators; a Runs panel on `/mesh` polls them.

**Tech Stack:** TypeScript, TanStack Start server routes, React, `node --experimental-strip-types --test`, Postgres/PGlite via the existing `getSql()`.

**Spec:** `docs/superpowers/specs/2026-12-28-orchestrator-design.md` (copy of `/tmp/claude-0/s/722469174313/scratchpad/orchestrator-design.md`; Task 1 commits it).

**Out of scope here:** the job queue, the Codex worker and the private copy on `forever-home` (phases 2 and 3, separate plans). A `code` step in a plan is stored with state `DEFERRED_NO_WORKER` and is not executed.

## Global Constraints

- Branch: `orchestrator/phase1-models`. Draft PR only. No merge, no push to `main`.
- PR title and commits use Conventional Commits.
- Every new endpoint responds with header `x-szl-production-authorization: false` and body field `productionAuthorization: false`.
- Receipts hold hashes only: never a prompt, a completion or a key.
- Planner model id `kimi-k3.1-pro`; reviewer model id `nemotron-3.5-super`. Planner and reviewer must differ in one run.
- Run states: `QUEUED`, `PLANNING`, `WORKING`, `REVIEWING`, `COMPLETE`, `DISPUTED`, `FAILED`, `CANCELLED`.
- Limits: at most 8 steps per plan; at most 2 active runs per operator; at most 200 model calls per run; task text at most 4000 characters.
- Target allow-list: exactly `["szl-holdings/szl-frontier"]`.
- Operators come from env `SZL_ORCHESTRATOR_OPERATORS` (comma-separated emails). Empty or unset means nobody may start a run.
- Ollama env: `OLLAMA_API_KEY` (required), `OLLAMA_BASE_URL` (default `https://ollama.com`).
- No path under `szl-forge/clinical-gateway/` is read or targeted.
- The existing Grok path, the simulated mesh agents and `nemotron-specialist` registry entry are not changed.
- New test files must be appended to the explicit file list in `package.json` script `test:ts`, or they do not run.

## Review Focus

1. Kimi returns the plan wrapped in a Markdown code fence or with prose around it: the run fails closed with `PLAN_UNPARSEABLE`, it does not guess. (Task 5)
2. The server restarts mid-run: a run left in a non-terminal state for more than 15 minutes reads as `FAILED` with reason `INTERRUPTED`, not as running forever. (Task 7)
3. Operator email differs by case or surrounding spaces from the allow-list entry: it still matches; a signed-in user with a null email never matches. (Task 4)
4. Nemotron answers with a verdict outside `AGREE`/`DISAGREE`/`ABSTAIN`: the run ends `FAILED` with `REVIEW_UNPARSEABLE`, never `COMPLETE`. (Task 5, Task 7)
5. An operator submits a third run while two are active, or submits from another site: refused with 429 `RUN_LIMIT` and 403 respectively, and no run row is created. (Task 8)

---

### Task 1: Chained receipts

**Files:**
- Create: `docs/superpowers/specs/2026-12-28-orchestrator-design.md` (the spec, verbatim)
- Modify: `src/lib/frontier/receipt-envelope.ts` (extend `ReceiptKind` only)
- Create: `src/lib/frontier/orchestrator/receipt-chain.ts`
- Test: `src/lib/frontier/orchestrator/receipt-chain.test.ts`

**Interfaces:**
- Consumes: `sealReceipt`, `sha256Hex`, `stableCanonical`, `ReceiptEnvelope` from `../receipt-envelope.ts`.
- Produces:
  - `ReceiptKind` gains `"orchestrator-plan" | "orchestrator-analysis" | "orchestrator-review" | "orchestrator-close"`.
  - `type ChainedPayload<T> = { prevDigestSha256: string | null; index: number; body: T }`
  - `chainReceipt<T>(opts: { kind: ReceiptKind; body: T; prev: ReceiptEnvelope<ChainedPayload<unknown>> | null; producedAt?: string }): Promise<ReceiptEnvelope<ChainedPayload<T>>>`
  - `verifyChain(chain: ReceiptEnvelope<ChainedPayload<unknown>>[]): Promise<{ ok: true } | { ok: false; index: number; code: "DIGEST_MISMATCH" | "PREV_MISMATCH" | "INDEX_MISMATCH" }>`

- [ ] **Step 1: Write the failing tests**

```ts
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
test("reordered chain is caught", async () => { /* [b, a] -> { ok:false, index:0, code:"INDEX_MISMATCH" } */ });
test("empty chain verifies", async () => { assert.deepEqual(await verifyChain([]), { ok: true }); });
```

- [ ] **Step 2:** Run `node --experimental-strip-types --import ./scripts/ts-test-alias.mjs --test src/lib/frontier/orchestrator/receipt-chain.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement. `verifyChain` recomputes each digest as `sha256Hex(stableCanonical(payload))`.
- [ ] **Step 4:** Re-run. Expected: 5 pass. Also run `npm run test:ts` to confirm `receipt-envelope.test.ts` still passes.
- [ ] **Step 5:** Append the test file to `test:ts` in `package.json`. Commit: `feat(orchestrator): add chained receipts and commit the design spec`.

### Task 2: Ollama client

**Files:**
- Create: `src/lib/ai/ollama-client.ts`
- Test: `src/lib/ai/ollama-client.test.ts`

**Interfaces:**
- Consumes: `sealReceipt`, `sha256Hex`, `stableCanonical` from `../frontier/receipt-envelope.ts`. Read `src/lib/ai/grok-client.ts` first and mirror its retry, backoff and deadline logic; reuse its exported `parseRetryAfterMs` and `backoffMs`.
- Produces:
  - `OLLAMA_POLICY` frozen: `{ maxAttempts: 3, attemptTimeoutMs: 120_000, totalDeadlineMs: 180_000, backoffBaseMs: 500, backoffMaxMs: 4_000, retryAfterCapMs: 20_000 }`
  - `type OllamaMsg = { role: "system" | "user" | "assistant"; content: string }`
  - `type OllamaRequest = { model: string; messages: OllamaMsg[]; maxTokens: number; temperature: number }`
  - `type OllamaErrorCode = "NO_API_KEY" | "TIMEOUT" | "DEADLINE" | "HTTP_STATUS" | "RETRIES_EXHAUSTED" | "BAD_RESPONSE" | "INCOMPLETE" | "EMPTY"`
  - `type OllamaCompletionReceipt = { schema: "szl.frontier.ollama-completion/v1"; model: string; providerModel: string | null; requestSha256: string; responseSha256: string; finishReason: "stop"; latencyMs: number; attempts: number; signature: "UNSIGNED_HONEST"; productionAuthorization: false }`
  - `type OllamaResult = { ok: true; text: string; receipt: ReceiptEnvelope<OllamaCompletionReceipt> } | { ok: false; code: OllamaErrorCode; error: string; attempts: number }`
  - `type OllamaDeps = { env?: Record<string, string | undefined>; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number; random?: () => number }`
  - `completeOllama(req: OllamaRequest, deps?: OllamaDeps): Promise<OllamaResult>`
- Wire format: `POST {OLLAMA_BASE_URL}/api/chat`, headers `Content-Type: application/json`, `Authorization: Bearer <key>`, body `{ model, messages, stream: false, options: { temperature, num_predict: maxTokens } }`. Success body: `{ model, message: { content }, done: true, done_reason: "stop" }`.

- [ ] **Step 1: Write the failing tests** (all with an injected `fetch`):
  - `no key -> { ok:false, code:"NO_API_KEY", attempts:0 }` and `fetch` is never called.
  - `happy path` returns `text`, receipt kind `"completion"`, and `JSON.stringify(receipt)` contains neither the prompt text, the completion text nor the key.
  - `done_reason "length" -> code "INCOMPLETE"`, no retry (fetch called once).
  - `empty content -> code "EMPTY"`.
  - `429 then 200 -> ok, attempts 2`; `500 three times -> code "RETRIES_EXHAUSTED", attempts 3`.
  - `401 -> code "HTTP_STATUS", attempts 1` (not retried).
  - `base URL override`: with `OLLAMA_BASE_URL=http://127.0.0.1:11434`, fetch is called with `http://127.0.0.1:11434/api/chat`; a trailing slash on the base is tolerated.
- [ ] **Step 2:** Run the test file. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement `completeOllama`.
- [ ] **Step 4:** Re-run. Expected: all pass.
- [ ] **Step 5:** Append to `test:ts`. Commit: `feat(ai): add hardened Ollama client with hash-only receipts`.

### Task 3: Registry entries and routing tasks

**Files:**
- Modify: `src/lib/covenant/types.ts` (`ModelDef.kind` adds `"reviewer"`; `ModelRoute.task` adds `"plan" | "review"`)
- Modify: `src/lib/models/registry.ts`
- Test: `src/lib/models/registry.test.ts` (extend)

**Interfaces:**
- Produces: `MODELS` gains `{ id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", kind: "reasoner", revision: "kimi-k3.1-pro", status: "active", mandate: "Orchestrator planner and analysis. Operator-initiated only." }` and `{ id: "nemotron-3.5-super", name: "Nemotron 3.5 Super", kind: "reviewer", revision: "nemotron-3.5-super", status: "active", mandate: "Independent advisory reviewer. Not an authority." }`. `routeModel` input `task` accepts `"plan"` and `"review"`. Export `PLANNER_MODEL_ID = "kimi-k3.1-pro"` and `REVIEWER_MODEL_ID = "nemotron-3.5-super"`.

- [ ] **Step 1: Failing tests:** `plan` with `kimi-k3.1-pro` allowed; `plan` with `nemotron-3.5-super` refused, reason `"plan requires an active reasoner"`; `review` with `nemotron-3.5-super` allowed; `review` with `kimi-k3.1-pro` refused, reason `"review requires an active reviewer"`; `nemotron-specialist` unchanged (`status: "shadow"`); existing tests untouched and passing.
- [ ] **Step 2:** Run. Expected: new tests FAIL.
- [ ] **Step 3:** Implement. Run `npm run typecheck` to find any exhaustive switch on `kind` or `task` and extend it.
- [ ] **Step 4:** Tests and typecheck pass.
- [ ] **Step 5:** Commit: `feat(models): register Kimi planner and Nemotron reviewer`.

### Task 4: Operator allow-list and lease consumption

**Files:**
- Create: `src/lib/auth/operators.ts`
- Test: `src/lib/auth/operators.test.ts`
- Modify: `src/lib/frontier/leases.ts`
- Test: `src/lib/frontier/leases.test.ts` (extend)

**Interfaces:**
- Produces:
  - `parseOperatorAllowlist(env: Record<string, string | undefined>): string[]` reads `SZL_ORCHESTRATOR_OPERATORS`, splits on commas, trims, lowercases, drops empties and entries without `@`.
  - `isOperator(email: string | null, allowlist: string[]): boolean`
  - `consumeCall(lease: CapabilityLease, target: string, nowIso: string): CapabilityLease` calls `assertUsable`, returns a new lease with `callsUsed + 1` and recomputed `state`; never mutates its argument.

- [ ] **Step 1: Failing tests:**
  - `parseOperatorAllowlist({})` is `[]`; `" A@X.com , ,b@y.com,notanemail "` gives `["a@x.com", "b@y.com"]`.
  - `isOperator(" A@x.COM ", ["a@x.com"])` true; `isOperator(null, ["a@x.com"])` false; `isOperator("a@x.com", [])` false.
  - `consumeCall` on a fresh lease with `maxCalls: 2` returns `callsUsed: 1, state: "ISSUED"`; second call returns `callsUsed: 2, state: "EXHAUSTED"`; third throws `LeaseError` code `LEASE_EXHAUSTED`; wrong target throws `LEASE_TARGET_DENIED`; input object unchanged.
- [ ] **Step 2:** Run. FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Pass.
- [ ] **Step 5:** Append `operators.test.ts` to `test:ts`. Commit: `feat(orchestrator): add operator allow-list and lease call counting`.

### Task 5: Plan and verdict parsing

**Files:**
- Create: `src/lib/frontier/orchestrator/parse.ts`
- Test: `src/lib/frontier/orchestrator/parse.test.ts`

**Interfaces:**
- Produces:
  - `MAX_PLAN_STEPS = 8`
  - `type PlanStep = { kind: "analysis" | "code"; instruction: string }`
  - `parsePlan(text: string): { ok: true; steps: PlanStep[] } | { ok: false; code: "PLAN_UNPARSEABLE" | "PLAN_EMPTY" | "PLAN_TOO_LONG" | "PLAN_BAD_STEP" }`
  - `type Verdict = "AGREE" | "DISAGREE" | "ABSTAIN"`
  - `parseVerdict(text: string): { ok: true; verdict: Verdict; reasons: string[] } | { ok: false; code: "REVIEW_UNPARSEABLE" }`
  - `PLAN_SYSTEM_PROMPT`, `ANALYSIS_SYSTEM_PROMPT`, `REVIEW_SYSTEM_PROMPT` string constants. The plan prompt demands exactly `{"steps":[{"kind":"analysis"|"code","instruction":"..."}]}` and nothing else; the review prompt demands exactly `{"verdict":"AGREE"|"DISAGREE"|"ABSTAIN","reasons":["..."]}`.
- Rule: the whole trimmed text must be one JSON object. No fence stripping, no extraction from prose.

- [ ] **Step 1: Failing tests:**
  - Valid two-step plan parses.
  - Fenced plan (```` ```json … ``` ````) gives `PLAN_UNPARSEABLE`; plan with leading prose gives `PLAN_UNPARSEABLE`.
  - `{"steps":[]}` gives `PLAN_EMPTY`; nine steps gives `PLAN_TOO_LONG`; `kind: "deploy"` or empty/whitespace `instruction` or instruction over 2000 chars gives `PLAN_BAD_STEP`.
  - Duplicate key `{"steps":[…],"steps":[]}` gives `PLAN_UNPARSEABLE`.
  - Verdict `{"verdict":"AGREE","reasons":["ok"]}` parses; `"agree"`, `"APPROVE"`, missing `reasons`, non-string reasons each give `REVIEW_UNPARSEABLE`.
- [ ] **Step 2:** Run. FAIL.
- [ ] **Step 3:** Implement. Duplicate-key rejection needs a small hand check: after `JSON.parse`, compare `stableCanonical(parsed)` key count against a scan, or use a reviver-free tokenizer for top-level keys; pick the simpler and keep it to top-level keys.
- [ ] **Step 4:** Pass.
- [ ] **Step 5:** Append to `test:ts`. Commit: `feat(orchestrator): add strict plan and verdict parsing`.

### Task 6: Run store

**Files:**
- Create: `src/lib/frontier/orchestrator/store.ts` (types + in-memory store)
- Create: `src/lib/frontier/orchestrator/sql-store.ts`
- Create: `migrations/0001_orchestrator.sql`
- Test: `src/lib/frontier/orchestrator/store.test.ts`

**Interfaces:**
- Consumes: `CapabilityLease` (Task 4), `ReceiptEnvelope`, `ChainedPayload` (Task 1), `PlanStep`, `Verdict` (Task 5), `getSql` from `@/lib/db`.
- Produces:
  - `type RunState = "QUEUED" | "PLANNING" | "WORKING" | "REVIEWING" | "COMPLETE" | "DISPUTED" | "FAILED" | "CANCELLED"`; `TERMINAL_STATES: readonly RunState[]`.
  - `type StepState = "PENDING" | "DONE" | "FAILED" | "DEFERRED_NO_WORKER"`
  - `type RunRecord = { id: string; operatorId: string; operatorEmail: string; task: string; target: string; state: RunState; failureCode: string | null; verdict: Verdict | null; reviewReasons: string[]; createdAt: string; updatedAt: string; lease: CapabilityLease; receipts: ReceiptEnvelope<ChainedPayload<unknown>>[] }`
  - `type StepRecord = { runId: string; index: number; kind: PlanStep["kind"]; instruction: string; state: StepState; output: string | null }`
  - `interface RunStore { createRun(r: RunRecord): Promise<void>; getRun(id: string): Promise<RunRecord | null>; listRuns(operatorId: string, limit: number): Promise<RunRecord[]>; countActive(operatorId: string): Promise<number>; updateRun(id: string, patch: Partial<Pick<RunRecord, "state" | "failureCode" | "verdict" | "reviewReasons" | "lease" | "receipts" | "updatedAt">>): Promise<void>; putSteps(runId: string, steps: StepRecord[]): Promise<void>; updateStep(runId: string, index: number, patch: Partial<Pick<StepRecord, "state" | "output">>): Promise<void>; getSteps(runId: string): Promise<StepRecord[]> }`
  - `createMemoryStore(): RunStore`; `createSqlStore(): RunStore`.
- Migration: tables `orchestrator_runs` (id text pk, operator_id, operator_email, task, target, state, failure_code, verdict, review_reasons jsonb, lease jsonb, receipts jsonb, created_at timestamptz, updated_at timestamptz; index on `(operator_id, created_at desc)`) and `orchestrator_steps` (run_id references runs on delete cascade, idx int, kind, instruction, state, output; pk `(run_id, idx)`). `IF NOT EXISTS` on both. Check how `src/lib/db.ts` applies top-level `migrations/*.sql` for PGlite and make sure this file is picked up by both paths.

- [ ] **Step 1: Failing tests** against `createMemoryStore()`: create then get round-trips; `getRun` of unknown id is `null`; `countActive` counts only non-terminal runs for that operator; `listRuns` is newest first, capped by `limit`, and never returns another operator's runs; `updateRun` on unknown id rejects; stored records are copies (mutating the returned object does not change the store).
- [ ] **Step 2:** Run. FAIL.
- [ ] **Step 3:** Implement the memory store, then the SQL store with the same behavior, then the migration.
- [ ] **Step 4:** Tests pass. Run `npm run build:dev` and confirm the migration applies under PGlite without error.
- [ ] **Step 5:** Append to `test:ts`. Commit: `feat(orchestrator): add run store and first app migration`.

### Task 7: Run engine

**Files:**
- Create: `src/lib/frontier/orchestrator/engine.ts`
- Test: `src/lib/frontier/orchestrator/engine.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1 to 6; `completeOllama`, `OllamaResult` (Task 2); `PLANNER_MODEL_ID`, `REVIEWER_MODEL_ID`, `routeModel` (Task 3).
- Produces:
  - `MAX_CALLS_PER_RUN = 200`, `MAX_ACTIVE_RUNS = 2`, `MAX_TASK_CHARS = 4000`, `STALE_AFTER_MS = 900_000`, `ALLOWED_TARGETS = ["szl-holdings/szl-frontier"] as const`.
  - `type EngineDeps = { store: RunStore; complete: (req: OllamaRequest) => Promise<OllamaResult>; now: () => number; newId: () => string; plannerModel?: string; reviewerModel?: string }`
  - `startRun(input: { operatorId: string; operatorEmail: string; task: string; target: string }, deps: EngineDeps): Promise<{ ok: true; run: RunRecord } | { ok: false; code: "TASK_EMPTY" | "TASK_TOO_LONG" | "TARGET_DENIED" | "RUN_LIMIT" | "SAME_MODEL" }>` creates the run in `QUEUED` with a lease (`maxCalls: 200`, `ttlSeconds: 3600`, `allowedTargets: [target]`, capability `"orchestrator.run"`) and returns without calling a model.
  - `executeRun(runId: string, deps: EngineDeps): Promise<RunRecord>` drives `QUEUED → PLANNING → WORKING → REVIEWING → terminal`. Before each model call it re-reads the run, stops if `CANCELLED`, and calls `consumeCall`. Reviewer input is the task, the plan steps and each step's output; it never includes planner self-assessment.
  - `cancelRun(runId: string, operatorId: string, deps: EngineDeps): Promise<{ ok: boolean; code?: "NOT_FOUND" | "ALREADY_TERMINAL" }>`
  - `withStaleCheck(run: RunRecord, nowMs: number): RunRecord` returns the run as `FAILED` with `failureCode: "INTERRUPTED"` when non-terminal and `updatedAt` is older than `STALE_AFTER_MS`.
- Terminal mapping: verdict `AGREE` → `COMPLETE`; `DISAGREE` → `DISPUTED`; `ABSTAIN` → `DISPUTED`. Any model error → `FAILED` with `failureCode` `MODEL_<OllamaErrorCode>`. Lease error → `FAILED` with the `LeaseError` code.
- Receipts: one `orchestrator-plan` (body: model id, completion receipt digest, step count), one `orchestrator-analysis` per analysis step (step index, completion receipt digest, output sha256), one `orchestrator-review` (model id, verdict, completion receipt digest), one `orchestrator-close` (final state, failure code). All via `chainReceipt`.

- [ ] **Step 1: Failing tests** with the memory store and a scripted `complete`:
  - Happy path: plan of two analysis steps, verdict `AGREE` → `COMPLETE`; `complete` called 4 times; `verifyChain(run.receipts)` is `{ ok: true }` with 5 receipts; `lease.callsUsed === 4`.
  - Serialized `run.receipts` contains neither the task text nor any model output text.
  - `DISAGREE` → `DISPUTED`; `ABSTAIN` → `DISPUTED`.
  - Fenced plan → `FAILED`, `failureCode: "PLAN_UNPARSEABLE"`, reviewer never called.
  - Verdict `"APPROVE"` → `FAILED`, `failureCode: "REVIEW_UNPARSEABLE"`, state is never `COMPLETE`.
  - Plan with one `code` step: that step ends `DEFERRED_NO_WORKER`, no model call is made for it, the review still runs and its input says the step was not executed.
  - Planner returns `{ ok:false, code:"HTTP_STATUS" }` → `FAILED`, `failureCode: "MODEL_HTTP_STATUS"`.
  - `startRun` refusals: empty/whitespace task `TASK_EMPTY`; 4001 chars `TASK_TOO_LONG`; target `szl-holdings/a11oy` `TARGET_DENIED`; third active run `RUN_LIMIT`; `plannerModel === reviewerModel` `SAME_MODEL`. In each case `store.listRuns` is unchanged.
  - Cancel between plan and first step: no further model calls; final state `CANCELLED`; chain still verifies.
  - Lease with `maxCalls: 2` on a 3-step plan → `FAILED`, `failureCode: "LEASE_EXHAUSTED"`.
  - `withStaleCheck`: `WORKING` run 16 minutes old → `FAILED`/`INTERRUPTED`; 14 minutes old unchanged; terminal run unchanged.
- [ ] **Step 2:** Run. FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Pass.
- [ ] **Step 5:** Append to `test:ts`. Commit: `feat(orchestrator): add run engine with planner, reviewer and receipt chain`.

### Task 8: Operator API

**Files:**
- Create: `src/lib/frontier/orchestrator/http.ts` (pure request handlers)
- Create: `src/routes/api/orchestrator/runs.ts` (`POST` create, `GET` list)
- Create: `src/routes/api/orchestrator/runs.$runId.ts` (`GET` one, `DELETE` cancel)
- Test: `src/lib/frontier/orchestrator/http.test.ts`

**Interfaces:**
- Consumes: `startRun`, `executeRun`, `cancelRun`, `withStaleCheck` (Task 7); `isOperator`, `parseOperatorAllowlist` (Task 4); `getSessionUser` from `@/lib/auth/verify.server`; `assertSameSiteRequest` from `@/lib/auth/isolation.server`; `boundedJson` from `@/lib/actions/bounded-json`. Follow the header and error-mapping pattern in `src/routes/api/action-preview.ts`.
- Produces (in `http.ts`, framework-free so it is testable):
  - `type Caller = { id: string; email: string | null } | null`
  - `handleCreate(caller: Caller, body: unknown, ctx: { allowlist: string[]; deps: EngineDeps; schedule: (fn: () => Promise<unknown>) => void }): Promise<{ status: number; body: unknown }>`
  - `handleList`, `handleGet`, `handleCancel` with the same `caller`/`ctx` shape.
  - Response body schema `"szl.frontier.orchestrator-run/v1"`, always with `productionAuthorization: false`. `handleGet` returns the run, its steps and `chainVerified: boolean`.
- Status mapping: no caller 401 `UNAUTHENTICATED`; caller not on allow-list 403 `NOT_OPERATOR`; `RUN_LIMIT` 429; other `startRun` refusals 400 with the code; run not found or owned by another operator 404 `NOT_FOUND`; create success 202. `handleCreate` calls `schedule(() => executeRun(...))` exactly once on success and never on refusal.
- The route files only adapt: same-site check, session lookup, `boundedJson`, then call the handler, with `schedule` implemented as a detached promise whose rejection is logged.

- [ ] **Step 1: Failing tests** on `http.ts`: each status above; non-operator create leaves the store empty and `schedule` uncalled; operator A cannot `GET` or cancel operator B's run (404, not 403); `GET` of a stale run returns `FAILED`/`INTERRUPTED`; body with extra unknown fields is accepted but only `task` and `target` are read; `task` that is not a string gives 400 `TASK_EMPTY`.
- [ ] **Step 2:** Run. FAIL.
- [ ] **Step 3:** Implement handlers, then the two route files.
- [ ] **Step 4:** Tests pass; `npm run typecheck` passes; `npm run check:auth` passes.
- [ ] **Step 5:** Append to `test:ts`. Commit: `feat(orchestrator): add operator run API`.

### Task 9: Runs panel on Agent mesh

**Files:**
- Create: `src/components/orchestrator-runs-panel.tsx`
- Modify: `src/routes/mesh.tsx` (render the panel above the existing cards; add the word "Simulated" as a `Badge` on the existing agents card title)

**Interfaces:**
- Consumes: the API from Task 8; existing `Card`, `Badge`, `Button`, `PageHeader`, `toast`, and `@tanstack/react-query` (already a dependency).
- Behavior: a task text area (max 4000, live counter), a fixed target shown as text (`szl-holdings/szl-frontier`), a Submit button; a list of the caller's runs (state badge, created time, first 80 chars of the task); selecting a run shows its steps, each step's output, the verdict with reasons, the failure code if any, and "Receipt chain verified" or "Receipt chain FAILED verification". The list and the open run refetch every 3 seconds while any run is non-terminal, and stop otherwise. A non-terminal run has a Cancel button. 401 shows "Sign in to use runs"; 403 shows "Your account is not an orchestrator operator"; 429 shows "You already have 2 active runs". A `DISPUTED` run is labelled "Disputed by reviewer" and a `DEFERRED_NO_WORKER` step is labelled "Not executed: code worker not yet available". Nothing in the panel says or implies production readiness.

- [ ] **Step 1:** Implement the component.
- [ ] **Step 2:** `npm run typecheck` and `npm run lint` pass.
- [ ] **Step 3:** Run `npm run dev` with `SZL_ORCHESTRATOR_OPERATORS` unset; open `/mesh`; confirm the 401/403 message renders and the existing simulated agents still work. Capture a screenshot for the PR.
- [ ] **Step 4:** Commit: `feat(mesh): add orchestrator runs panel`.

### Task 10: End-to-end check and draft PR

- [ ] **Step 1:** `npm test`, `npm run typecheck`, `npm run lint`, `npm run build:dev` all pass. Paste the tail of each into the PR body.
- [ ] **Step 2:** With a real `OLLAMA_API_KEY` supplied by Stephen and `SZL_ORCHESTRATOR_OPERATORS` set to his email, run locally, submit the task "List three risks of adding a job queue to this app", and confirm the run reaches `COMPLETE` or `DISPUTED` with a verified chain. If no key is available, say so in the PR body and mark this step NOT RUN; do not claim it.
- [ ] **Step 3:** Fetch `check_banned_tokens.py` from `a11oy` main and run it on the new files if `szl-frontier` CI uses it; otherwise skip and say so.
- [ ] **Step 4:** Push `orchestrator/phase1-models` and open a draft PR titled `feat(orchestrator): phase 1, Kimi planner and Nemotron reviewer in Agent mesh`. Body lists the two secrets the Space needs before the feature works (`OLLAMA_API_KEY`, `SZL_ORCHESTRATOR_OPERATORS`) and states that merging is Stephen's named approval.
