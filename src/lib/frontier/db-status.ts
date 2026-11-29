// Copyright 2026 SZL Holdings — SPDX-License-Identifier: Apache-2.0
/**
 * Sanitized database admission status (issue #356 admission preflight signal).
 *
 * The publish lane needs a pre-publish answer to exactly one question: is the
 * runtime's database configuration a qualified persistent PostgreSQL binding?
 * The runtime's own fail-closed resolver (`resolveDbConfig`) already computes
 * that answer; this module republishes it as a payload that NEVER carries the
 * URL, credentials, or any secret material — only the sanitized source, the
 * sanitized reason the resolver already produces, and the honest error.
 *
 * Doctrine: health is not readiness, readiness is not production
 * authorization, and a qualified database configuration is none of the three.
 */
import { resolveDbConfig } from "../db-config.ts";

export interface DbStatusPayload {
  schema: "szl.frontier.db-status/v1";
  source: "neon" | "pglite";
  ok: boolean;
  ephemeralInProduction: boolean;
  reason: string;
  error: string | null;
  checkedAt: string;
  note: string;
}

/**
 * Pure over the given environment (defaults to the live process environment
 * when available) so the payload is unit-testable offline. The reason and
 * error strings come from `resolveDbConfig`, which never embeds the URL.
 */
export function dbStatusPayload(
  env: Record<string, string | undefined> = typeof process !== "undefined"
    ? (process.env as unknown as Record<string, string | undefined>)
    : {},
): DbStatusPayload {
  const cfg = resolveDbConfig(env);
  return {
    schema: "szl.frontier.db-status/v1",
    source: cfg.source,
    ok: !cfg.error,
    ephemeralInProduction: cfg.ephemeralInProduction === true,
    reason: cfg.reason,
    error: cfg.error ? cfg.error.message : null,
    checkedAt: new Date().toISOString(),
    note: "Sanitized database configuration state; never includes the URL or credentials. A qualified database is not readiness or production authorization.",
  };
}
