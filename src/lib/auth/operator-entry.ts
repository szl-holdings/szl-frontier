// SPDX-License-Identifier: Apache-2.0
import type { FederationMode } from "./federation.ts";
import { GROK_PROVIDERS } from "./providers.ts";

export const OPERATOR_ENTRY = "/api/auth/operator-entry";

export function loginRoute(method: string, path: string): "entry" | "broker" | null {
  if (method === "GET") {
    if (path === OPERATOR_ENTRY) return "entry";
    if (path === "/api/auth/get-session" ||
        GROK_PROVIDERS.some(p => path === "/api/auth/callback/" + p.providerId)) return "broker";
  }
  if (method === "POST" && (path === "/api/auth/sign-in/social" || path === "/api/auth/sign-out")) {
    return "broker";
  }
  return null;
}

export function hostedLoginConfigured(mode: FederationMode, origin: string,
  env: Record<string, string | undefined>, database: string, hasOperators: boolean): boolean {
  if (mode !== "deployed" || !hasOperators || database !== "neon" ||
      (env.BETTER_AUTH_SECRET?.trim().length ?? 0) < 32) return false;
  try {
    const url = new URL(env.BETTER_AUTH_URL?.trim() ?? "");
    if (url.protocol !== "https:" || url.origin !== origin || url.href !== origin + "/") return false;
    if (env.GROK_AUTH_ISSUER?.trim()) {
      const issuer = new URL(env.GROK_AUTH_ISSUER.trim());
      if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.hash || issuer.search) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Resolve the same quoted relations as the deployed Postgres adapter. Do not
// read any account rows, create tables, or fall back to the preview database.
export async function hasLoginSchema(sql: { query(text: string): Promise<unknown> }): Promise<boolean> {
  try {
    await sql.query(`select u."id",u."name",u."email",u."emailVerified",u."image",u."createdAt",u."updatedAt",
      s."id",s."expiresAt",s."token",s."createdAt",s."updatedAt",s."ipAddress",s."userAgent",s."userId",
      a."id",a."accountId",a."providerId",a."userId",a."accessToken",a."refreshToken",a."idToken",
      a."accessTokenExpiresAt",a."refreshTokenExpiresAt",a."scope",a."password",a."createdAt",a."updatedAt",
      v."id",v."identifier",v."value",v."expiresAt",v."createdAt",v."updatedAt"
      from "user" u, "session" s, "account" a, "verification" v where false`);
    return true;
  } catch {
    return false;
  }
}
