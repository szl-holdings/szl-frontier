import { test } from "node:test";
import assert from "node:assert/strict";
import { completeOllama, type OllamaRequest } from "./ollama-client.ts";

const KEY = "sk-test-key-do-not-leak";
const PROMPT = "what is the plan for tuesday";
const ANSWER = "the plan is to rest";
const req: OllamaRequest = {
  model: "kimi-k3.1-pro",
  messages: [{ role: "user", content: PROMPT }],
  maxTokens: 64,
  temperature: 0,
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
const good = () => json(200, { model: "kimi-k3.1-pro", message: { role: "assistant", content: ANSWER }, done: true, done_reason: "stop" });

function harness(responses: (() => Response)[], env: Record<string, string | undefined> = { SZL_ORCHESTRATOR_ALLOW_CLOUD: "1", OLLAMA_API_KEY: KEY }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return next();
  }) as typeof fetch;
  return { calls, deps: { env, fetch: fetchImpl, sleep: async () => {}, random: () => 0 } };
}

test("no key refuses without calling the provider", async () => {
  const h = harness([good], { SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" });
  const r = await completeOllama(req, h.deps);
  assert.deepEqual({ ok: r.ok, code: !r.ok && r.code, attempts: !r.ok && r.attempts }, { ok: false, code: "NO_API_KEY", attempts: 0 });
  assert.equal(h.calls.length, 0);
});

test("happy path returns text and a receipt that holds hashes only", async () => {
  const h = harness([good]);
  const r = await completeOllama(req, h.deps);
  assert.ok(r.ok);
  assert.equal(r.text, ANSWER);
  assert.equal(r.receipt.kind, "completion");
  assert.equal(r.receipt.payload.schema, "szl.frontier.ollama-completion/v1");
  assert.equal(r.receipt.payload.model, "kimi-k3.1-pro");
  assert.equal(r.receipt.payload.attempts, 1);
  const dump = JSON.stringify(r.receipt);
  assert.ok(!dump.includes(PROMPT) && !dump.includes(ANSWER) && !dump.includes(KEY));
});

test("sends the Ollama chat wire format to the default host", async () => {
  const h = harness([good]);
  await completeOllama(req, h.deps);
  assert.equal(h.calls[0].url, "https://ollama.com/api/chat");
  const headers = h.calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${KEY}`);
  const body = JSON.parse(String(h.calls[0].init.body));
  assert.equal(body.model, "kimi-k3.1-pro");
  assert.equal(body.stream, false);
  assert.deepEqual(body.options, { num_predict: 64, temperature: 0 });
  assert.deepEqual(body.messages, req.messages);
});

test("base URL override is used and a trailing slash is tolerated", async () => {
  const h = harness([good], { SZL_ORCHESTRATOR_ALLOW_CLOUD: "1", OLLAMA_API_KEY: KEY, OLLAMA_BASE_URL: "http://127.0.0.1:11434/" });
  await completeOllama(req, h.deps);
  assert.equal(h.calls[0].url, "http://127.0.0.1:11434/api/chat");
  assert.equal(new Headers(h.calls[0].init.headers).has("Authorization"), false);
  assert.equal(JSON.parse(String(h.calls[0].init.body)).model, req.model + ":cloud");
  assert.equal(h.calls[0].init.redirect, "manual");
});

test("a completion cut off by length is refused and not retried", async () => {
  const h = harness([() => json(200, { message: { content: "partial" }, done: true, done_reason: "length" })]);
  const r = await completeOllama(req, h.deps);
  assert.ok(!r.ok);
  assert.equal(r.code, "INCOMPLETE");
  assert.equal(h.calls.length, 1);
});

test("an unfinished response is refused", async () => {
  const h = harness([() => json(200, { message: { content: "x" }, done: false })]);
  const r = await completeOllama(req, h.deps);
  assert.ok(!r.ok);
  assert.equal(r.code, "INCOMPLETE");
});

test("empty content is refused", async () => {
  const h = harness([() => json(200, { message: { content: "   " }, done: true, done_reason: "stop" })]);
  const r = await completeOllama(req, h.deps);
  assert.ok(!r.ok);
  assert.equal(r.code, "EMPTY");
});

test("429 then success retries once", async () => {
  const h = harness([() => json(429, {}), good]);
  const r = await completeOllama(req, h.deps);
  assert.ok(r.ok);
  assert.equal(r.receipt.payload.attempts, 2);
});

test("three server errors exhaust retries", async () => {
  const h = harness([() => json(500, {})]);
  const r = await completeOllama(req, h.deps);
  assert.ok(!r.ok);
  assert.equal(r.code, "RETRIES_EXHAUSTED");
  assert.equal(r.attempts, 3);
  assert.equal(h.calls.length, 3);
});

test("401 is not retried", async () => {
  const h = harness([() => json(401, { error: "Unauthorized" })]);
  const r = await completeOllama(req, h.deps);
  assert.ok(!r.ok);
  assert.equal(r.code, "HTTP_STATUS");
  assert.equal(r.attempts, 1);
  assert.equal(h.calls.length, 1);
});

test("an unreadable body is a bad response", async () => {
  const h = harness([() => new Response("<html>", { status: 200 })]);
  const r = await completeOllama(req, h.deps);
  assert.ok(!r.ok);
  assert.equal(r.code, "BAD_RESPONSE");
});

test("no budget approval means no provider requests even if a key exists", async () => {
  const h = harness([good], { OLLAMA_API_KEY: KEY });
  const result = await completeOllama(req, h.deps);
  assert.equal(h.calls.length, 0);
  assert.equal(!result.ok && result.code, "CLOUD_DISABLED");
});

test("model identity and assistant role must match the requested role", async () => {
  for (const [model,role] of [[undefined, "assistant"], ["nemotron-3.5-super","assistant"], [req.model,"user"], [req.model,undefined]]) {
    const h = harness([() => json(200, { model, message: { role, content: ANSWER }, done: true, done_reason: "stop" })]);
    const result = await completeOllama(req, h.deps);
    assert.equal(result.ok, false);
    assert.equal(h.calls.length, 1);
  }
});

test("a retry requires a second admission and a missing key consumes none", async () => {
  let charges = 0;
  const beforeAttempt = async () => {
    if (++charges > 1) throw new Error("LEASE_EXHAUSTED");
  };
  const denied = harness([good], { SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" });
  await completeOllama(req, { ...denied.deps, beforeAttempt });
  assert.equal(charges, 0);
  const h = harness([() => json(429, {}), good]);
  await assert.rejects(completeOllama(req, { ...h.deps, beforeAttempt }), /LEASE_EXHAUSTED/);
  assert.equal(h.calls.length, 1);
});

test("an arbitrary endpoint cannot receive a hosted request", async () => {
  const h = harness([good], { SZL_ORCHESTRATOR_ALLOW_CLOUD: "1", OLLAMA_API_KEY: KEY, OLLAMA_BASE_URL: "https://other.example.test" });
  const result = await completeOllama(req, h.deps);
  assert.equal(!result.ok && result.code, "BAD_ENDPOINT");
  assert.equal(h.calls.length, 0);
});

test("oversized responses fail before accepting a small answer", async () => {
  let cancelled = false;
  let reads = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      reads++;
      controller.enqueue(new Uint8Array(65536));
      if (reads === 24) controller.close();
    },
    cancel() { cancelled = true; },
  });
  for (const reply of [
    () => new Response(stream),
    () => json(200, { model: req.model, done: true, done_reason: "stop", message: { role: "assistant", content: "yes" }, extra: "x".repeat(1_000_000) }),
    () => json(200, {}, { "content-length": "2000000" }),
  ]) {
    const h = harness([reply]);
    const r = await completeOllama(req, h.deps);
    assert.equal(!r.ok && r.code, "BAD_RESPONSE");
    assert.equal(h.calls.length, 1);
  }
  assert.ok(cancelled);
  assert.ok(reads < 24);
});
