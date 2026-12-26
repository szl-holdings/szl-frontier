"""Exercise real v1 graph limits and independent replay inputs."""

import copy
import json
import tempfile
import unittest
from itertools import islice, product
from pathlib import Path
from unittest.mock import patch

from szl_frontier import quartet


GRAPH_PATH = Path(__file__).parents[2] / "quartet" / "graph.json"


class QuartetLimitsTests(unittest.TestCase):
    def setUp(self):
        self.graph = quartet.load_graph(GRAPH_PATH)

    def test_canonical_size_includes_the_last_newline(self):
        raw = quartet.canonical_bytes(self.graph)
        self.assertTrue(raw.endswith(b"\n"))
        with patch.object(quartet, "MAX_GRAPH_BYTES", len(raw)):
            self.assertEqual(quartet.canonical_bytes(self.graph), raw)
        with patch.object(quartet, "MAX_GRAPH_BYTES", len(raw) - 1):
            with self.assertRaisesRegex(quartet.QuartetGraphError, "canonical graph size exceeded"):
                quartet.canonical_bytes(self.graph)

    def test_missing_file_is_a_graph_error(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(quartet.QuartetGraphError, "graph file unavailable"):
                quartet.load_graph(Path(directory) / "missing.json")

    def test_real_node_and_edge_limits_on_a_connected_dag(self):
        # No patched constants. Keep every added vertex on a path to the gate.
        graph = self.graph
        size = quartet.MAX_GRAPH_NODES - len(graph["nodes"])
        ids = [f"n{i}" for i in range(size)]
        graph["nodes"].extend(dict(graph["nodes"][0], id=name, label=name) for name in ids)
        graph["edges"].extend([name, "receipt_gate"] for name in ids)
        remaining = quartet.MAX_GRAPH_EDGES - len(graph["edges"])
        graph["edges"].extend(
            [role["id"], target]
            for target, role in islice(product(ids, graph["quartet"]), remaining)
        )
        self.assertEqual(len(graph["nodes"]), 1024)
        self.assertEqual(len(graph["edges"]), 4096)
        self.assertLess(len(quartet.canonical_bytes(graph)), quartet.MAX_GRAPH_BYTES)
        with self.assertRaisesRegex(quartet.QuartetGraphError, "differs from reviewed graph"):
            quartet.receipt(graph, source_revision="a" * 40, actor="test")
        graph["edges"].append([ids[0], ids[-1]])
        with self.assertRaisesRegex(quartet.QuartetGraphError, "excessive edges"):
            quartet.validate_graph(graph)
        graph["edges"].pop()
        # Replace a redundant role edge, so only the node count exceeds its limit.
        graph["nodes"].append(dict(graph["nodes"][0], id="overflow"))
        graph["edges"][-1] = ["overflow", "receipt_gate"]
        with self.assertRaisesRegex(quartet.QuartetGraphError, "excessive nodes"):
            quartet.validate_graph(graph)

    def test_identifier_limit_applies_to_both_vertex_and_endpoint(self):
        for length in (128, 129):
            with self.subTest(length=length):
                graph = copy.deepcopy(self.graph)
                name = "x" * length
                graph["nodes"].append(dict(graph["nodes"][0], id=name))
                graph["edges"].append([name, "receipt_gate"])
                if length == 128:
                    quartet.validate_graph(graph)
                else:
                    with self.assertRaisesRegex(quartet.QuartetGraphError, "vertex id"):
                        quartet.validate_graph(graph)

    def test_multibyte_text_limit_and_canonical_escaping(self):
        graph = self.graph
        graph["title"] = "é" * 1024
        self.assertEqual(json.loads(quartet.canonical_bytes(graph)), graph)
        graph["title"] += "x"
        with self.assertRaisesRegex(quartet.QuartetGraphError, "title text"):
            quartet.validate_graph(graph)
        # Escaped control characters can exceed the serialized limit while
        # the aggregate unescaped text budget still passes.
        graph["title"] = "Synthetic"
        label = "\x00" * quartet.MAX_TEXT_BYTES
        for i in range(24):
            name = f"n{i}"
            graph["nodes"].append(dict(graph["nodes"][0], id=name, label=label))
            graph["edges"].append([name, "receipt_gate"])
        quartet.validate_graph(graph)
        with self.assertRaisesRegex(quartet.QuartetGraphError, "canonical graph size"):
            quartet.canonical_bytes(graph)

    def test_receipt_replay_uses_independent_actor_and_revision(self):
        graph = self.graph
        inputs = dict(source_revision="a" * 40, actor="frontier/quartet")
        proof = quartet.receipt(graph, **inputs)
        untouched = copy.deepcopy(proof)
        for change in ({"actor": "other"}, {"source_revision": "b" * 40}):
            with self.subTest(change=change), self.assertRaisesRegex(
                quartet.QuartetGraphError, "receipt mismatch"
            ):
                quartet.replay(graph, proof, **{**inputs, **change})
        proof["gates"].reverse()
        self.assertEqual(graph["promotion_gates"], untouched["gates"])
        with self.assertRaisesRegex(quartet.QuartetGraphError, "receipt mismatch"):
            quartet.replay(graph, proof, **inputs)
        quartet.replay(graph, untouched, **inputs)
