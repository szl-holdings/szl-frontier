// SPDX-License-Identifier: Apache-2.0
// Browser transport is intercepted in this context only. No writes reach the preview.
// The handlers, receipts and panel are real. Operator and provider replies are fixtures.
import assert from "node:assert/strict";
import { completeOllama, ollamaAdmission } from "../src/lib/ai/ollama-client.ts";
import { executeRun } from "../src/lib/frontier/orchestrator/engine.ts";
import { createMemoryStore } from "../src/lib/frontier/orchestrator/store.ts";
import { handleCreate, handleGet, handleList, handleCancel } from "../src/lib/frontier/orchestrator/http.ts";

export async function exerciseRuns({ page, origin, check, out }) {
  const prefix = "/api/orchestrator/runs";
  const anonymous = await page.request.get(origin + prefix, { maxRedirects: 0 });
  assert.equal(anonymous.status(), 401);
  assert.equal(anonymous.headers()["x-szl-production-authorization"], "false");
  // Use the real, unconfigured preview first. Then exercise provider rendering
  // with a synthetic readiness reply, without starting a sign-in or a session.
  const entry = origin + "/api/auth/operator-entry";
  for (const path of ["/api/auth/error", "/api/auth/callback/grok-google"]) {
    const result = await page.request.get(origin + path + "?error=example", { maxRedirects: 0 });
    assert.equal(result.status(), 303);
    assert.equal(new URL(result.headers().location, origin).href, origin + "/login?error=1");
  }
  const status = await page.request.get(entry, { maxRedirects: 0 });
  assert.equal(status.status(), 200);
  assert.equal(status.headers()["cache-control"], "no-store");
  assert.deepEqual(await status.json(), { available: false, authority: "NONE", productionAuthorization: false });
  await page.goto(origin + "/mesh", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Operator sign-in", exact: true }).click();
  await page.getByText("Operator sign-in is unavailable on this deployment.").waitFor();
  assert.equal(await page.getByRole("button", { name: /Continue with/ }).count(), 0);
  await page.route(entry, route => route.fulfill({
    status: 200, json: { available: true, productionAuthorization: false, authority: "NONE" },
  }));
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  for (const name of ["Continue with Google", "Continue with X"]) {
    await page.getByRole("button", { name, exact: true }).waitFor();
  }
  await page.unroute(entry);
  check("operator sign-in stays unavailable until the server confirms setup", true);

  const user = { id: "ci-user", email: "operator@example.invalid" };
  const env = { OLLAMA_BASE_URL: "http://127.0.0.1:11434", SZL_ORCHESTRATOR_ALLOW_CLOUD: "1" };
  const proposal = "Propose a range check and test both endpoints.";
  const replies = [
    JSON.stringify({ steps: [{ kind: "code", instruction: "Propose a range check." }] }),
    proposal,
    JSON.stringify({ verdict: "AGREE", reasons: ["Both endpoints covered."] }),
  ];
  const models = [], ids = [], scheduled = [];
  let clockMs = 0, attempts = 0;
  const engine = {
    store: createMemoryStore(), now: Date.now, newId: () => crypto.randomUUID(),
    admission: () => ollamaAdmission(env),
    complete: (req, beforeAttempt) => completeOllama(req, {
      env, beforeAttempt, now: () => clockMs,
      sleep: async ms => { clockMs += ms; },
      fetch: async (url, init) => {
        assert.equal(url, env.OLLAMA_BASE_URL + "/api/chat");
        const { model } = JSON.parse(init.body);
        // One transient plan failure, four 25 ms requests and a one-second wait.
        clockMs += 25;
        if (++attempts === 1) return new Response(null, { status: 503, headers: { "Retry-After": "1" } });
        const content = replies[models.push(model) - 1];
        return Response.json({ model, message: { role: "assistant", content },
          prompt_eval_count: 10, eval_count: models.length, done: true, done_reason: "stop" });
      },
    }),
  };
  const deps = { engine, user, allowlist: [user], schedule: id => scheduled.push(id) };
  let detailStatus = 200, listReads = 0;
  await page.route(url => url.origin === origin &&
    (url.pathname === prefix || url.pathname.startsWith(prefix + "/")), async route => {
    const request = route.request();
    const id = new URL(request.url()).pathname.slice(prefix.length + 1);
    let result;
    if (request.method() === "POST" && !id) {
      const body = request.postDataJSON();
      assert.match(body.scope, /^[a-f0-9]{64}$/);
      ids.push(body.requestId);
      result = await handleCreate(deps, body);
      if (ids.length === 1) {
        assert.equal(result.status, 202);
        await executeRun(engine, scheduled[0]);
        // The server saved the proposal but the browser lost its response.
        return route.abort("failed");
      }
      assert.equal(result.status, 200);
    } else if (request.method() === "GET" && !id) {
      listReads++;
      result = await handleList(deps);
    } else if (request.method() === "GET" && id) {
      if (detailStatus === 503) return route.fulfill({ status: 503, json: {} });
      result = await handleGet(detailStatus === 403 ? { ...deps, allowlist: [] } : deps, id);
    } else if (request.method() === "DELETE" && id) {
      result = await handleCancel(deps, id);
    } else {
      return route.abort();
    }
    return route.fulfill({ status: result.status, json: result.body });
  });
  await page.goto(origin + "/mesh", { waitUntil: "domcontentloaded" });
  const byButton = name => page.getByRole("button", { name, exact: true });
  const task = page.locator("#orchestrator-task");
  await task.fill("Propose a range check.");
  await byButton("Start run").click();
  await page.getByText("The orchestrator could not be reached.", { exact: true }).waitFor();
  await byButton("Start run").click();
  await page.waitForFunction(() => document.querySelector("#orchestrator-task")?.value === "");
  assert.equal(ids.length, 2);
  assert.ok(ids[0] && ids[0] === ids[1]);
  assert.equal(scheduled.length, 1);
  assert.deepEqual(models, ["kimi-k3.1-pro:cloud", "kimi-k3.1-pro:cloud", "nemotron-3.5-super:cloud"]);
  await page.getByText("Reviewed proposal · unexecuted", { exact: true }).waitFor();
  await byButton("Show details").click();
  const verified = page.getByText(/4 receipts .*Recorded review matches the task and outputs/);
  await verified.waitFor();
  const output = page.getByText(proposal, { exact: true });
  await output.waitFor();
  const total = page.getByRole("row", { name: "Accepted tokens 36" });
  await total.waitFor();
  assert.equal(attempts, 4);
  const calls = page.getByRole("row", { name: "Model calls 1 retry 1,100 ms" });
  check("client time includes the provider wait once across all three stages", await calls.count() === 1);
  check("all three accepted replies contribute to the displayed token total", await total.count() === 1);
  await verified.scrollIntoViewIfNeeded();
  await page.screenshot({ path: out + "/runs-synthetic.png" });
  check("proposal retry reuses the request ID and schedules just once", ids[0] === ids[1] && scheduled.length === 1);
  // Override visibility only in this isolated CI page. No polling while hidden.
  const visibility = hidden => page.evaluate(value => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  const beforeHide = listReads;
  await visibility(true);
  await output.waitFor({ state: "detached" });
  await byButton("Refresh runs").click();
  await visibility(false);
  await verified.waitFor();
  assert.equal(listReads, beforeHide + 1);
  check("returning to a visible tab reads once and restores the saved proposal", true);
  // Keep a second run queued so its cancellation stays available even
  // while the first detail endpoint cannot answer.
  const queued = await handleCreate({ ...deps, schedule: () => {} }, { task: "Other work" });
  assert.equal(queued.status, 202);
  detailStatus = 503;
  await byButton("Refresh runs").click();
  await page.getByText(/The server reply was not recognised/).waitFor();
  check("a failed detail read clears previous output and evidence", !await output.count() && !await verified.count() && !await total.count());
  await byButton("Cancel run").click();
  await page.getByText("Cancelled", { exact: true }).waitFor();
  await byButton("Hide details").waitFor();
  detailStatus = 200;
  await byButton("Refresh runs").click();
  await verified.waitFor();
  const beforeRevocation = listReads;
  detailStatus = 403;
  await byButton("Refresh runs").click();
  await page.getByText(/Your account is not on the operator list/).waitFor();
  assert.equal(await page.getByRole("link", { name: "Operator sign-in", exact: true }).count(), 0);
  await page.getByRole("link", { name: "Use another account", exact: true }).waitFor();
  check("operator access loss clears saved runs", !await task.count() && !await output.count() && !await verified.count());
  detailStatus = 200;
  await byButton("Refresh runs").click();
  await byButton("Show details").first().waitFor();
  assert.equal(listReads, beforeRevocation + 2);
  assert.equal(await task.inputValue(), "");
  assert.equal(await output.count(), 0);
  await task.fill("Only for the original operator");
  await visibility(true);
  deps.user = { id: "second", email: "second@example.invalid" };
  deps.allowlist = [deps.user];
  await visibility(false);
  await page.getByText(/Your signed-in account changed/).waitFor();
  await byButton("Refresh runs").click();
  await page.getByText("No runs yet.", { exact: true }).waitFor();
  assert.equal(await task.inputValue(), "");
  assert.equal(models.length, 3);
}
