import { checkedGraph, snapshot } from "./quartet.ts";
import { DEPLOYMENT_SOURCE_ORIGIN, fetchDeploymentSourceRevision } from "./source.ts";

export async function serveQuartet(
  graph: unknown,
  revision: string | null,
  preview: boolean,
  readSource = fetchDeploymentSourceRevision,
): Promise<Response> {
  const headers = {
    "cache-control": "no-store",
    "x-szl-kind": "quartet",
    "x-szl-production-authorization": "false",
  };
  try {
    const checked = await checkedGraph(graph);
    if (revision === null ? !preview :
      !/^[0-9a-f]{40}$/.test(revision) || await readSource(DEPLOYMENT_SOURCE_ORIGIN) !== revision
    ) throw new Error("Unbound graph");
    return Response.json(snapshot(checked, revision, Date.now()), { headers });
  } catch {
    return Response.json(
      { error: "QUARTET_UNAVAILABLE", promotion: "HOLD", productionAuthorization: false },
      { status: 503, headers },
    );
  }
}
