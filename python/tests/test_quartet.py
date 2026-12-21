import json
import tempfile
import unittest
from pathlib import Path

from szl_frontier.quartet import (
    QuartetGraphError,
    canonical_bytes,
    load_graph,
    receipt,
    validate_graph,
)


GRAPH_PATH = Path(__file__).parents[2] / "quartet" / "graph.json"


class QuartetGraphTests(unittest.TestCase):
    def test_canonical_graph_validates(self):
        graph = load_graph(GRAPH_PATH)
        validate_graph(graph)
        self.assertEqual(graph["schema_version"], "szl.quartet.graph.v1")

    def test_receipt_is_deterministic_and_fail_closed(self):
        graph = load_graph(GRAPH_PATH)
        first = receipt(graph, source_revision="main", actor="quartet")
        second = receipt(graph, source_revision="main", actor="quartet")
        self.assertEqual(first, second)
        self.assertEqual(first["promotion"], "HOLD")
        self.assertRegex(first["payload_sha256"], r"^[0-9a-f]{64}$")

    def test_unknown_edge_is_rejected(self):
        graph = load_graph(GRAPH_PATH)
        graph["edges"].append(["missing", "bchm"])
        with self.assertRaises(QuartetGraphError):
            validate_graph(graph)

    def test_canonical_bytes_are_stable(self):
        graph = load_graph(GRAPH_PATH)
        self.assertEqual(canonical_bytes(graph), canonical_bytes(json.loads(canonical_bytes(graph))))
