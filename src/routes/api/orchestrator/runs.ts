// SPDX-License-Identifier: Apache-2.0
/** Operator-only orchestrator runs: list and create. Grants no production authority. */
import { createFileRoute } from "@tanstack/react-router";
import { boundedJson } from "@/lib/actions/bounded-json";
import { handleCreate, handleList } from "@/lib/frontier/orchestrator/http";
import { serveOrchestrator } from "@/lib/frontier/orchestrator/runtime.server";

export const Route = createFileRoute("/api/orchestrator/runs")({
  server: {
    handlers: {
      GET: async () => serveOrchestrator((deps) => handleList(deps)),
      POST: async ({ request }) =>
        serveOrchestrator(async (deps) => {
          // Refuse before reading the body: a signed-out caller never gets it parsed.
          if (!deps.user) return handleCreate(deps, null);
          return handleCreate(deps, await boundedJson(request, 20_000));
        }),
    },
  },
});
