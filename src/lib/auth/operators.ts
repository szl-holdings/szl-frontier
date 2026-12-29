// SPDX-License-Identifier: Apache-2.0
/** A verified application session must match a configured ID and email pair. */
export const OPERATORS_ENV = "SZL_ORCHESTRATOR_OPERATORS";
export const BINDINGS_ENV = "SZL_ORCHESTRATOR_OPERATOR_BINDINGS";
export type OperatorBinding = { id: string; email: string };

function normalizedEmail(email: unknown): string {
  if (typeof email !== "string") return "";
  const value = email.trim().toLowerCase();
  return /^[^\s@,]+@[^\s@,]+$/.test(value) ? value : "";
}

export function parseOperatorAllowlist(env: Record<string, string | undefined>): OperatorBinding[] {
  const emails = new Set((env[OPERATORS_ENV] ?? "").split(",").map(normalizedEmail).filter(Boolean));
  if (!emails.size || !env[BINDINGS_ENV]) return [];
  let bindings: unknown;
  try {
    bindings = JSON.parse(env[BINDINGS_ENV]);
  } catch {
    return [];
  }
  if (!Array.isArray(bindings)) return [];
  const seenIds = new Set<string>();
  const seenEmails = new Set<string>();
  const result: OperatorBinding[] = [];
  for (const entry of bindings) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const { id, email: rawEmail, ...extra } = entry;
    const email = normalizedEmail(rawEmail);
    if (Object.keys(extra).length || typeof id !== "string" || !id || id !== id.trim() ||
        id === "dev-user" || !email || seenIds.has(id) || seenEmails.has(email)) return [];
    seenIds.add(id);
    seenEmails.add(email);
    if (emails.has(email)) result.push({ id, email });
  }
  return result;
}

export function isOperator(
  user: { id: string; email: string | null },
  allowlist: readonly OperatorBinding[],
): boolean {
  const email = normalizedEmail(user.email);
  return Boolean(email && user.id && user.id !== "dev-user" &&
    allowlist.some((entry) => entry.id === user.id && entry.email === email));
}
