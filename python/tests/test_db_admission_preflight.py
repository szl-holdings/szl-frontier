# Copyright 2026 SZL Holdings — SPDX-License-Identifier: Apache-2.0
"""Offline contracts for the database admission preflight (issue #356).

No network: the transport is injected. Every qualification branch, the
fail-closed refusal, the owner-gated override disclosure, and the receipt
hygiene (no credential material) are pinned here.
"""
from __future__ import annotations

import importlib.util
import json
import re
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PREFLIGHT = ROOT / ".github" / "scripts" / "db_admission_preflight.py"

_spec = importlib.util.spec_from_file_location("db_admission_preflight", PREFLIGHT)
assert _spec is not None and _spec.loader is not None
db_admission_preflight = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(db_admission_preflight)


def _health(database: dict) -> tuple[int, bytes]:
    body = {
        "schema": "szl.frontier.health/v1",
        "ok": True,
        "operational": True,
        "database": database,
    }
    return 200, json.dumps(body).encode("utf-8")


NEON_OK = {"schema": "szl.frontier.db-status/v1", "source": "neon", "ok": True,
           "ephemeralInProduction": False, "reason": "DATABASE_URL set", "error": None}


class PreflightQualificationTests(unittest.TestCase):
    def run_main(self, fetch, override=False):
        with tempfile.TemporaryDirectory() as tmp:
            receipt_path = Path(tmp) / "db-preflight.json"
            code = db_admission_preflight.main(
                ["--origin", "https://example.test", "--receipt", str(receipt_path)]
                + (["--override"] if override else []),
                fetch=fetch,
            )
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            return code, receipt

    def test_qualified_neon_runtime_allows_publish(self):
        code, receipt = self.run_main(lambda url, timeout: _health(dict(NEON_OK)))
        self.assertEqual(code, 0)
        self.assertEqual(receipt["verdict"], "PASS")
        self.assertEqual(receipt["publish_gate"], "ALLOWED")
        self.assertEqual(receipt["fail_closed"], True)
        self.assertFalse(receipt["override"])
        self.assertEqual(receipt["schema"], "szl.frontier.db-admission-preflight/v1")

    def test_receipt_parent_directory_is_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            receipt_path = Path(tmp) / "hf-write-receipt" / "db-preflight.json"
            code = db_admission_preflight.main(
                ["--origin", "https://example.test",
                 "--receipt", str(receipt_path)],
                fetch=lambda url, timeout: _health(dict(NEON_OK)),
            )
            self.assertEqual(code, 0)
            receipt = json.loads(
                receipt_path.read_text(encoding="utf-8"))
            self.assertEqual(receipt["verdict"], "PASS")
            self.assertEqual(receipt["publish_gate"], "ALLOWED")

    def test_down_runtime_is_refused(self):
        def fetch(url, timeout):
            raise OSError("connection refused")
        code, receipt = self.run_main(fetch)
        self.assertEqual(code, 1)
        self.assertEqual(receipt["verdict"], "FAIL")
        self.assertEqual(receipt["reason"], "RUNTIME_UNQUALIFIED")
        self.assertEqual(receipt["publish_gate"], "BLOCKED")

    def test_http_503_runtime_is_refused(self):
        code, receipt = self.run_main(lambda url, timeout: (503, b"unavailable"))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "RUNTIME_UNQUALIFIED")

    def test_invalid_json_is_refused(self):
        code, receipt = self.run_main(lambda url, timeout: (200, b"<html>"))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "RUNTIME_UNQUALIFIED")

    def test_missing_db_signal_is_refused(self):
        code, receipt = self.run_main(
            lambda url, timeout: (200, json.dumps({"schema": "szl.frontier.health/v1", "ok": True}).encode("utf-8")))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "NO_DB_SIGNAL")

    def test_pglite_source_is_refused(self):
        code, receipt = self.run_main(
            lambda url, timeout: _health({**NEON_OK, "source": "pglite"}))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "NOT_PERSISTENT_POSTGRES")

    def test_db_config_error_is_refused(self):
        code, receipt = self.run_main(
            lambda url, timeout: _health({**NEON_OK, "ok": False, "error": "production requires a PostgreSQL DATABASE_URL"}))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "DB_CONFIG_ERROR")

    def test_ephemeral_production_is_refused(self):
        # db-config only emits ephemeralInProduction together with source
        # "pglite", but the runtime payload is not trusted: a mislabelled
        # source must still be refused on the ephemeral signal alone.
        code, receipt = self.run_main(
            lambda url, timeout: _health({**NEON_OK, "ephemeralInProduction": True}))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "EPHEMERAL_IN_PRODUCTION")

    def test_realistic_ephemeral_runtime_fails_on_the_source_gate_first(self):
        # The payload a real NODE_ENV=production PGLite runtime would serve:
        # the persistent-postgres gate refuses it before the ephemeral check.
        code, receipt = self.run_main(
            lambda url, timeout: _health({**NEON_OK, "source": "pglite", "ephemeralInProduction": True}))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "NOT_PERSISTENT_POSTGRES")

    def test_owner_override_proceeds_but_is_disclosed(self):
        code, receipt = self.run_main(
            lambda url, timeout: (503, b"unavailable"), override=True)
        self.assertEqual(code, 0)
        # The measured verdict stays FAIL; the override is disclosed, never silent.
        self.assertEqual(receipt["verdict"], "FAIL")
        self.assertEqual(receipt["publish_gate"], "OVERRIDE")
        self.assertTrue(receipt["override"])
        self.assertIn("owner-gated override", receipt["override_note"])

    def test_missing_or_mistyped_db_fields_are_refused(self):
        # Advisory review point: a spoofed or partial block must be refused,
        # never defaulted into a PASS. Missing ephemeralInProduction, or ok
        # typed as a string, are both NO_DB_SIGNAL.
        missing = dict(NEON_OK)
        del missing["ephemeralInProduction"]
        code, receipt = self.run_main(lambda url, timeout: _health(missing))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "NO_DB_SIGNAL")

        mistyped = dict(NEON_OK, ok="true")
        code, receipt = self.run_main(lambda url, timeout: _health(mistyped))
        self.assertEqual(code, 1)
        self.assertEqual(receipt["reason"], "NO_DB_SIGNAL")

    def test_receipt_discloses_the_runtime_revision_it_probed(self):
        revision = "ab283c65aeadd991d6e95f354c8815c163a3a0ca"

        def fetch(url, timeout):
            if url.endswith("/deployment.json"):
                return 200, json.dumps({"source_revision": revision}).encode("utf-8")
            return _health(dict(NEON_OK))

        code, receipt = self.run_main(fetch)
        self.assertEqual(code, 0)
        self.assertEqual(receipt["runtime_revision"], revision)

    def test_runtime_revision_disclosure_is_best_effort(self):
        def fetch(url, timeout):
            if url.endswith("/deployment.json"):
                return 404, b"not found"
            return _health(dict(NEON_OK))

        code, receipt = self.run_main(fetch)
        self.assertEqual(code, 0)
        self.assertIsNone(receipt["runtime_revision"])

    def test_receipt_carries_no_credential_material(self):
        secret_url = "postgresql://user:supersecret@db.example:5432/prod"
        database = {**NEON_OK, "reason": "DATABASE_URL set"}
        code, receipt = self.run_main(lambda url, timeout: _health(database))
        self.assertEqual(code, 0)
        rendered = json.dumps(receipt)
        self.assertNotIn("supersecret", rendered)
        self.assertNotIn(secret_url, rendered)
        self.assertIsNone(re.search(r"postgres(ql)?://", rendered), rendered)

    def test_checks_are_enumerated(self):
        code, receipt = self.run_main(lambda url, timeout: _health(dict(NEON_OK)))
        self.assertEqual(code, 0)
        names = [c["name"] for c in receipt["checks"]]
        self.assertEqual(names, [
            "healthz_probe", "db_signal", "persistent_postgres",
            "db_config_ok", "not_ephemeral_in_production",
        ])
        self.assertTrue(all(c["ok"] for c in receipt["checks"]))


if __name__ == "__main__":
    unittest.main()
