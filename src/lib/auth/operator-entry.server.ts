// SPDX-License-Identifier: Apache-2.0
import { dbSource, getSql } from "@/lib/db";
import { assertSameSiteRequest } from "./isolation.server";
import { auth, authMode } from "./server";
import { parseOperatorAllowlist } from "./operators";
import { hasLoginSchema, hostedLoginConfigured, loginRoute } from "./operator-entry";

function reply(status: number, available = false) {
  return Response.json({ available, authority: "NONE", productionAuthorization: false }, {
    status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

export async function operatorEntry(request: Request): Promise<Response> {
  const { pathname, origin } = new URL(request.url);
  const route = loginRoute(request.method, pathname);
  if (!route) return reply(404);
  try {
    assertSameSiteRequest();
  } catch {
    return reply(403);
  }
  if (request.method === "POST" && request.headers.get("origin") !== origin) return reply(403);
  try {
    const configured = hostedLoginConfigured(authMode, origin, process.env, dbSource,
      parseOperatorAllowlist(process.env).length > 0);
    const available = configured && await hasLoginSchema(await getSql());
    if (route === "entry") return reply(200, available);
    if (!available) return reply(503);
    return await auth.handler(request);
  } catch {
    return reply(503);
  }
}
