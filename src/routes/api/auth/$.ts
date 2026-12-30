// SPDX-License-Identifier: Apache-2.0
import { createFileRoute } from "@tanstack/react-router";
import { operatorEntry } from "@/lib/auth/operator-entry.server";

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => operatorEntry(request),
      POST: ({ request }) => operatorEntry(request),
    },
  },
});
