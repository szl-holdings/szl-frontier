import { checkedGraph, snapshot } from "./quartet.ts";
import { DEPLOYMENT_SOURCE_ORIGIN, fetchDeploymentSourceRevision } from "./source.ts";

function quartetHeaders() {
  return {
    "cache-control": "no-store",
    "x-szl-kind": "quartet",
    "x-szl-production-authorization": "false",
    "x-szl-promotion": "HOLD",
    "x-szl-tool-execution": "false",
    "x-szl-trace-id": crypto.randomUUID(),
  };
}

export async function serveQuartet(
  graph: unknown,
  revision: string | null,
  preview: boolean,
  readSource = fetchDeploymentSourceRevision,
): Promise<Response> {
  const headers = quartetHeaders();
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

/** Reject actions before inspecting any request data beyond the method. */
export async function handleQuartetRequest(
  request: Request,
  graph: unknown,
  buildRevision: () => string | null,
  readSource = fetchDeploymentSourceRevision,
): Promise<Response> {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") {
    return Response.json(
      {
        error: "QUARTET_READ_ONLY",
        promotion: "HOLD",
        productionAuthorization: false,
        toolExecution: false,
      },
      { status: 405, headers: { ...quartetHeaders(), allow: "GET, HEAD" } },
    );
  }

  const host = request.headers.get("x-forwarded-host")?.split(",")[0].trim() ||
    request.headers.get("host") || new URL(request.url).host;
  const preview = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const response = await serveQuartet(graph, buildRevision(), preview, readSource);
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
