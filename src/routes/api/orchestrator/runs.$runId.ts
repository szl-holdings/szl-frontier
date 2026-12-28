// SPDX-License-Identifier: Apache-2.0
/** Operator-only orchestrator run: read one, or cancel it. Grants no production authority. */
import { createFileRoute } from "@tanstack/react-router";
import { handleCancel, handleGet } from "@/lib/frontier/orchestrator/http";
import { serveOrchestrator } from "@/lib/frontier/orchestrator/runtime.server";

export const Route = createFileRoute("/api/orchestrator/runs/$runId")({
  server: {
    handlers: {
      GET: async ({ params }) => serveOrchestrator((deps) => handleGet(deps, params.runId)),
      DELETE: async ({ params }) => serveOrchestrator((deps) => handleCancel(deps, params.runId)),
    },
  },
});
