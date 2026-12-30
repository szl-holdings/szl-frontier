import assert from "node:assert/strict";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { createHeadReader, MAIN_REF_URL } from "./github-head.server.ts";
import {
  activeReleaseParity,
  checkedSourceSnapshot,
  deploymentSourceRequestUrl,
  fetchDeploymentSourceRevision,
  sourcePayload,
} from "./source.ts";
import {
  MODELED_CENSUS,
  MODELED_TABS,
  THREAD_AUDIT_HOLD,
  THREAD_GAPS,
  THIS_ORGAN_LANES,
  ThreadAuditError,
  WIRED_TABS,
  assertThreadAuditHold,
  threadAuditContract,
} from "./thread-audit.ts";

test("thread audit hold cannot authorize or complete a file audit", () => {
  assertThreadAuditHold();
  assert.equal(THREAD_AUDIT_HOLD.productionAuthorization, false);
  assert.equal(THREAD_AUDIT_HOLD.optionalEvaluationLiftsHold, false);
  assert.equal(THREAD_AUDIT_HOLD.fileAuditComplete, false);
  assert.equal(THREAD_AUDIT_HOLD.sourceContentFilesRead, 0);
  assert.equal(THREAD_AUDIT_HOLD.envelopeAuthority, "NONE");
});

test("encoded census keeps kernels distinct from models and UNKNOWN off zero", () => {
  assert.notEqual(MODELED_CENSUS.hfKernels, MODELED_CENSUS.hfModels);
  assert.equal(MODELED_CENSUS.filesRead, 0);
  assert.equal(MODELED_CENSUS.fileAuditComplete, false);
  assert.equal(MODELED_CENSUS.qualification, "HOLD");
});

test("this organ set and gaps stay complete", () => {
  const doc = threadAuditContract();
  assert.deepEqual(doc.thisOrganLanes, [...THIS_ORGAN_LANES]);
  assert.equal(doc.handoffLaneCount, 17);
  assert.equal(doc.workstreamCount, 34);
  assert.equal(doc.turns.length, 10);
  assert.equal(doc.gaps.length, 8);
  assert.equal(THREAD_GAPS.find((row) => row.id === "G02")?.encoded, "REFUSED");
  assert.equal(THREAD_GAPS.find((row) => row.id === "G08")?.encoded, "UNKNOWN");
  assert.equal(doc.execution.mergeProtectedMain, false);
  assert.equal(doc.execution.networkInThisPayload, false);
  assert.equal(doc.liveGitHubHeadClass, "UNAVAILABLE");
});

test("wired tabs include modeled ten plus optional and audit", () => {
  assert.equal(MODELED_TABS.length, 10);
  assert.ok(WIRED_TABS.includes("optional"));
  assert.ok(WIRED_TABS.includes("audit"));
  assert.ok(threadAuditContract().apis.includes("/api/thread-audit"));
});

test("source identity labels modeled pin separately from deployment", () => {
  const bare = sourcePayload();
  assert.equal(bare.reconciledHeadClass, "MODELED");
  assert.equal(bare.liveGitHubHeadClass, "UNAVAILABLE");
  assert.equal(bare.deploymentSourceRevisionClass, "UNAVAILABLE");
  assert.equal(bare.headMatch, "UNAVAILABLE");
  assert.equal(bare.fileAuditComplete, false);

  const match = sourcePayload({
    deploymentSourceRevision: "b3aee6443b484768d1de107449918a050fe8528d",
  });
  assert.equal(match.deploymentSourceRevisionClass, "REACHABLE");
  assert.equal(match.deploymentSourceBound, true);
  assert.equal(match.reconciledPinMatch, "MATCH");
  assert.equal(match.headMatch, "UNAVAILABLE");

  const drift = sourcePayload({
    deploymentSourceRevision: "d47c988647641fbdd20711aac6148a34fcb97ef8",
  });
  assert.equal(drift.reconciledPinMatch, "DRIFT");
  assert.equal(drift.headMatch, "UNAVAILABLE");
  assert.equal(drift.runtimeVerified, false);

  const junk = sourcePayload({ deploymentSourceRevision: "not-a-sha" });
  assert.equal(junk.deploymentSourceRevisionClass, "UNAVAILABLE");
});

test("only independent main and deployment observations determine live parity", () => {
  const pin = sourcePayload().reconciledHead;
  const revision = "a".repeat(40);
  const observedAt = new Date().toISOString();
  for (const [deploy, head, expected, historical] of [
    [revision, revision, "MATCH", "DRIFT"],
    [pin, revision, "DRIFT", "MATCH"],
    [null, revision, "UNAVAILABLE", "UNAVAILABLE"],
    [revision, null, "UNAVAILABLE", "DRIFT"],
    ["abc123", revision, "UNAVAILABLE", "UNAVAILABLE"],
    [revision, "abc123", "UNAVAILABLE", "DRIFT"],
  ] as const) {
    const result = sourcePayload({
      deploymentSourceRevision: deploy,
      githubHead: head ? { sha: head, observedAt } : null,
    });
    assert.equal(result.headMatch, expected);
    assert.equal(result.reconciledPinMatch, historical);
    assert.equal(result.productionAuthorization, false);
    assert.equal(result.runtimeVerified, false);
    assert.equal(result.fileAuditComplete, false);
    assert.deepEqual(checkedSourceSnapshot(result), result);
  }
});

test("head freshness is checked at assembly, including time spent waiting on deployment", () => {
  const now = Date.parse("2026-01-02T00:00:00Z");
  const sha = "e".repeat(40);
  const atAge = (age: number) => sourcePayload({
    deploymentSourceRevision: sha,
    githubHead: { sha, observedAt: new Date(now - age).toISOString() },
  }, now);
  assert.equal(atAge(89_999).headMatch, "MATCH");
  for (const age of [90_000, -1]) {
    assert.equal(atAge(age).headMatch, "UNAVAILABLE");
    assert.equal(checkedSourceSnapshot({
      ...atAge(0), liveGitHubHeadObservedAt: new Date(now - age).toISOString(),
    }), null);
  }
});

test("the panel refuses inconsistent source or qualification evidence", () => {
  const sha = "a".repeat(40);
  const doc = sourcePayload({
    deploymentSourceRevision: sha,
    githubHead: { sha, observedAt: new Date().toISOString() },
  });
  for (const mismatch of [
    { schema: "unknown" }, { repository: "other" }, { huggingfaceSpace: "other" },
    { productionAuthorization: true }, { productionDisposition: "GO" }, { runtimeVerified: true },
    { headMatch: "DRIFT" }, { deploymentSourceBound: false }, { liveGitHubHead: "abc" },
    { liveGitHubHeadObservedAt: null }, { checkedAt: "yesterday" },
  ]) assert.equal(checkedSourceSnapshot({ ...doc, ...mismatch }), null);
});

test("source readback uses the canonical Space only for that provider host", () => {
  const local = new Request("http://127.0.0.1:8080/api/source", {
    headers: { host: "127.0.0.1:8080" },
  });
  assert.equal(deploymentSourceRequestUrl(local), local.url);

  const provider = new Request("http://internal:7860/api/source", {
    headers: {
      host: "internal:7860",
      "x-forwarded-host": "szlholdings-szl-frontier.hf.space",
    },
  });
  assert.equal(
    deploymentSourceRequestUrl(provider),
    "https://szlholdings-szl-frontier.hf.space/api/source",
  );

  const product = new Request("https://frontier.a-11-oy.com/api/source", {
    headers: { host: "frontier.a-11-oy.com" },
  });
  assert.equal(
    deploymentSourceRequestUrl(product),
    "https://szlholdings-szl-frontier.hf.space/api/source",
  );

  const otherDeployment = new Request("https://preview.example/api/source", {
    headers: { host: "preview.example" },
  });
  assert.equal(deploymentSourceRequestUrl(otherDeployment), otherDeployment.url);
});

function deploymentResponse(opts?: {
  body?: string;
  contentType?: string;
  contentLength?: string | null;
  redirected?: boolean;
  status?: number;
  url?: string;
}) {
  const body =
    opts?.body ??
    JSON.stringify({
      schema: "szl.runtime-source/v1",
      source_repository: "szl-holdings/szl-frontier",
      source_revision: "d47c988647641fbdd20711aac6148a34fcb97ef8",
      surface: "SZLHOLDINGS/szl-frontier",
      authority: "protected-github-source",
    });
  const bytes = new TextEncoder().encode(body);
  const headers = new Map<string, string>([
    ["content-type", opts?.contentType ?? "application/json; charset=utf-8"],
  ]);
  if (opts?.contentLength !== null)
    headers.set("content-length", opts?.contentLength ?? String(bytes.byteLength));
  return {
    status: opts?.status ?? 200,
    redirected: opts?.redirected ?? false,
    url: opts?.url ?? "https://frontier.invalid/deployment.json",
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

const refSha = "d".repeat(40);
const refCommit = {
  type: "commit", sha: refSha,
  url: "https://api.github.com/repos/szl-holdings/szl-frontier/git/commits/" + refSha,
};
const refBody = { ref: "refs/heads/main", object: refCommit };

test("simultaneous callers share one main read and expired evidence cannot mask an outage", async () => {
  let now = Date.now();
  let calls = 0;
  const read = createHeadReader(async (url, init) => {
    calls++;
    assert.equal(url.href, MAIN_REF_URL);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(init.signal instanceof AbortSignal);
    if (calls > 1) throw new Error("offline");
    return deploymentResponse({ url: MAIN_REF_URL, body: JSON.stringify(refBody) });
  }, () => now);
  const expected = { sha: refSha, observedAt: new Date(now).toISOString() };
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
  now += 89_999;
  assert.deepEqual(await read(), expected);
  assert.equal(calls, 1);
  now++;
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  assert.equal(calls, 2);
});

test("main reader rejects unbound or malformed GitHub responses", async () => {
  const good = { url: MAIN_REF_URL, body: JSON.stringify(refBody) };
  for (const override of [
    { status: 403 }, { status: 429 }, { redirected: true }, { contentType: "text/html" },
    { url: MAIN_REF_URL + "/other" }, { body: "{" }, { contentLength: "1" },
    { body: " ".repeat(16_384) + good.body, contentLength: null },
    { body: JSON.stringify({ ...refBody, ref: "refs/heads/other" }) },
    ...[{ type: "tag" }, { url: "https://example.org" }, { sha: "abc123" }].map((change) => ({
      body: JSON.stringify({ ...refBody, object: { ...refCommit, ...change } }),
    })),
  ]) {
    const read = createHeadReader(async () => deploymentResponse({ ...good, ...override }));
    assert.equal(await read(), null);
  }
});

test("deployment revision transport is bounded and redirect-intolerant", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const revision = await fetchDeploymentSourceRevision(
    "https://frontier.invalid/api/source?ignored=1",
    async (url, init) => {
      calls.push({ url: url.href, init });
      return deploymentResponse();
    },
  );
  assert.equal(revision, "d47c988647641fbdd20711aac6148a34fcb97ef8");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://frontier.invalid/deployment.json");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.cache, "no-store");
  assert.deepEqual(calls[0].init.headers, {
    accept: "application/json",
    "accept-encoding": "identity",
  });
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("deployment revision refuses redirected, off-target, oversized and malformed evidence", async () => {
  const cases = [
    deploymentResponse({ redirected: true }),
    deploymentResponse({ status: 302 }),
    deploymentResponse({ url: "https://elsewhere.invalid/deployment.json" }),
    deploymentResponse({ url: "https://frontier.invalid/other.json" }),
    deploymentResponse({ contentType: "text/html" }),
    deploymentResponse({ contentLength: "16385" }),
    deploymentResponse({ contentLength: "invalid" }),
    deploymentResponse({ contentLength: "1" }),
    deploymentResponse({ body: JSON.stringify({ source_revision: "ABC" }) }),
    deploymentResponse({ body: "[]" }),
  ];
  for (const response of cases) {
    assert.equal(
      await fetchDeploymentSourceRevision(
        "https://frontier.invalid/api/source",
        async () => response,
      ),
      null,
    );
  }
  assert.equal(
    await fetchDeploymentSourceRevision("file:///tmp/source", async () => deploymentResponse()),
    null,
  );
  assert.equal(
    await fetchDeploymentSourceRevision("not a URL", async () => deploymentResponse()),
    null,
  );
});

test("deployment revision requires the exact repository, surface, schema and authority", async () => {
  const identity = {
    schema: "szl.runtime-source/v1",
    source_repository: "szl-holdings/szl-frontier",
    source_revision: "d47c988647641fbdd20711aac6148a34fcb97ef8",
    surface: "SZLHOLDINGS/szl-frontier",
    authority: "protected-github-source",
  };
  const mismatches: Array<[keyof typeof identity, string]> = [
    ["schema", "szl.runtime-source/v2"],
    ["source_repository", "szl-holdings/another-repository"],
    ["surface", "SZLHOLDINGS/another-space"],
    ["authority", "unprotected-self-report"],
  ];
  for (const [field, value] of mismatches) {
    assert.equal(
      await fetchDeploymentSourceRevision("https://frontier.invalid/api/source", async () =>
        deploymentResponse({ body: JSON.stringify({ ...identity, [field]: value }) }),
      ),
      null,
      `accepted mismatched ${field}`,
    );
    const missing: Partial<typeof identity> = { ...identity };
    delete missing[field];
    assert.equal(
      await fetchDeploymentSourceRevision("https://frontier.invalid/api/source", async () =>
        deploymentResponse({ body: JSON.stringify(missing) }),
      ),
      null,
      `accepted missing ${field}`,
    );
  }
});

test("deployment revision refuses a body larger than its declared evidence limit", async () => {
  const body = JSON.stringify({ source_revision: "a".repeat(40), padding: "x".repeat(17_000) });
  assert.equal(
    await fetchDeploymentSourceRevision("https://frontier.invalid/api/source", async () =>
      deploymentResponse({ body, contentLength: null }),
    ),
    null,
  );
});

test("default fetch stops before a redirect destination is requested", async (context) => {
  let destinationHits = 0;
  const destination = createServer((_request, response) => {
    destinationHits += 1;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ source_revision: "f".repeat(40) }));
  });
  await new Promise<void>((resolve, reject) => {
    destination.once("error", reject);
    destination.listen(0, "127.0.0.1", resolve);
  });
  context.after(() => new Promise<void>((resolve) => destination.close(() => resolve())));
  const destinationAddress = destination.address();
  assert.ok(destinationAddress && typeof destinationAddress === "object");

  let sourceHits = 0;
  const source = createServer((request, response) => {
    if (request.url !== "/deployment.json") {
      response.statusCode = 404;
      response.end();
      return;
    }
    sourceHits += 1;
    response.statusCode = 302;
    response.setHeader("location", `http://127.0.0.1:${destinationAddress.port}/redirected.json`);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    source.once("error", reject);
    source.listen(0, "127.0.0.1", resolve);
  });
  context.after(() => new Promise<void>((resolve) => source.close(() => resolve())));
  const sourceAddress = source.address();
  assert.ok(sourceAddress && typeof sourceAddress === "object");

  assert.equal(
    await fetchDeploymentSourceRevision(`http://127.0.0.1:${sourceAddress.port}/api/source`),
    null,
  );
  assert.equal(sourceHits, 1);
  assert.equal(destinationHits, 0);
});

test("assertThreadAuditHold is the fail-closed gate", () => {
  assert.equal(typeof assertThreadAuditHold, "function");
  assert.ok(ThreadAuditError.prototype instanceof Error);
});

test("deployment source readback requests identity bytes for length parity", async (context) => {
  const revision = "c".repeat(40);
  const payload = Buffer.from(JSON.stringify({
    schema: "szl.runtime-source/v1",
    source_repository: "szl-holdings/szl-frontier",
    source_revision: revision,
    surface: "SZLHOLDINGS/szl-frontier",
    authority: "protected-github-source",
  }));
  const server = createServer((request, response) => {
    const compressed = request.headers["accept-encoding"] !== "identity";
    const bytes = compressed ? gzipSync(payload) : payload;
    response.setHeader("content-type", "application/json");
    response.setHeader("content-length", bytes.byteLength);
    if (compressed) response.setHeader("content-encoding", "gzip");
    response.end(bytes);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/api/source";
  assert.equal(await fetchDeploymentSourceRevision(url), revision);
});

test("Space container reads its pinned listener and rejects source drift without fallback", async (t) => {
  const previous = process.env.SZL_FRONTIER_SOURCE_LOOPBACK;
  t.after(() => {
    if (previous === undefined) delete process.env.SZL_FRONTIER_SOURCE_LOOPBACK;
    else process.env.SZL_FRONTIER_SOURCE_LOOPBACK = previous;
  });
  process.env.SZL_FRONTIER_SOURCE_LOOPBACK = "1";
  const origin = "https://szlholdings-szl-frontier.hf.space";
  const local = "http://127.0.0.1:7860/deployment.json";
  const calls: string[] = [];
  const read = (request: string, responseUrl: string) =>
    fetchDeploymentSourceRevision(request, async (url) => {
      calls.push(url.href);
      return deploymentResponse({ url: responseUrl });
    });
  const head = "d47c988647641fbdd20711aac6148a34fcb97ef8";
  assert.equal(await read(origin, local), head);
  assert.equal(await read(origin + "/api/source", local), head);
  assert.equal(await read(origin, origin + "/deployment.json"), null);
  assert.equal(await read(origin, "http://127.0.0.1:7777/deployment.json"), null);
  const preview = "https://frontier.invalid/deployment.json";
  assert.equal(await read(preview, preview), head);
  assert.deepEqual(calls, [local, local, local, local, preview]);
});

test("release parity requires three valid equal pins and preserves known conflicts", () => {
  const sha = "a".repeat(40), other = "b".repeat(40);
  for (let mask = 0; mask < 8; mask++) {
    const pins = [1, 2, 4].map(bit => mask & bit ? sha : null);
    assert.equal(activeReleaseParity(pins[0], pins[1], pins[2]), mask === 7 ? "MATCH" : "UNAVAILABLE");
  }
  for (const invalid of [sha.toUpperCase(), "0".repeat(40), "z".repeat(40), sha.slice(1), sha + " "]) {
    assert.equal(activeReleaseParity(invalid, sha, sha), "UNAVAILABLE");
    assert.equal(activeReleaseParity(sha, other, invalid), "DRIFT");
  }
  for (const third of [null, sha, other]) {
    assert.equal(activeReleaseParity(sha, other, third), "DRIFT");
    assert.equal(activeReleaseParity(sha, third, other), "DRIFT");
    assert.equal(activeReleaseParity(third, sha, other), "DRIFT");
  }
});

test("a stale page, changed pin or expired main cannot present release parity", () => {
  const now = Date.parse("2026-12-01T00:00:00Z"), sha = "a".repeat(40), other = "b".repeat(40);
  const payload = (buildPin: string, age: number) => sourcePayload({
    buildPin, deploymentSourceRevision: sha, githubHead: { sha, observedAt: new Date(now - age).toISOString() },
  }, now);
  const good = payload(sha, 0);
  assert.equal(good.releasePinMatch, "MATCH");
  assert.equal(good.reconciledPinMatch, "DRIFT");
  assert.equal(good.productionAuthorization, false);
  assert.deepEqual(checkedSourceSnapshot(good, sha), good);
  assert.equal(checkedSourceSnapshot(good, other), null);
  assert.equal(checkedSourceSnapshot(good, null), null);
  const stale = payload(other, 0);
  assert.equal(stale.headMatch, "MATCH");
  assert.equal(stale.releasePinMatch, "DRIFT");
  assert.equal(checkedSourceSnapshot({ ...stale, releasePinMatch: "MATCH" }, other), null);
  assert.equal(payload(sha, 90_000).releasePinMatch, "UNAVAILABLE");
  assert.equal(payload(other, 90_000).releasePinMatch, "DRIFT");
});
