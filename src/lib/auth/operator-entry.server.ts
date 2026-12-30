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

function loginFailed() {
  return new Response(null, {
    status: 303,
    headers: { location: "/login?error=1", "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

export async function operatorEntry(request: Request): Promise<Response> {
  const { pathname, origin } = new URL(request.url);
  const route = loginRoute(request.method, pathname);
  const callback = route === "broker" && pathname.startsWith("/api/auth/callback/");
  if (request.method === "GET" && pathname === "/api/auth/error") return loginFailed();
  if (!route) return reply(404);
  try {
    assertSameSiteRequest();
  } catch {
    return reply(403);
  }
  if (request.method === "POST" && request.headers.get("origin") !== origin) return reply(403);
  try {
    const configured = hostedLoginConfigured(authMode, origin, process.env, dbSource,
      pathname === "/api/auth/sign-out" || parseOperatorAllowlist(process.env).length > 0);
    const available = configured && await hasLoginSchema(await getSql());
    if (route === "entry") return reply(200, available);
    if (!available) return callback ? loginFailed() : reply(503);
    const response = await auth.handler(request);
    return callback && response.status >= 400 ? loginFailed() : response;
  } catch {
    return callback ? loginFailed() : reply(503);
  }
}
