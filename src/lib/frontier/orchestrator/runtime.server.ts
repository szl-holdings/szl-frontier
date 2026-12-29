// SPDX-License-Identifier: Apache-2.0
/**
 * Server wiring for the orchestrator run API — **server-only** (`.server.ts`).
 * Resolves the session, the operator allow-list and the engine dependencies,
 * then hands off to the pure handlers in ./http.ts.
 */
import { getSql } from "@/lib/db";
import { assertSameSiteRequest } from "@/lib/auth/isolation.server";
import { getSessionUser } from "@/lib/auth/verify.server";
import { parseOperatorAllowlist } from "@/lib/auth/operators";
import { completeOllama, ollamaAdmission } from "@/lib/ai/ollama-client";
import { executeRun, type EngineDeps } from "./engine";
import { guarded, type HttpDeps, type HttpResult } from "./http";
import { createSqlStore } from "./sql-store";

const engine: EngineDeps = {
  store: createSqlStore(getSql),
  admission: () => ollamaAdmission(process.env),
  complete: (req, beforeAttempt) => completeOllama(req, { beforeAttempt }),
  now: Date.now,
  newId: () => crypto.randomUUID(),
};

function schedule(runId: string): void {
  // In-process and best-effort: a restart mid-run leaves the run to the stale check.
  void executeRun(engine, runId).catch(() => undefined);
}

function toResponse(result: HttpResult): Response {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-szl-kind": "orchestrator-run",
      "x-szl-production-authorization": "false",
      "x-szl-authority": "NONE",
    },
  });
}

/** Guard the request, resolve who is asking, run one handler, and serialize the result. */
export async function serveOrchestrator(
  work: (deps: HttpDeps) => Promise<HttpResult>,
): Promise<Response> {
  return toResponse(
    await guarded(assertSameSiteRequest, async () =>
      work({
        engine,
        user: await getSessionUser(),
        allowlist: parseOperatorAllowlist(process.env),
        schedule,
      }),
    ),
  );
}
