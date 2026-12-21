"""Evidence-first SZL Quartet graph validation and receipt generation."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "szl.quartet.graph.v1"
REQUIRED_ROLES = {"navigator", "builder", "referee", "witness"}
REQUIRED_STATUSES = {"proposed", "designed", "formalized", "replayed", "verified"}


class QuartetGraphError(ValueError):
    """Raised when a quartet graph is incomplete or internally inconsistent."""


def load_graph(path: str | Path) -> dict[str, Any]:
    """Load and validate a graph from a repository-controlled JSON file."""
    graph = json.loads(Path(path).read_text(encoding="utf-8"))
    validate_graph(graph)
    return graph


def validate_graph(graph: dict[str, Any]) -> None:
    """Fail closed on missing roles, nodes, edges, or promotion gates."""
    if graph.get("schema_version") != SCHEMA_VERSION:
        raise QuartetGraphError("unsupported quartet graph schema")
    roles = {role.get("id") for role in graph.get("quartet", [])}
    if roles != REQUIRED_ROLES:
        raise QuartetGraphError("quartet must contain navigator, builder, referee, and witness")
    nodes = graph.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        raise QuartetGraphError("graph must contain at least one node")
    node_ids = {node.get("id") for node in nodes}
    if None in node_ids:
        raise QuartetGraphError("every node needs an id")
    for node in nodes:
        if node.get("status") not in REQUIRED_STATUSES:
            raise QuartetGraphError(f"invalid status for node {node.get('id')!r}")
    for edge in graph.get("edges", []):
        if not isinstance(edge, list) or len(edge) != 2:
            raise QuartetGraphError("edges must be [source, target] pairs")
        if edge[0] not in node_ids | REQUIRED_ROLES or edge[1] not in node_ids | REQUIRED_ROLES:
            raise QuartetGraphError("edge references an unknown node or role")
    gates = graph.get("promotion_gates")
    if not isinstance(gates, list) or not gates:
        raise QuartetGraphError("promotion gates are required")


def canonical_bytes(graph: dict[str, Any]) -> bytes:
    """Return deterministic bytes for signing, replay, and cross-platform comparison."""
    validate_graph(graph)
    return (json.dumps(graph, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def receipt(graph: dict[str, Any], *, source_revision: str, actor: str) -> dict[str, Any]:
    """Create a non-authorizing receipt; promotion still requires the gates to pass."""
    payload = canonical_bytes(graph)
    return {
        "schema_version": "szl.quartet.receipt.v1",
        "graph_id": graph["graph_id"],
        "source_revision": source_revision,
        "actor": actor,
        "payload_sha256": hashlib.sha256(payload).hexdigest(),
        "promotion": "HOLD",
        "gates": list(graph["promotion_gates"]),
    }
