import { createFileRoute } from "@tanstack/react-router";
import rawGraph from "../../../quartet/graph.json?raw";
import { buildRevision } from "@/lib/frontier/quartet";
import { handleQuartetRequest } from "@/lib/frontier/quartet-server";

const graph = JSON.parse(rawGraph);

function handle({ request }: { request: Request }) {
  return handleQuartetRequest(request, graph, buildRevision);
}

export const Route = createFileRoute("/api/quartet")({
  server: {
    handlers: {
      GET: handle,
      HEAD: handle,
      POST: handle,
      PUT: handle,
      PATCH: handle,
      DELETE: handle,
      OPTIONS: handle,
      ANY: handle,
    },
  },
});
