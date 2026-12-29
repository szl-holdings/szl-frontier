import { createFileRoute } from "@tanstack/react-router";
import { readGitHubHead } from "@/lib/frontier/github-head.server";
import {
  DEPLOYMENT_SOURCE_ORIGIN,
  deploymentSourceRequestUrl,
  fetchDeploymentSourceRevision,
  sourcePayload,
} from "@/lib/frontier/source";

export const Route = createFileRoute("/api/source")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = deploymentSourceRequestUrl(request);
        const [deploymentSourceRevision, githubHead] = await Promise.all([
          fetchDeploymentSourceRevision(url),
          new URL(url).origin === DEPLOYMENT_SOURCE_ORIGIN ? readGitHubHead() : null,
        ]);
        return new Response(
          JSON.stringify(sourcePayload({ deploymentSourceRevision, githubHead })),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-szl-kind": "source-identity",
              "x-szl-production-authorization": "false",
              "x-szl-file-audit-complete": "false",
              "x-szl-reconciled-head-class": "MODELED",
            },
          },
        );
      },
    },
  },
});
