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
import { backoffMs, parseRetryAfterMs } from "./grok-client.ts";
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
  messages: OllamaMsg[];
  maxTokens: number;
  temperature: number;
};

export type OllamaErrorCode =
  | "NO_API_KEY"
  | "TIMEOUT"
  | "DEADLINE"
  | "HTTP_STATUS"
  | "RETRIES_EXHAUSTED"
  | "BAD_RESPONSE"
  | "INCOMPLETE"
  | "EMPTY";

export type OllamaCompletionReceipt = {
  schema: typeof OLLAMA_COMPLETION_SCHEMA;
  model: string;
  providerModel: string | null;
  requestSha256: string;
  responseSha256: string;
  finishReason: "stop";
  latencyMs: number;
  attempts: number;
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
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
};

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

function safeToken(value: unknown): string {
  return typeof value === "string" && /^[a-z_]{1,32}$/.test(value) ? value : "missing";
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
  if (!apiKey) {
    return fail(
      "NO_API_KEY",
      "AI is unavailable in this environment: OLLAMA_API_KEY is not configured",
      0,
    );
  }
  const base = (env.OLLAMA_BASE_URL?.trim() || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const url = `${base}/api/chat`;
  const policy = OLLAMA_POLICY;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  // The exact bytes sent are the bytes hashed into the receipt.
  const requestText = stableCanonical({
    model: req.model,
    messages: req.messages,
    stream: false,
    options: { temperature: req.temperature, num_predict: req.maxTokens },
  });
  const requestSha256 = await sha256Hex(requestText);
  const started = now();
  const deadline = started + policy.totalDeadlineMs;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return fail("DEADLINE", "AI request exceeded its total time budget", attempt - 1);
    }
    const timeoutMs = Math.min(policy.attemptTimeoutMs, remaining);
    const signal = AbortSignal.timeout(timeoutMs);

    let reason: string;
    let retryAfterMs: number | null = null;
    let answered = false;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: requestText,
        signal,
      });
      answered = true;
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        if (!isRetryableStatus(res.status)) {
          return fail("HTTP_STATUS", `AI provider returned HTTP ${res.status}`, attempt);
        }
        reason = `HTTP ${res.status}`;
        retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), now());
      } else {
        let body: unknown;
        try {
          body = await res.json();
        } catch (err) {
          if (isAbort(err) || signal.aborted) {
            return fail("TIMEOUT", `AI provider timed out after ${timeoutMs} ms`, attempt);
          }
          return fail("BAD_RESPONSE", "AI provider returned an unreadable response", attempt);
        }
        const parsed = body as {
          model?: unknown;
          message?: { content?: unknown };
          done?: unknown;
          done_reason?: unknown;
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
        const payload: OllamaCompletionReceipt = {
          schema: OLLAMA_COMPLETION_SCHEMA,
          model: req.model,
          providerModel:
            typeof parsed.model === "string" && parsed.model.length <= 128 ? parsed.model : null,
          requestSha256,
          responseSha256: await sha256Hex(text),
          finishReason: "stop",
          latencyMs: Math.max(0, now() - started),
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
    const delay =
      retryAfterMs !== null
        ? Math.min(retryAfterMs, policy.retryAfterCapMs)
        : backoffMs(attempt, policy, random);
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
