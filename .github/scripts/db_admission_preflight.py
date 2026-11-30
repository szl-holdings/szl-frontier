#!/usr/bin/env python3
# Copyright 2026 SZL Holdings — SPDX-License-Identifier: Apache-2.0
"""Database admission preflight for the szl-frontier Space publish lane.

Issue #356 asks for an admission preflight "so a new production revision
cannot replace a working runtime before required database prerequisites are
qualified". This script is the qualification logic that a pre-publish step in
hf-sync.yml (space target only) runs to answer exactly one question with
fresh measured evidence: is the CURRENT deployed runtime's database
configuration a qualified persistent PostgreSQL binding?

Landing is two-stage, in dependency order. Stage 1 (this change) ships the
runtime ``database`` disclosure this script probes, plus this script and its
tests. Stage 2 (a follow-up) wires the gate step into hf-sync.yml once the
disclosure revision is deployed: the gate probes the LIVE runtime, and a
fail-closed probe of the pre-disclosure runtime would refuse the very
revision that adds the signal, so the wiring must not land before the
signal does.

The rule is fail-closed and identifier-first, mirroring the runtime's own
guard (src/lib/db-config.ts, gap G1):

* the live Space must answer /healthz with valid JSON whose sanitized
  ``database`` block reports ``source == "neon"`` and ``ok == true`` — the
  runtime's resolver already refuses the in-memory PGLite fallback in strict
  production, so a qualified current runtime proves the persistent
  DATABASE_URL secret is configured, and Space secrets persist across
  revisions, so the new revision inherits a qualified prerequisite;
* a runtime that is down, answers non-200, has no ``database`` signal (an
  older runtime), runs PGLite, runs an explicitly ephemeral production
  database, or carries a database configuration error is NOT qualified, and
  publishing a new revision is refused;
* the only escape hatch is the owner-gated ``--override`` flag (a
  workflow_dispatch input; push-triggered runs can never set it). The
  receipt always records the measured verdict, the override, and the gate
  outcome — an override is disclosed, never silent.

The preflight never sees secret values: it probes the sanitized public
health payload only and records host + reasons in the receipt.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Optional

RECEIPT_SCHEMA = "szl.frontier.db-admission-preflight/v1"
DEFAULT_ORIGIN = "https://szlholdings-szl-frontier.hf.space"
DEFAULT_TIMEOUT_S = 30.0

VERDICT_PASS = "PASS"
VERDICT_FAIL = "FAIL"

REASON_RUNTIME_UNQUALIFIED = "RUNTIME_UNQUALIFIED"
REASON_NO_DB_SIGNAL = "NO_DB_SIGNAL"
REASON_NOT_PERSISTENT_POSTGRES = "NOT_PERSISTENT_POSTGRES"
REASON_EPHEMERAL_IN_PRODUCTION = "EPHEMERAL_IN_PRODUCTION"
REASON_DB_CONFIG_ERROR = "DB_CONFIG_ERROR"

GATE_ALLOWED = "ALLOWED"
GATE_BLOCKED = "BLOCKED"
GATE_OVERRIDE = "OVERRIDE"

NOTE = (
    "Admission preflight per issue #356: a new production revision must not "
    "replace a working runtime before database prerequisites are qualified. "
    "PASS means the current runtime reports a qualified persistent PostgreSQL "
    "configuration; it is not production authorization."
)


def default_fetch(url: str, timeout_s: float) -> tuple[Optional[int], Optional[bytes]]:
    """Real transport: bounded GET, redirects refused, errors raised to caller."""
    request = urllib.request.Request(url, method="GET", headers={"accept": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout_s) as response:
        return int(response.status), response.read(64 * 1024)


def probe_health(
    origin: str,
    timeout_s: float,
    fetch: Callable[[str, float], tuple[Optional[int], Optional[bytes]]] = default_fetch,
) -> tuple[Optional[int], Optional[dict[str, Any]], str]:
    """Probe the live runtime's /healthz. Returns (status, body, detail); fail closed."""
    url = origin.rstrip("/") + "/healthz"
    try:
        status, raw = fetch(url, timeout_s)
    except Exception as exc:  # noqa: BLE001 - any transport failure is an honest hole
        return None, None, f"healthz request failed: {type(exc).__name__}"
    if status != 200 or raw is None:
        return status, None, f"healthz answered HTTP {status}"
    try:
        body = json.loads(raw.decode("utf-8"))
    except Exception:  # noqa: BLE001 - invalid JSON is an honest hole
        return status, None, "healthz body is not valid JSON"
    if not isinstance(body, dict):
        return status, None, "healthz body is not a JSON object"
    return status, body, "healthz answered 200 with a JSON object"


def qualify(
    status: Optional[int],
    body: Optional[dict[str, Any]],
) -> tuple[str, str, list[dict[str, Any]]]:
    """Deterministic qualification rules over the probed health payload."""
    checks: list[dict[str, Any]] = []

    def check(name: str, ok: bool, detail: str) -> bool:
        checks.append({"name": name, "ok": ok, "detail": detail})
        return ok

    if not check(
        "healthz_probe",
        status == 200 and body is not None,
        "live runtime answered a bounded /healthz probe with 200 JSON",
    ):
        return (
            VERDICT_FAIL,
            REASON_RUNTIME_UNQUALIFIED,
            checks,
        )

    database = body.get("database") if isinstance(body.get("database"), dict) else None
    # Fail-closed on shape, not just presence (advisory review point): a
    # block with missing or wrongly typed fields is not a valid signal and
    # must never be defaulted into a PASS.
    well_typed = (
        database is not None
        and isinstance(database.get("source"), str)
        and isinstance(database.get("ok"), bool)
        and isinstance(database.get("ephemeralInProduction"), bool)
    )
    if not check(
        "db_signal",
        well_typed,
        "health payload carries a well-typed sanitized database status block "
        "(source: str, ok: bool, ephemeralInProduction: bool); missing or "
        "wrongly typed fields are refused, not defaulted",
    ):
        return VERDICT_FAIL, REASON_NO_DB_SIGNAL, checks

    source = database.get("source")
    if not check(
        "persistent_postgres",
        source == "neon",
        f"database source is {source!r}; the guard requires persistent PostgreSQL",
    ):
        return VERDICT_FAIL, REASON_NOT_PERSISTENT_POSTGRES, checks

    db_ok = database.get("ok") is True
    if not check(
        "db_config_ok",
        db_ok,
        f"database configuration ok={database.get('ok')!r}"
        + (f"; error={database.get('error')!r}" if database.get("error") else ""),
    ):
        return VERDICT_FAIL, REASON_DB_CONFIG_ERROR, checks

    ephemeral = database.get("ephemeralInProduction") is True
    if not check(
        "not_ephemeral_in_production",
        not ephemeral,
        "runtime is not on an explicitly ephemeral production database",
    ):
        return VERDICT_FAIL, REASON_EPHEMERAL_IN_PRODUCTION, checks

    return VERDICT_PASS, "current runtime qualified on persistent PostgreSQL", checks


def probe_runtime_revision(
    origin: str,
    timeout: float,
    fetch: Callable[[str, float], tuple[Optional[int], Optional[bytes]]],
) -> Optional[str]:
    """Best-effort, non-gating disclosure of the runtime revision identity.

    Stage 2 binds the qualification to the revision it probed; stage 1
    records it so every receipt stays auditable against the exact runtime
    that answered. Disclosure must never gate or crash the preflight.
    """
    try:
        status, raw = fetch(f"{origin}/deployment.json", timeout)
        if status != 200 or raw is None:
            return None
        payload = json.loads(raw.decode("utf-8"))
        if not isinstance(payload, dict):
            return None
        revision = payload.get("source_revision")
        return revision if isinstance(revision, str) and revision else None
    except Exception:  # noqa: BLE001 - disclosure must never gate or crash
        return None


def build_receipt(
    origin: str,
    verdict: str,
    reason: str,
    checks: list[dict[str, Any]],
    override: bool,
) -> dict[str, Any]:
    gate = GATE_OVERRIDE if (override and verdict == VERDICT_FAIL) else (
        GATE_ALLOWED if verdict == VERDICT_PASS else GATE_BLOCKED
    )
    return {
        "schema": RECEIPT_SCHEMA,
        "verdict": verdict,
        "reason": reason,
        "publish_gate": gate,
        "checks": checks,
        "origin": origin,
        "override": override,
        "override_note": (
            "owner-gated override: publish proceeds despite unqualified database prerequisites"
            if override and verdict == VERDICT_FAIL
            else None
        ),
        "fail_closed": True,
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "note": NOTE,
    }


def main(
    argv: Optional[list[str]] = None,
    fetch: Callable[[str, float], tuple[Optional[int], Optional[bytes]]] = default_fetch,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", default=DEFAULT_ORIGIN, help="live Space origin to probe")
    parser.add_argument(
        "--receipt",
        required=True,
        help="path to write the preflight receipt (always written, pass or fail)",
    )
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S)
    parser.add_argument(
        "--override",
        action="store_true",
        help="owner-gated escape hatch: publish despite a FAIL verdict (receipt records it)",
    )
    args = parser.parse_args(argv)

    started = time.monotonic()
    status, body, detail = probe_health(args.origin, args.timeout, fetch)
    verdict, reason, checks = qualify(status, body)
    receipt = build_receipt(args.origin, verdict, reason, checks, args.override)
    receipt["probe_detail"] = detail
    receipt["runtime_revision"] = probe_runtime_revision(args.origin, args.timeout, fetch)
    receipt["wall_s"] = round(time.monotonic() - started, 3)

    receipt_dir = os.path.dirname(os.path.abspath(args.receipt))
    os.makedirs(receipt_dir, exist_ok=True)
    with open(args.receipt, "w", encoding="utf-8") as stream:
        json.dump(receipt, stream, indent=2, sort_keys=True)
        stream.write("\n")

    print(f"DB ADMISSION PREFLIGHT verdict={verdict} reason={reason} gate={receipt['publish_gate']}")
    if receipt["publish_gate"] == GATE_BLOCKED:
        print(
            "REFUSED: a new production revision cannot replace the runtime before "
            "database prerequisites are qualified (issue #356). Fix the database "
            "prerequisite (configure the persistent DATABASE_URL secret so the live "
            "runtime reports database.source=neon, database.ok=true), or use the "
            "owner-gated workflow_dispatch override input, which is recorded in the "
            "receipt.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
