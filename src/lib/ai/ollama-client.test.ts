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
const good = () => json(200, { model: "kimi-k3.1-pro", message: { content: ANSWER }, done: true, done_reason: "stop" });

function harness(responses: (() => Response)[], env: Record<string, string | undefined> = { OLLAMA_API_KEY: KEY }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return next();
  }) as typeof fetch;
  return { calls, deps: { env, fetch: fetchImpl, sleep: async () => {}, random: () => 0 } };
}

test("no key refuses without calling the provider", async () => {
  const h = harness([good], {});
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
  const h = harness([good], { OLLAMA_API_KEY: KEY, OLLAMA_BASE_URL: "http://127.0.0.1:11434/" });
  await completeOllama(req, h.deps);
  assert.equal(h.calls[0].url, "http://127.0.0.1:11434/api/chat");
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
