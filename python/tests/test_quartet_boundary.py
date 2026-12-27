"""Synthetic boundary tests; original reviewed graph is unchanged."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from szl_frontier import quartet


GRAPH_PATH = Path(__file__).parents[2] / "quartet" / "graph.json"


class QuartetBoundaryTests(unittest.TestCase):
    def graph(self):
        return quartet.load_graph(GRAPH_PATH)

    def load(self, raw):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "candidate.json"
            path.write_bytes(raw)
            return quartet.load_graph(path)

    def reject_file(self, raw, reason):
        with self.assertRaisesRegex(quartet.QuartetGraphError, reason):
            self.load(raw)

    def reject_graph(self, graph, reason):
        with self.assertRaisesRegex(quartet.QuartetGraphError, reason):
            quartet.validate_graph(graph)

    def test_legacy_hash_and_receipt_stay_identical(self):
        g = self.graph()
        data = quartet.canonical_bytes(g)
        self.assertEqual(hashlib.sha256(data).hexdigest(),
                         "4faf100da42a01e2b28621fb8d01b83cfa6777884cd8bae01d79078b7eaf8d90")
        # Formatting/JSON object insertion order are incidental.
        variant = json.dumps(g, sort_keys=True, indent=4).encode()
        self.assertEqual(data, quartet.canonical_bytes(self.load(variant)))
        r = quartet.receipt(g, source_revision="a" * 40, actor="synthetic-review")
        self.assertEqual(r["promotion"], "HOLD")
        self.assertEqual(r["payload_sha256"], quartet.GRAPH_SHA256)

    def test_list_order_is_not_silently_normalized(self):
        g = self.graph()
        original = quartet.canonical_bytes(g)
        g["edges"].reverse()
        quartet.validate_graph(g)
        self.assertNotEqual(quartet.canonical_bytes(g), original)
        with self.assertRaisesRegex(quartet.QuartetGraphError, "differs from reviewed graph"):
            quartet.receipt(g, source_revision="a" * 40, actor="synthetic-review")

    def test_unavailable_graph_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            for path in ("\x00", Path("graph\x00.json"), Path(tmp) / "missing.json"):
                with self.subTest(path=path), self.assertRaisesRegex(
                    quartet.QuartetGraphError, "^graph file unavailable$"
                ):
                    quartet.load_graph(path)

    def test_invalid_utf8_and_truncation(self):
        self.reject_file(b"\xff", "malformed")
        self.reject_file(b'{"schema_version":', "malformed")

    def test_duplicate_outer_and_inner_keys(self):
        raw = GRAPH_PATH.read_bytes()
        self.reject_file(b'{"t\\u0069tle":"spoof",' + raw[1:], "duplicate JSON field")
        inner = raw.replace(b'"id": "navigator"', b'"id":"spoof","i\\u0064": "navigator"', 1)
        self.assertNotEqual(raw, inner)
        self.reject_file(inner, "duplicate JSON field")

    def test_nonfinite_constants(self):
        raw = GRAPH_PATH.read_bytes()
        self.reject_file(b'{"extra":NaN,' + raw[1:], "non-finite")
        self.reject_file(b'{"extra":Infinity,' + raw[1:], "non-finite")

    def test_depth_limit(self):
        self.reject_file(b'[' * (quartet.MAX_GRAPH_DEPTH + 1) + b'0' +
                         b']' * (quartet.MAX_GRAPH_DEPTH + 1), "excessively nested")
        g = self.graph()
        g["title"] = 'quoted delimiters: ' + '[{' * 100 + '"\\' + '}]' * 100
        self.assertEqual(self.load(json.dumps(g).encode()), g)

    def test_file_byte_limit(self):
        self.reject_file(b' ' * (quartet.MAX_GRAPH_BYTES + 1), "size exceeded")
        self.reject_file(b'', "size exceeded")
        # At the byte limit an otherwise valid document and whitespace are valid.
        raw = GRAPH_PATH.read_bytes()
        padded = raw + b' ' * (quartet.MAX_GRAPH_BYTES - len(raw))
        self.assertEqual(self.load(padded), self.graph())

    def test_node_and_edge_count_bounds_before_iteration(self):
        g = self.graph()
        g["nodes"] = [None] * (quartet.MAX_GRAPH_NODES + 1)
        self.reject_graph(g, "excessive nodes")
        g = self.graph()
        g["edges"] = [None] * (quartet.MAX_GRAPH_EDGES + 1)
        self.reject_graph(g, "excessive edges")
        g = self.graph()
        with patch.object(quartet, "MAX_GRAPH_NODES", len(g["nodes"])), patch.object(
            quartet, "MAX_GRAPH_EDGES", len(g["edges"])
        ):
            quartet.validate_graph(g)

    def test_duplicate_vertex_and_edge(self):
        g = self.graph()
        g["nodes"].append(g["nodes"][0].copy())
        self.reject_graph(g, "duplicate nodes id")
        g = self.graph()
        g["edges"].append(g["edges"][0][:])
        self.reject_graph(g, "duplicate edge")

    def test_dangling_self_loop_cycle(self):
        g = self.graph()
        g["edges"].append(["not_present", "bchm"])
        self.reject_graph(g, "unknown")
        g = self.graph()
        g["edges"].append(["bchm", "bchm"])
        self.reject_graph(g, "self-loop")
        g = self.graph()
        g["edges"].append(["bchm", "section_extension"])
        self.reject_graph(g, "cyclic")

    def test_closed_schema_at_each_object(self):
        for change, where in (
            (lambda g: g.update(extra="unbound"), "graph"),
            (lambda g: g["authority"].update(extra="unbound"), "authority"),
            (lambda g: g["nodes"][0].update(extra="unbound"), "nodes"),
            (lambda g: g["quartet"][0].update(extra="unbound"), "quartet"),
        ):
            g = self.graph()
            change(g)
            with self.subTest(where=where):
                self.reject_graph(g, f"invalid {where} fields")

    def test_schema_status_kind(self):
        g = self.graph()
        g["schema_version"] = "unreviewed/v2"
        self.reject_graph(g, "unsupported")
        g = self.graph()
        g["nodes"][0]["status"] = "verified"
        self.reject_graph(g, "invalid proposal status")
        g = self.graph()
        g["nodes"][0]["kind"] = "unknown"
        self.reject_graph(g, "invalid proposal kind")

    def test_unicode_and_text_budget(self):
        g = self.graph()
        g["title"] = "\ud800"
        self.reject_graph(g, "Unicode")
        g = self.graph()
        g["title"] = " " * (quartet.MAX_TEXT_BYTES + 1)
        self.reject_graph(g, "invalid title text")
        g = self.graph()
        g["title"] = "☕" * 1000
        self.reject_graph(g, "invalid title text")
        g = self.graph()
        g["title"] = "Mérida"
        quartet.validate_graph(g)
        with patch.object(quartet, "MAX_GRAPH_BYTES", 100):
            self.reject_graph(g, "budget")

    def test_direct_invalid_type_is_not_coerced(self):
        g = self.graph()
        g["title"] = float("nan")
        self.reject_graph(g, "title text")
        g = self.graph()
        g["promotion_gates"][0] = []
        self.reject_graph(g, "promotion gate text")
        g = self.graph()
        g["edges"][0] = [1, "bchm"]
        self.reject_graph(g, "invalid vertex id")
        g = self.graph()
        g["nodes"][0]["id"] = "bad id"
        self.reject_graph(g, "invalid vertex id")

    def test_actor_source_still_independent(self):
        g = self.graph()
        r = quartet.receipt(g, source_revision="a" * 40, actor="synthetic-review")
        with self.assertRaises(quartet.QuartetGraphError):
            quartet.replay(g, {**r, "promotion": "GO"}, source_revision="a" * 40,
                           actor="synthetic-review")


if __name__ == "__main__":
    unittest.main()
