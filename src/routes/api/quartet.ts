import { createFileRoute } from "@tanstack/react-router";
import rawGraph from "../../../quartet/graph.json?raw";
import { buildRevision } from "@/lib/frontier/quartet";
import { serveQuartet } from "@/lib/frontier/quartet-server";

const graph = JSON.parse(rawGraph);

export const Route = createFileRoute("/api/quartet")({
  server: {
    handlers: {
      GET: ({ request }) => {
        const host = request.headers.get("x-forwarded-host")?.split(",")[0].trim() ||
          request.headers.get("host") || new URL(request.url).host;
        const preview = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
        return serveQuartet(graph, buildRevision(), preview);
      },
    },
  },
});
