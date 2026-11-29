"""Bounded source-retry regression tests; fixtures are not live observations."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from szl_frontier import cli
from szl_frontier.catalog import CatalogLoader
from szl_frontier.domain import FrontierError

from helpers import baseline_release, write_manifest


class _FixturePolicy:
    threshold = 70


class _FlakyEngine:
    """Live assess() stub: transient failures then success, or persistent failure."""

    def __init__(self, catalog, failures_before_success=1, persistent=()):
        self.catalog = catalog
        self.policy = _FixturePolicy()
        self.failures_before_success = failures_before_success
        self.persistent = set(persistent)
        self.assess_calls: dict[str, int] = {}

    def assess(self, release_id, live=False):
        self.assess_calls[release_id] = self.assess_calls.get(release_id, 0) + 1
        if (
            release_id in self.persistent
            or self.assess_calls[release_id] <= self.failures_before_success
        ):
            raise FrontierError("transient upstream outage")
        release = next(item for item in self.catalog.releases if item.id == release_id)
        return SimpleNamespace(
            release=release,
            snapshot=None,
            materiality_score=0,
            evaluation_decision="EVALUATE",
            production_disposition="HOLD",
        )

    def is_new_observation(self, assessment):
        return False

    def notification_fingerprint(self, assessment):
        return "fixture-fingerprint"


class WatchSourceRetryTests(unittest.TestCase):
    def _catalog(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        manifest = write_manifest(
            Path(directory.name) / "manifest.json", releases=[baseline_release()]
        )
        return CatalogLoader(manifest).load()

    def _run_watch(self, engine):
        with tempfile.TemporaryDirectory() as directory:
            manifest = write_manifest(
                Path(directory) / "manifest.json", releases=[baseline_release()]
            )
            output = Path(directory) / "watch-output.json"
            with patch.object(cli, "FrontierEngine", return_value=engine), \
                    patch.object(cli.time, "sleep") as slept:
                code = cli.run(
                    [
                        "--manifest", str(manifest),
                        "watch",
                        "--origin", "python-admission",
                        "--output", str(output),
                        "--require-complete",
                    ]
                )
            report = json.loads(output.read_text(encoding="utf-8"))
        return code, report, slept

    def test_transient_source_failure_is_recovered_by_one_bounded_retry(self):
        engine = _FlakyEngine(self._catalog(), failures_before_success=1)
        code, report, slept = self._run_watch(engine)
        self.assertEqual(code, 0)
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["successfulSources"], report["sourceCount"])
        retried = [row for row in report["sourceResults"] if row["attempts"] == 2]
        self.assertTrue(retried, "at least one source must be recovered by the retry")
        for row in report["sourceResults"]:
            self.assertIn(row["attempts"], (1, 2))
        slept.assert_called()

    def test_persistent_source_failure_fails_closed_after_bounded_retry(self):
        catalog = self._catalog()
        first_id = next(
            item.id for item in catalog.releases if item.origin == "python-admission"
        )
        engine = _FlakyEngine(catalog, persistent=(first_id,))
        code, report, slept = self._run_watch(engine)
        self.assertNotEqual(code, 0)
        self.assertEqual(len(report["errors"]), 1)
        self.assertEqual(report["errors"][0]["id"], first_id)
        self.assertEqual(report["errors"][0]["attempts"], 2)
        failed_row = next(
            row for row in report["sourceResults"] if row["id"] == first_id
        )
        self.assertEqual(failed_row["status"], "error")
        self.assertEqual(failed_row["attempts"], 2)
        self.assertEqual(engine.assess_calls[first_id], 2)
        slept.assert_called()


if __name__ == "__main__":
    unittest.main()
