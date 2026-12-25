"""Evidence-first SZL Quartet graph validation and receipt generation."""

from __future__ import annotations

import hashlib
import json
import re
from graphlib import CycleError, TopologicalSorter
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "szl.quartet.graph.v1"
REQUIRED_ROLES = {"navigator", "builder", "referee", "witness"}
REQUIRED_STATUSES = {"proposed", "designed"}
REQUIRED_GATES = {
    "source_revision_pinned",
    "node_status_explicit",
    "independent_referee_pass",
    "receipt_hash_and_attribution",
    "replay_or_formal_check",
}
GRAPH_SHA256 = "4faf100da42a01e2b28621fb8d01b83cfa6777884cd8bae01d79078b7eaf8d90"


class QuartetGraphError(ValueError):
    """Raised when a quartet graph is incomplete or internally inconsistent."""


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise QuartetGraphError("duplicate JSON field")
    return obj


def load_graph(path: str | Path) -> dict[str, Any]:
    """Load and validate a graph from a repository-controlled JSON file."""
    graph = json.loads(Path(path).read_text(encoding="utf-8"), object_pairs_hook=_unique_object)
    validate_graph(graph)
    return graph


def validate_graph(graph: dict[str, Any]) -> None:
    """Fail closed on missing roles, nodes, edges, or promotion gates."""
    if not isinstance(graph, dict) or graph.get("schema_version") != SCHEMA_VERSION:
        raise QuartetGraphError("unsupported quartet graph schema")
    if graph.get("graph_id") != "szl-quartet-math-graph" or graph.get("authority") != {
        "github_source": "https://github.com/szl-holdings/szl-frontier",
        "huggingface_target": "SZLHOLDINGS",
        "status": "proposal",
    }:
        raise QuartetGraphError("invalid graph authority")

    def records(key: str, fields: tuple[str, ...]) -> set[str]:
        items = graph.get(key)
        if not isinstance(items, list) or not items:
            raise QuartetGraphError(f"missing {key}")
        ids = set()
        for item in items:
            if not isinstance(item, dict) or any(
                not isinstance(item.get(field), str) or not item[field].strip()
                for field in fields
            ):
                raise QuartetGraphError(f"incomplete {key}")
            if item["id"] in ids:
                raise QuartetGraphError(f"duplicate {key} id")
            ids.add(item["id"])
        return ids

    roles = records("quartet", ("id", "name", "responsibility"))
    nodes = records("nodes", ("id", "label", "status", "kind"))
    if roles != REQUIRED_ROLES or roles & nodes or "receipt_gate" not in nodes:
        raise QuartetGraphError("invalid quartet vertices")
    if any(node["status"] not in REQUIRED_STATUSES for node in graph["nodes"]):
        raise QuartetGraphError("invalid proposal status")
    gates = graph.get("promotion_gates")
    if (not isinstance(gates, list) or not all(isinstance(g, str) for g in gates)
            or len(gates) != len(REQUIRED_GATES) or set(gates) != REQUIRED_GATES):
        raise QuartetGraphError("invalid promotion gates")

    edges = graph.get("edges")
    if not isinstance(edges, list) or not edges:
        raise QuartetGraphError("missing edges")
    vertices = roles | nodes
    predecessors: dict[str, set[str]] = {vertex: set() for vertex in vertices}
    for edge in edges:
        if (not isinstance(edge, list) or len(edge) != 2
                or not all(isinstance(x, str) for x in edge)):
            raise QuartetGraphError("edges must be [source, target] pairs")
        source, target = edge
        if source not in vertices or target not in nodes or source in predecessors[target]:
            raise QuartetGraphError("unknown or duplicate edge")
        predecessors[target].add(source)
    try:
        order = tuple(TopologicalSorter(predecessors).static_order())
    except CycleError as exc:
        raise QuartetGraphError("cyclic dependencies") from exc
    connected = {"receipt_gate"}
    for vertex in reversed(order):
        if vertex in connected:
            connected.update(predecessors[vertex])
    if connected != vertices:
        raise QuartetGraphError("all vertices must lead to the receipt gate")



def canonical_bytes(graph: dict[str, Any]) -> bytes:
    """Return deterministic bytes for signing, replay, and cross-platform comparison."""
    validate_graph(graph)
    return (json.dumps(graph, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def receipt(graph: dict[str, Any], *, source_revision: str, actor: str) -> dict[str, Any]:
    """Create a non-authorizing receipt; promotion still requires the gates to pass."""
    payload = canonical_bytes(graph)
    if not isinstance(source_revision, str) or not re.fullmatch("[a-f0-9]{40}", source_revision):
        raise QuartetGraphError("expected an immutable source revision")
    if not isinstance(actor, str) or not actor.strip():
        raise QuartetGraphError("missing actor")
    if hashlib.sha256(payload).hexdigest() != GRAPH_SHA256:
        raise QuartetGraphError("proposal differs from reviewed graph")
    return {
        "schema_version": "szl.quartet.receipt.v1",
        "graph_id": graph["graph_id"],
        "source_revision": source_revision,
        "actor": actor,
        "payload_sha256": hashlib.sha256(payload).hexdigest(),
        "promotion": "HOLD",
        "gates": list(graph["promotion_gates"]),
    }


def replay(graph: dict[str, Any], observed: dict[str, Any], *, source_revision: str, actor: str) -> None:
    """Check the full receipt against independent caller expectations."""
    if observed != receipt(graph, source_revision=source_revision, actor=actor):
        raise QuartetGraphError("receipt mismatch")
