"""Offline contract tests for the public, read-only Quartet observer."""

from contextlib import redirect_stdout
from copy import deepcopy
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from szl_frontier import quartet
from szl_frontier import quartet_readback as rb

GRAPH = Path(__file__).parents[2] / "quartet" / "graph.json"
NOW = 1_800_000_000_000
SOURCE, PRIOR, OID, PARENT = [c * 40 for c in "abcd"]


def iso(stamp):
    return datetime.fromtimestamp(stamp / 1000, timezone.utc).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")


def publication(source, oid, parent, run):
    return {
        "schema": "szl.hf-write-receipt/v1", "source_revision": source,
        "target": "space", "repo_type": "space", "repo_id": rb.SPACE,
        "source_repository": rb.REPOSITORY, "verdict": "VERIFIED", "created_oid": oid,
        "hub_oid": oid, "new_commit": True, "parent_oid": parent, "workflow_run": run,
        "runtime": {"stage": "RUNNING", "running_sha": oid, "deployment": rb.deployment(source),
                    "healthz": {"schema": "szl.frontier.health/v1", "status": 200}},
    }


class ReadbackTests(unittest.TestCase):
    def setUp(self):
        self.graph = quartet.load_graph(GRAPH)
        self.current = publication(SOURCE, OID, PARENT, "100")
        self.previous = publication(PRIOR, PARENT, "e" * 40, "99")
        self.info = {"host": f"https://{rb.HOST}", "id": rb.SPACE, "sha": OID,
                     "runtime": {"sha": OID, "stage": "RUNNING"}}
        self.snapshot = {
            "schema": "szl.frontier.quartet/v1", "checkedAt": NOW, "expiresAt": NOW + 120_000,
            "graph": deepcopy(self.graph), "binding": "SOURCE_MATCH", "promotion": "HOLD",
            "productionAuthorization": False, "toolExecution": False,
            "receipt": quartet.receipt(self.graph, source_revision=SOURCE, actor="frontier/quartet"),
        }
        self.ready = {
            "schema": "szl.frontier.readiness/v1", "operationalReady": True, "ready": True,
            "status": "ready", "softwareState": "OPERATIONAL", "operationalBlockers": [],
            "catalogLoaded": True, "engineHydratable": True, "productionDisposition": "HOLD",
            "productionReady": False, "productionAuthorization": False, "checkedAt": iso(NOW),
            "blockers": ["PRODUCTION_HOLD"], "productionBlockers": ["PRODUCTION_HOLD"],
        }
        self.docs = {
            (rb.HUB, rb.INFO): self.info, (rb.HOST, "/deployment.json"): rb.deployment(SOURCE),
            (rb.HOST, "/api/ready"): self.ready, (rb.HOST, "/api/quartet"): self.snapshot,
        }
        for oid, source in ((OID, SOURCE), (PARENT, PRIOR)):
            root = f"/spaces/{rb.SPACE}/raw/{oid}"
            self.docs[rb.HUB, root + "/public/deployment.json"] = rb.deployment(source)
            self.docs[rb.HUB, root + "/quartet/graph.json"] = deepcopy(self.graph)

    def observe(self, fetch=None, clock=lambda: NOW):
        return rb.observe(self.current, self.previous, SOURCE, self.graph,
                          fetch=fetch or (lambda h, p: self.docs[h, p]), clock=clock)

    def test_two_pinned_revisions_confer_no_authority(self):
        self.ready["checkedAt"] = iso(NOW - 700)
        result = self.observe()
        self.assertEqual(result["verdict"], "OBSERVED")
        self.assertEqual(result["expiresAt"], NOW + 119_300)
        self.assertEqual(result["rollbackTarget"]["spaceRevision"], PARENT)
        self.assertEqual(result["sourceRevision"], SOURCE)
        self.assertEqual(len(result["reads"]), 10)
        self.assertEqual(set(result["reads"]), {f"https://{h}{p}" for h, p in self.docs})
        self.assertEqual(result["promotion"], "HOLD")
        for k in ("rollbackExercised", "productionAuthorization", "toolExecution"):
            self.assertIs(result[k], False)

    def test_untrusted_publications_stop_before_network(self):
        for target, key, bad in [
            (self.current, "source_revision", PRIOR), (self.current, "created_oid", "../main"),
            (self.current, "hub_oid", SOURCE), (self.current, "parent_oid", OID),
            (self.current, "new_commit", 1), (self.previous, "workflow_run", "100"),
            (self.previous, "verdict", "FAILED"), (self.previous, "repo_id", "other"),
            (self.previous["runtime"], "running_sha", OID),
            (self.current["runtime"], "deployment", rb.deployment(PRIOR)),
            (self.current["runtime"], "stage", "BUILDING"),
        ]:
            fetch = Mock()
            with self.subTest(key=key), patch.dict(target, {key: bad}), self.assertRaises(ValueError):
                self.observe(fetch=fetch)
            fetch.assert_not_called()

    def test_reject_each_drift_independently(self):
        for doc, key, value in [
            (self.info, "sha", PARENT), (self.info, "host", "other"),
            (self.info["runtime"], "sha", None), (self.info["runtime"], "stage", "PAUSED"),
            (self.snapshot, "toolExecution", 0), (self.snapshot, "productionAuthorization", True),
            (self.snapshot, "binding", "UNBOUND"), (self.snapshot, "added", "unexpected"),
            (self.snapshot["graph"], "title", "changed"),
            (self.snapshot["receipt"], "actor", "other"), (self.snapshot["receipt"], "gates", []),
            (self.snapshot["receipt"], "source_revision", PRIOR),
            (self.snapshot["receipt"], "payload_sha256", "0" * 64),
            (self.ready, "ready", 1), (self.ready, "productionAuthorization", 0),
            (self.ready, "operationalBlockers", ["STALE"]), (self.ready, "productionReady", True),
            (self.ready, "productionDisposition", "GO"), (self.ready, "checkedAt", "2026-04-01"),
        ]:
            with self.subTest(key=key), patch.dict(doc, {key: value}), self.assertRaises(ValueError):
                self.observe()
        for pair in self.docs:
            with self.subTest(url=pair), patch.dict(self.docs, {pair: {}}), self.assertRaises(ValueError):
                self.observe()

    def test_strict_expiry_and_inclusive_future_skew(self):
        for age, ok in [(119_999, True), (120_000, False), (-5000, True), (-5001, False)]:
            checked = NOW - age
            for doc, fields in [(self.snapshot, {"checkedAt": checked, "expiresAt": checked + 120_000}),
                                (self.ready, {"checkedAt": iso(checked)})]:
                with self.subTest(age=age, fields=fields), patch.dict(doc, fields):
                    if ok:
                        self.assertEqual(self.observe()["verdict"], "OBSERVED")
                    else:
                        with self.assertRaises(ValueError):
                            self.observe()
        for fields in [{"expiresAt": NOW + 120_001}, {"checkedAt": float(NOW)}, {"checkedAt": True}]:
            with patch.dict(self.snapshot, fields), self.assertRaises(ValueError):
                self.observe()

    def test_final_read_rechecks_expiry_and_clock(self):
        self.snapshot.update(checkedAt=NOW - 119_999, expiresAt=NOW + 1)
        for end in (NOW - 1, NOW + 1, NOW + 120_000):
            with self.subTest(end=end), self.assertRaises(ValueError):
                self.observe(clock=Mock(side_effect=[NOW] * 11 + [end]))

    def test_pins_change_only_on_second_read(self):
        for target in (rb.INFO, "/deployment.json"):
            seen = []

            def fetch(host, path):
                if path == target:
                    seen.append(path)
                    if len(seen) == 2:
                        return {"sha": PARENT}
                return self.docs[host, path]

            with self.subTest(path=target), self.assertRaises(ValueError):
                self.observe(fetch)
            self.assertEqual(len(seen), 2)

    def test_interrupted_attempt_has_no_cached_success(self):
        def interrupt(host, path):
            if path == "/api/quartet":
                raise TimeoutError
            return self.docs[host, path]

        with self.assertRaises(TimeoutError):
            self.observe(interrupt)
        with patch.dict(self.info, {"sha": PARENT}), self.assertRaises(ValueError):
            self.observe()
        self.assertEqual(self.observe()["verdict"], "OBSERVED")

    def test_future_skew_at_arrival_cannot_be_hidden_by_later_delay(self):
        for doc, fields in [(self.ready, {"checkedAt": iso(NOW + 30_000)}),
                            (self.snapshot, {"checkedAt": NOW + 30_000, "expiresAt": NOW + 150_000})]:
            times = [NOW] * 9 + [NOW + 30_000] * 3
            with patch.dict(doc, fields), self.assertRaises(ValueError):
                self.observe(clock=Mock(side_effect=times))

    def test_elapsed_deadline_is_independent_of_wall_time(self):
        with patch.object(rb.time, "monotonic", side_effect=[0, rb.DEADLINE_SECONDS]):
            with self.assertRaisesRegex(ValueError, "read window"):
                self.observe()

    def test_corrupt_or_ambiguous_documents_are_rejected(self):
        for raw in (b"", b"[]", b'{"outer":{"x":1,"x":2}}', b'{"x":NaN}', b'{"x":1',
                    b"[" * 20 + b"]" * 20, b" " * rb.MAX_BYTES + b"{}"):
            with self.subTest(size=len(raw)), self.assertRaises(ValueError):
                rb.decode(raw)

    def test_failure_output_has_no_partial_evidence_or_raw_exception(self):
        for exc in (TimeoutError("private data"), ValueError("private data")):
            output = io.StringIO()
            with patch.object(rb, "read_publication", side_effect=exc), redirect_stdout(output):
                code = rb.main(["--source-revision", SOURCE, "--publication", "current.json",
                                "--previous-publication", "previous.json", "--graph", str(GRAPH)])
            self.assertEqual(code, 1)
            self.assertNotIn("private data", output.getvalue())
            result = json.loads(output.getvalue())
            self.assertEqual(result["verdict"], "HOLD")
            self.assertIs(result["productionAuthorization"], False)
            self.assertFalse({"reads", "expiresAt", "rollbackTarget", "operationalReady"} & result.keys())


class TransportTests(unittest.TestCase):
    def request(self, host, path, headers, status=200):
        with patch.object(rb.http.client, "HTTPSConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = status
            response.getheader.side_effect = headers.get
            response.read.return_value = b"{}"
            try:
                return rb.get(host, path)
            finally:
                connection.return_value.close.assert_called_once()
                connection.return_value.request.assert_called_once_with(
                    "GET", path, headers={"Cache-Control": "no-cache", "Accept-Encoding": "identity"})

    def test_redirect_truncation_and_missing_policy_fail_closed(self):
        headers = {"Content-Type": "application/json", "Content-Length": "2",
                   "Cache-Control": "no-store", "X-SZL-Kind": "quartet",
                   "X-SZL-Production-Authorization": "false"}
        self.assertEqual(self.request(rb.HOST, "/api/quartet", headers), {})
        for status, changes in [(302, {}), (200, {"Content-Length": "9"}),
                                (200, {"Content-Type": "text/html"}),
                                (200, {"X-SZL-Production-Authorization": None}),
                                (200, {"Cache-Control": "public"}), (200, {"X-SZL-Kind": "other"})]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.request(rb.HOST, "/api/quartet", headers | changes, status)

    def test_raw_blob_must_include_the_requested_commit(self):
        path = f"/spaces/{rb.SPACE}/raw/{OID}/quartet/graph.json"
        for wrong in (None, PARENT):
            with self.assertRaises(ValueError):
                self.request(rb.HUB, path, {"Content-Type": "text/plain", "X-Repo-Commit": wrong})
        self.assertEqual(self.request(rb.HUB, path, {"Content-Type": "text/plain",
                                                      "X-Repo-Commit": OID}), {})
