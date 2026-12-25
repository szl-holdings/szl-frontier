import json
import tempfile
import unittest
from pathlib import Path

from szl_frontier.quartet import (
    QuartetGraphError,
    canonical_bytes,
    load_graph,
    receipt,
    replay,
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
        first = receipt(graph, source_revision="1" * 40, actor="quartet")
        second = receipt(graph, source_revision="1" * 40, actor="quartet")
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

    def test_invalid_matrix(self):
        for change in (
            lambda g: g.pop("edges"),
            lambda g: g["edges"].pop(),
            lambda g: g["edges"].append(g["edges"][0]),
            lambda g: g["edges"].append(["bchm", "section_extension"]),
            lambda g: g["quartet"].append(g["quartet"][0]),
            lambda g: g["nodes"].append(g["nodes"][0]),
            lambda g: g["nodes"][0].update(id="navigator"),
            lambda g: g["nodes"][0].update(status="verified"),
            lambda g: g["promotion_gates"].pop(),
            lambda g: g["authority"].update(status="approved"),
        ):
            graph = load_graph(GRAPH_PATH)
            change(graph)
            with self.subTest(change=change), self.assertRaises(QuartetGraphError):
                validate_graph(graph)

    def test_replay_and_tamper(self):
        graph = load_graph(GRAPH_PATH)
        inputs = dict(source_revision="a" * 40, actor="frontier/quartet")
        proof = receipt(graph, **inputs)
        replay(graph, proof, **inputs)
        for change in (dict(promotion="GO"), dict(actor="unknown"), dict(gates=[]),
                       dict(source_revision="b" * 40), dict(run=True)):
            with self.subTest(change=change), self.assertRaises(QuartetGraphError):
                replay(graph, {**proof, **change}, **inputs)
        for revision, actor in (("main", "a"), ("a" * 40, " ")):
            with self.assertRaises(QuartetGraphError):
                receipt(graph, source_revision=revision, actor=actor)
        graph["title"] += "!"
        with self.assertRaises(QuartetGraphError):
            receipt(graph, **inputs)

    def test_interrupted_load_can_resume_without_partial_state(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "graph.json"
            raw = GRAPH_PATH.read_text(encoding="utf-8")
            for corrupt in (raw[:120], '{"title":"other",' + raw[1:]):
                path.write_text(corrupt, encoding="utf-8")
                with self.assertRaises(ValueError):
                    load_graph(path)
            path.write_text(raw, encoding="utf-8")
            self.assertEqual(load_graph(path), load_graph(GRAPH_PATH))
