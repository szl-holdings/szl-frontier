// SPDX-License-Identifier: Apache-2.0
// A one-shot evaluation on a private host. No HTTP server, application
// session, database, repository access, model downloads or code execution.
import { open } from "node:fs/promises";
import { constants, createReadStream } from "node:fs";
import { pathToFileURL } from "node:url";
import { completeOllama, ollamaAdmission } from "../src/lib/ai/ollama-client.ts";
import { sha256Hex } from "../src/lib/frontier/receipt-envelope.ts";
import {
  DEFAULT_PLANNER_MODEL, DEFAULT_REVIEWER_MODEL, MAX_TASK_CHARS, executeRun, startRun,
} from "../src/lib/frontier/orchestrator/engine.ts";
import { reviewEvidence, verifyChain } from "../src/lib/frontier/orchestrator/receipt-chain.ts";
import { stageTotals, stageUsage, totalTokens } from "../src/lib/frontier/orchestrator/run-view.ts";
import { createMemoryStore } from "../src/lib/frontier/orchestrator/store.ts";
import { parsePlan } from "../src/lib/frontier/orchestrator/parse.ts";
import { isPersistableText } from "../src/lib/persistable-text.ts";

const BASE = "http://127.0.0.1:11434";
const TARGET = "szl-holdings/szl-frontier";
const LEGACY = "szl.frontier.solo/v1";
const SCHEMA = "szl.frontier.solo/v2";
const HOLD = { authority: "NONE", productionAuthorization: false, executed: false };
const MODELS = [DEFAULT_PLANNER_MODEL, DEFAULT_REVIEWER_MODEL];
const PINS = Object.freeze({
  "kimi-k3.1-pro": "f9d7b437bb5a35bfa7eb046527b99b662a6bf826d5be107d144d0564610d7e3e",
  "nemotron-3.5-super": "fa8199a1ecf9c22adb289822c52f8f8b7c3820a1ad23b581c53278997dd801be"
});
const digest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function requireCheck(ok, code) {
  if (!ok) throw new Error(code);
}

function pinned(snapshot) {
  return snapshot != null && typeof snapshot === "object" && !Array.isArray(snapshot) &&
    Object.keys(snapshot).length === MODELS.length && MODELS.every(name =>
      digest(PINS[name]) && Object.hasOwn(snapshot, name) && snapshot[name] === PINS[name]);
}

export async function checkModels(fetchImpl = fetch, deadline) {
  const timeout = AbortSignal.timeout(4000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  signal.throwIfAborted();
  const response = await fetchImpl(BASE + "/api/tags", { redirect: "error", signal });
  requireCheck(response.status === 200 && response.body, "TAGS_UNAVAILABLE");
  const data = JSON.parse(await readLimited(response.body, 1024 * 1024));
  signal.throwIfAborted();
  requireCheck(Array.isArray(data?.models) && !Object.hasOwn(data, "error"), "INVALID_TAGS");
  const names = new Set();
  for (const row of data.models) {
    requireCheck(typeof row?.name === "string" && row.name.trim() === row.name && row.name &&
      !names.has(row.name) && !Object.hasOwn(row, "error") &&
      (!Object.hasOwn(row, "model") || row.model === row.name), "INVALID_TAGS");
    names.add(row.name);
  }
  const snapshot = {};
  for (const name of MODELS) {
    const row = data.models.find(m => m.name === name + ":cloud");
    requireCheck(row?.remote_host === "https://ollama.com" && row.remote_model === name, "MODEL_TAG_DRIFT");
    snapshot[name] = row.digest;
  }
  requireCheck(pinned(snapshot), "MODEL_TAG_DRIFT");
  return snapshot;
}

function validateTask(task) {
  requireCheck(isPersistableText(task) && task.trim().length > 0 && task.trim().length <= MAX_TASK_CHARS, "INVALID_TASK");
}

// Use the same engine, request serializer and evidence verifier as the web app.
// Never inherit provider keys, target overrides or application identities.
export async function runSolo(task, { allowCloud, fetchImpl = fetch } = {}) {
  requireCheck(allowCloud === true, "CLOUD_DISABLED");
  validateTask(task);
  const deadline = AbortSignal.timeout(45000);
  const tags = await checkModels(fetchImpl, deadline);
  return runChecked(task, fetchImpl, deadline, tags);
}

// Private so neither entry point can accept a caller-supplied preflight.
async function runChecked(task, fetchImpl, deadline, tags) {
  const checkpoints = [];
  const env = { OLLAMA_BASE_URL: BASE, SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" };
  const store = createMemoryStore();
  let attempts = 0;
  const order = [MODELS[0], MODELS[0], MODELS[1]];
  let stopCode;
  const engine = {
    store, now: Date.now, newId: () => crypto.randomUUID(),
    admission: () => ollamaAdmission(env),
    async complete(req, reserve) {
      const stage = attempts;
      requireCheck(stage < 3 && req.model === order[stage], "UNEXPECTED_STAGE");
      const result = await completeOllama(req, {
        env,
        beforeAttempt: async () => {
          requireCheck(!deadline.aborted && attempts === stage && attempts < 3, "ATTEMPT_LIMIT");
          await reserve();
          attempts++;
        },
        // Stop on an uncertain response instead of retrying a charge.
        sleep: async () => { stopCode = "RETRY_DISABLED"; throw new Error(stopCode); },
        fetch: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.any([init.signal, deadline]) }),
      });
      // A response can consume the lease even if the catalog can no longer
      // corroborate its route. Discard that output and close the run.
      if (result.ok) {
        try {
          checkpoints.push(await checkModels(fetchImpl, deadline));
        } catch {
          stopCode = "CATALOG_UNVERIFIED";
          return { ok: false, code: stopCode, attempts, error: "Model identity unavailable" };
        }
      }
      if (stage === 0 && result.ok) {
        const plan = parsePlan(result.text);
        if (plan.ok && plan.steps.length !== 1) {
          return { ok: false, code: "PLAN_SIZE", attempts, error: "Expected one step" };
        }
      }
      return result;
    },
  };
  const started = await startRun(engine, {
    task, target: TARGET, operatorId: "solo-evaluation", operatorEmail: "solo@example.invalid",
  });
  requireCheck(started.ok, "RUN_REFUSED");
  const id = started.run.id;
  await executeRun(engine, id);
  return { schema: SCHEMA, ...HOLD, tags, checkpoints, stopCode, run: await store.getRun(id), steps: await store.getSteps(id) };
}

export async function inspectSolo(record, expectedAnchor) {
  const { run, steps } = record;
  requireCheck((record.schema === SCHEMA || record.schema === LEGACY) && record.authority === "NONE" &&
    record.productionAuthorization === false && record.executed === false &&
    run.target === TARGET && run.lease.productionAuthorization === false &&
    run.lease.callsUsed === 3 && run.receipts.length === 4 && steps.length === 1, "INVALID_RECORD");
  const legacy = record.schema === LEGACY;
  requireCheck(pinned(record.tags) && (legacy
    ? !Object.hasOwn(record, "checkpoints")
    : Array.isArray(record.checkpoints) && record.checkpoints.length === 3 &&
      [0, 1, 2].every(index => pinned(record.checkpoints[index]))), "UNVERIFIED_CATALOG");
  const anchor = run.receipts.at(-1).digestSha256;
  requireCheck(digest(expectedAnchor) && anchor === expectedAnchor, "ANCHOR_MISMATCH");
  const chain = await verifyChain(run.receipts);
  const evidence = await reviewEvidence(run, steps, chain);
  requireCheck(chain.ok && evidence === "MATCHED", "UNVERIFIED_REVIEW");
  const usage = stageUsage({ ...run, steps, chain, evidence, latestReceipt: anchor, callsUsed: run.lease.callsUsed });
  requireCheck(usage && run.receipts.slice(0, 3).every(r =>
    r.payload.body.completion.transport === "loopback"), "INVALID_USAGE");
  const timing = stageTotals(usage);
  requireCheck(timing?.retries === 0, "INVALID_USAGE");
  return { ...HOLD, anchor, evidence, timing, catalog: legacy ? "PREFLIGHT_ONLY" : "ALL_STAGES", state: run.state, verdict: run.verdict,
    reasons: run.reviewReasons, task: run.task, usage, totalTokens: totalTokens(usage),
    steps: steps.map(({ kind, instruction, output }) => ({ kind, instruction, output, executed: false })) };
}

async function readLimited(stream, limit) {
  const chunks = [];
  let n = 0;
  for await (const chunk of stream) {
    n += chunk.length;
    requireCheck(n <= limit, "INPUT_TOO_LARGE");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

export async function soloCommand(args, input, fetchImpl = fetch) {
  const [action, path, option] = args;
  if (action === "check" && args.length === 1) {
    return { ...HOLD, tags: await checkModels(fetchImpl), calls: 0 };
  }
  if (action === "verify" && args.length === 4 && digest(option) && digest(args[3])) {
    const text = await readLimited(createReadStream(path), 524288);
    requireCheck(await sha256Hex(text) === args[3], "FILE_MISMATCH");
    return await inspectSolo(JSON.parse(text), option);
  }
  requireCheck(action === "run" && args.length === 3 && option === "--allow-cloud", "BAD_ARGUMENTS");
  const task = (await readLimited(input, 4 * MAX_TASK_CHARS)).replace(/^\uFEFF/, "");
  validateTask(task);
  const deadline = AbortSignal.timeout(45000);
  const tags = await checkModels(fetchImpl, deadline);
  // Reserve a new, private file before the first billed attempt. A crash can
  // leave an empty reservation. A repeated invocation cannot overwrite it.
  // Request synchronous writes when opening the file. Node's permission
  // model disallows a separate fsync call even for a writable file.
  const { O_WRONLY, O_CREAT, O_EXCL, O_SYNC } = constants;
  const file = await open(path, O_WRONLY | O_CREAT | O_EXCL | O_SYNC, 0o600);
  try {
    const record = await runChecked(task, fetchImpl, deadline, tags);
    const text = JSON.stringify(record) + "\n";
    await file.writeFile(text);
    const { run } = record;
    const anchor = run.receipts.at(-1)?.digestSha256;
    const summary = { ...HOLD, state: run.state, calls: run.lease.callsUsed, anchor, fileSha256: await sha256Hex(text) };
    if (run.state === "FAILED") return { ...summary, failureCode: record.stopCode ?? run.failureCode, evidence: "INCOMPLETE" };
    const view = await inspectSolo(record, anchor);
    return { ...summary, timing: view.timing, catalog: view.catalog, evidence: view.evidence, verdict: view.verdict, totalTokens: view.totalTokens };
  } finally { await file.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await soloCommand(process.argv.slice(2), process.stdin);
    console.log(JSON.stringify(result));
    if (result.state === "FAILED" || result.state === "DISPUTED") process.exitCode = 2;
  } catch (err) {
    const reason = err?.code === "EEXIST" ? "OUTPUT_ALREADY_EXISTS"
      : /^[A-Z_]+$/.test(err?.message) ? err.message : "SOLO_REFUSED";
    console.error(JSON.stringify({ ...HOLD, error: reason }));
    process.exitCode = 1;
  }
}
