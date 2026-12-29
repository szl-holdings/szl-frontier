/**
 * Hardened Ollama chat call (hosted https://ollama.com or a local Ollama).
 * Framework-free so it runs under `node --experimental-strip-types --test`.
 *
 * Same discipline as grok-client.ts: every request has a timeout, the whole
 * call has a wall-clock deadline and an attempt cap, only 429 / 5xx / network
 * errors are retried, and a completion is accepted only when the provider
 * reports done with done_reason "stop". Each accepted completion is bound to
 * an UNSIGNED_HONEST receipt holding hashes only: never prompts, completions
 * or keys. Presence is not authority.
 */
import { backoffMs } from "./grok-client.ts";
import { isPersistableText } from "../persistable-text.ts";
import {
  sealReceipt,
  sha256Hex,
  stableCanonical,
  type ReceiptEnvelope,
} from "../frontier/receipt-envelope.ts";

export const OLLAMA_DEFAULT_BASE_URL = "https://ollama.com";
export const OLLAMA_COMPLETION_SCHEMA = "szl.frontier.ollama-completion/v1";

export const OLLAMA_POLICY = Object.freeze({
  maxAttempts: 3,
  attemptTimeoutMs: 120_000,
  totalDeadlineMs: 180_000,
  backoffBaseMs: 500,
  backoffMaxMs: 4_000,
  retryAfterCapMs: 20_000,
});

export type OllamaMsg = { role: "system" | "user" | "assistant"; content: string };
export type OllamaRequest = {
  model: string;
  /** Reserve the bounded response for the verdict when the reviewer supports this option. */
  think?: false;
  messages: OllamaMsg[];
  maxTokens: number;
  temperature: number;
};

export type OllamaErrorCode =
  | "CLOUD_DISABLED"
  | "BAD_ENDPOINT"
  | "NO_API_KEY"
  | "TIMEOUT"
  | "DEADLINE"
  | "HTTP_STATUS"
  | "RETRY_AFTER_LIMIT"
  | "RETRY_AFTER_INVALID"
  | "RETRIES_EXHAUSTED"
  | "BAD_RESPONSE"
  | "INCOMPLETE"
  | "EMPTY";

export type OllamaCompletionReceipt = {
  schema: typeof OLLAMA_COMPLETION_SCHEMA;
  model: string;
  providerModel: string | null;
  transport: "hosted" | "loopback";
  inferenceLocation: "unverified";
  requestSha256: string;
  responseSha256: string;
  finishReason: "stop";
  latencyMs: number;
  attempts: number;
  /** Provider counters for the accepted response only. Earlier receipts omit these. */
  inputTokens?: number | null;
  outputTokens?: number | null;
  signature: "UNSIGNED_HONEST";
  productionAuthorization: false;
};

export type OllamaOk = {
  ok: true;
  text: string;
  receipt: ReceiptEnvelope<OllamaCompletionReceipt>;
};
export type OllamaErr = { ok: false; code: OllamaErrorCode; error: string; attempts: number };
export type OllamaResult = OllamaOk | OllamaErr;

export type OllamaDeps = {
  env?: Record<string, string | undefined>;
  beforeAttempt?: () => Promise<void>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
};

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Keep fractional seconds compatible without rounding a provider minimum down.
 * An overflowing decimal is an excessive wait, never a missing header. */
function providerWaitMs(header: string, nowMs: number): number | null {
  const raw = header.trim();
  const decimal = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (decimal) {
    const fraction = decimal[2] ?? "";
    const wholeMs = Number(decimal[1]) * 1000;
    const partialMs = Number(fraction.slice(0, 3).padEnd(3, "0"));
    const roundUp = /[1-9]/.test(fraction.slice(3)) ? 1 : 0;
    const total = wholeMs + partialMs + roundUp;
    return Number.isSafeInteger(total) ? total : Infinity;
  }
  // Round-trip the HTTP date. Date.parse alone accepts combined fields,
  // bogus days and numeric strings such as "-1".
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime()) || date.toUTCString().toLowerCase() !== raw.toLowerCase()) return null;
  return Math.max(0, date.getTime() - nowMs);
}

function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

// Missing or malformed usage cannot become a zero or a billing estimate.
function reportedTokens(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const MAX_RESPONSE_BYTES = 1_000_000;

async function readReply(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (!response.body || (declared !== null &&
      (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES))) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("BAD_RESPONSE");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let remaining = MAX_RESPONSE_BYTES;
  let raw = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) throw new Error("BAD_RESPONSE");
      raw += decoder.decode(value, { stream: true });
    }
    return JSON.parse(raw + decoder.decode());
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function safeToken(value: unknown): string {
  return typeof value === "string" && /^[a-z_]{1,32}$/.test(value) ? value : "missing";
}

// A local daemon may bill a cloud request. A URL or API key never authorizes spending.
export function ollamaAdmission(env: Record<string, string | undefined>) {
  if (env.SZL_ORCHESTRATOR_ALLOW_CLOUD !== "1") return "CLOUD_DISABLED";
  const base = (env.OLLAMA_BASE_URL?.trim() || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (base === OLLAMA_DEFAULT_BASE_URL) return env.OLLAMA_API_KEY?.trim() ? null : "NO_API_KEY";
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/.test(base)) return "BAD_ENDPOINT";
  return Number(base.split(":").at(-1)) <= 65535 ? null : "BAD_ENDPOINT";
}

export async function completeOllama(
  req: OllamaRequest,
  deps: OllamaDeps = {},
): Promise<OllamaResult> {
  const env = deps.env ?? process.env;
  const apiKey = env.OLLAMA_API_KEY?.trim();
  const fail = (code: OllamaErrorCode, error: string, attempts: number): OllamaErr => ({
    ok: false,
    code,
    error,
    attempts,
  });
  const refusal = ollamaAdmission(env);
  if (refusal) return fail(refusal, "Model transport unavailable under current policy", 0);
  const base = (env.OLLAMA_BASE_URL?.trim() || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const url = `${base}/api/chat`;
  const hosted = base === OLLAMA_DEFAULT_BASE_URL;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (hosted) headers.Authorization = `Bearer ${apiKey}`;
  const wireModel = ollamaWireModel(req, hosted);
  const policy = OLLAMA_POLICY;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  // The exact bytes sent are the bytes hashed into the receipt.
  const requestText = ollamaRequestText(req, hosted);
  const requestSha256 = await sha256Hex(requestText);
  const started = now();
  const deadline = started + policy.totalDeadlineMs;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return fail("DEADLINE", "AI request exceeded its total time budget", attempt - 1);
    }
    // Admission failures must propagate to the engine without a transport retry.
    await deps.beforeAttempt?.();
    const timeoutMs = Math.min(policy.attemptTimeoutMs, deadline - now());
    if (timeoutMs <= 0) return fail("DEADLINE", "Request deadline elapsed", attempt - 1);
    const signal = AbortSignal.timeout(timeoutMs);

    let reason: string;
    let retryAfterMs: number | null = null;
    let answered = false;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        redirect: "manual",
        body: requestText,
        signal,
      });
      answered = true;
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        if (!isRetryableStatus(res.status)) {
          return fail("HTTP_STATUS", `AI provider returned HTTP ${res.status}`, attempt);
        }
        reason = `HTTP ${res.status}`;
        const header = res.headers.get("retry-after");
        if (header !== null) {
          retryAfterMs = providerWaitMs(header, now());
          if (retryAfterMs === null) {
            return fail("RETRY_AFTER_INVALID", "Invalid provider retry interval", attempt);
          }
          if (retryAfterMs > policy.retryAfterCapMs) {
            return fail("RETRY_AFTER_LIMIT", "Provider wait exceeds the retry limit", attempt);
          }
        }
      } else {
        let body: unknown;
        try {
          body = await readReply(res);
        } catch (err) {
          if (isAbort(err) || signal.aborted) {
            return fail("TIMEOUT", `AI provider timed out after ${timeoutMs} ms`, attempt);
          }
          return fail("BAD_RESPONSE", "AI provider returned an unreadable response", attempt);
        }
        const parsed = body as {
          model?: unknown;
          error?: unknown;
          message?: { role?: unknown; content?: unknown; tool_calls?: unknown; images?: unknown };
          done?: unknown;
          done_reason?: unknown;
          prompt_eval_count?: unknown;
          eval_count?: unknown;
        } | null;
        if (parsed?.done !== true || parsed.done_reason !== "stop") {
          return fail(
            "INCOMPLETE",
            `AI completion not accepted: done_reason=${safeToken(parsed?.done_reason)}`,
            attempt,
          );
        }
        const content = parsed.message?.content;
        const text = typeof content === "string" ? content.trim() : "";
        if (!text) return fail("EMPTY", "AI provider returned no completion", attempt);
        if (
          (parsed.model !== wireModel && parsed.model !== req.model) ||
          parsed.message?.role !== "assistant" || parsed.error != null ||
          (parsed.message.images != null && !(Array.isArray(parsed.message.images) && parsed.message.images.length === 0)) ||
          (parsed.message.tool_calls != null &&
            !(Array.isArray(parsed.message.tool_calls) && parsed.message.tool_calls.length === 0)) ||
          text.length > 16_384 || !isPersistableText(text)
        ) return fail("BAD_RESPONSE", "Invalid model or assistant text", attempt);
        const payload: OllamaCompletionReceipt = {
          schema: OLLAMA_COMPLETION_SCHEMA,
          model: req.model,
          providerModel: parsed.model as string,
          transport: hosted ? "hosted" : "loopback",
          inferenceLocation: "unverified",
          requestSha256,
          responseSha256: await sha256Hex(text),
          finishReason: "stop",
          latencyMs: Math.max(0, now() - started),
          inputTokens: reportedTokens(parsed.prompt_eval_count),
          outputTokens: reportedTokens(parsed.eval_count),
          attempts: attempt,
          signature: "UNSIGNED_HONEST",
          productionAuthorization: false,
        };
        return { ok: true, text, receipt: await sealReceipt({ kind: "completion", payload }) };
      }
    } catch (err) {
      if (isAbort(err) || signal.aborted) {
        return fail("TIMEOUT", `AI provider timed out after ${timeoutMs} ms`, attempt);
      }
      // Once the provider has answered, a local fault is not a network error:
      // retrying would bill another request for an answer already received.
      if (answered) {
        return fail("BAD_RESPONSE", "AI provider response could not be processed", attempt);
      }
      reason = "network error";
    }

    if (attempt >= policy.maxAttempts) {
      return fail(
        "RETRIES_EXHAUSTED",
        `AI provider unavailable after ${attempt} attempts (last: ${reason})`,
        attempt,
      );
    }
    const delay = retryAfterMs ?? backoffMs(attempt, policy, random);
    if (now() + delay >= deadline) {
      return fail(
        "DEADLINE",
        `AI provider unavailable within the time budget (last: ${reason})`,
        attempt,
      );
    }
    await sleep(delay);
  }
  return fail("RETRIES_EXHAUSTED", "AI provider unavailable", policy.maxAttempts);
}

function ollamaWireModel(req: OllamaRequest, hosted: boolean): string {
  return hosted || req.model.endsWith(":cloud") ? req.model : req.model + ":cloud";
}

/** Shared by the sender and read-only reconciliation of the recorded request. */
export function ollamaRequestText(req: OllamaRequest, hosted: boolean): string {
  return stableCanonical({
    model: ollamaWireModel(req, hosted),
    messages: req.messages,
    stream: false,
    ...(req.think === false ? { think: false } : {}),
    options: { temperature: req.temperature, num_predict: req.maxTokens },
  });
}
