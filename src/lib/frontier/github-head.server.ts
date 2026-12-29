import {
  classifySha, readSourceJson, SOURCE, type DeploymentTransport, type HeadObservation,
} from "./source.ts";

const REPO_URL = "https://api.github.com/repos/" + SOURCE.repository;
export const MAIN_REF_URL = REPO_URL + "/git/ref/heads/main";
const CACHE_MS = 90_000;

/** Share in-flight requests and budget anonymous API calls per server process.
 * Cache failed attempts too. Never return a previous SHA on refresh failure. */
export function createHeadReader(
  transport: DeploymentTransport = (url, init) => fetch(url, init),
  now = Date.now,
) {
  let cached: { started: number; until: number; result: HeadObservation | null } | undefined;
  let pending: Promise<HeadObservation | null> | undefined;

  async function observe(started: number): Promise<HeadObservation | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    const url = new URL(MAIN_REF_URL);
    let until = started + CACHE_MS;
    let result: HeadObservation | null = null;
    try {
      const response = await transport(url, {
        method: "GET", cache: "no-store", credentials: "omit", redirect: "error",
        signal: controller.signal,
        headers: {
          accept: "application/json", "accept-encoding": "identity",
          "user-agent": "SZL-Frontier-Source/1.0",
        },
      });
      if (response.status === 403 || response.status === 429) {
        const retry = Number(response.headers.get("retry-after"));
        const reset = Number(response.headers.get("x-ratelimit-reset"));
        if (Number.isSafeInteger(retry)) until = Math.max(until, now() + retry * 1000);
        if (Number.isSafeInteger(reset)) until = Math.max(until, reset * 1000);
      }
      const data = await readSourceJson(response, url);
      const object = data?.object;
      if (data?.ref !== "refs/heads/main" || !object || typeof object !== "object" ||
          Array.isArray(object)) return null;
      const commit = object as Record<string, unknown>;
      if (commit.type !== "commit" || !classifySha(commit.sha) ||
          commit.url !== REPO_URL + "/git/commits/" + commit.sha) return null;
      result = { sha: commit.sha, observedAt: new Date(started).toISOString() };
      return result;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      cached = { started, until, result };
    }
  }

  return async () => {
    const started = now();
    if (pending) return pending;
    if (cached && started >= cached.started && started < cached.until) return cached.result;
    pending = observe(started).finally(() => { pending = undefined; });
    return pending;
  };
}

export const readGitHubHead = createHeadReader();
