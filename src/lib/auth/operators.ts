/** Orchestrator operator allow-list. Empty or unset means nobody may start a run. */

export const OPERATORS_ENV = "SZL_ORCHESTRATOR_OPERATORS";

export function parseOperatorAllowlist(env: Record<string, string | undefined>): string[] {
  return (env[OPERATORS_ENV] ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.includes("@"));
}

export function isOperator(email: string | null, allowlist: string[]): boolean {
  const normalized = email?.trim().toLowerCase();
  if (!normalized) return false;
  return allowlist.includes(normalized);
}
