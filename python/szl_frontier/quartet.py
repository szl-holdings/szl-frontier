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
ALLOWED_KINDS = {"foundation", "theorem", "milestone", "governance"}
MAX_GRAPH_BYTES = 256 * 1024
MAX_GRAPH_DEPTH = 16
MAX_GRAPH_NODES = 1024
MAX_GRAPH_EDGES = 4096
MAX_TEXT_BYTES = 2048
MAX_ID_LENGTH = 128
GRAPH_FIELDS = {
    "schema_version", "graph_id", "title", "authority", "quartet",
    "nodes", "edges", "promotion_gates",
}
VERTEX_ID = re.compile(r"[a-z][a-z0-9_]{0,127}\Z")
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


def _reject_constant(_value: str) -> Any:
    raise QuartetGraphError("non-finite JSON constant")


def _closed(value: Any, fields: set[str], where: str) -> dict[str, Any]:
    if type(value) is not dict or len(value) != len(fields):
        raise QuartetGraphError(f"invalid {where} fields")
    if any(type(key) is not str or key not in fields for key in value):
        raise QuartetGraphError(f"invalid {where} fields")
    return value


def _text(value: Any, where: str) -> int:
    if type(value) is not str or len(value) > MAX_TEXT_BYTES or not value.strip():
        raise QuartetGraphError(f"invalid {where} text")
    try:
        size = len(value.encode("utf-8"))
    except UnicodeError:
        raise QuartetGraphError(f"invalid {where} Unicode") from None
    if size > MAX_TEXT_BYTES:
        raise QuartetGraphError(f"invalid {where} text")
    return size


def _id(value: Any) -> None:
    if (type(value) is not str or len(value) > MAX_ID_LENGTH
            or VERTEX_ID.fullmatch(value) is None):
        raise QuartetGraphError("invalid vertex id")


def _bound_json_depth(raw: bytes) -> None:
    """Bound container nesting before JSON decoding (quoted delimiters are data)."""
    depth = 0
    quoted = False
    escaped = False
    for byte in raw:
        if quoted:
            if escaped:
                escaped = False
            elif byte == 92:  # backslash
                escaped = True
            elif byte == 34:  # quote
                quoted = False
        elif byte == 34:
            quoted = True
        elif byte in (123, 91):  # { [
            depth += 1
            if depth > MAX_GRAPH_DEPTH:
                raise QuartetGraphError("excessively nested graph JSON")
        elif byte in (125, 93):  # } ]
            depth -= 1
            if depth < 0:
                raise QuartetGraphError("malformed graph JSON")
    # json.loads enforces full grammar and matching delimiter types.


def load_graph(path: str | Path) -> dict[str, Any]:
    """Load bounded, strict JSON; never accept a partial or ambiguous graph."""
    try:
        with Path(path).open("rb") as stream:
            raw = stream.read(MAX_GRAPH_BYTES + 1)
    except (OSError, ValueError):
        raise QuartetGraphError("graph file unavailable") from None
    if not raw or len(raw) > MAX_GRAPH_BYTES:
        raise QuartetGraphError("graph file size exceeded")
    _bound_json_depth(raw)
    try:
        graph = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object,
                           parse_constant=_reject_constant)
    except QuartetGraphError:
        raise
    except (ValueError, RecursionError, UnicodeError):
        raise QuartetGraphError("malformed or excessively nested graph JSON") from None
    validate_graph(graph)
    return graph


def validate_graph(graph: dict[str, Any]) -> None:
    """Fail closed on missing roles, nodes, edges, or promotion gates."""
    _closed(graph, GRAPH_FIELDS, "graph")
    budget = 0

    def check_text(value: Any, where: str) -> None:
        nonlocal budget
        budget += _text(value, where)
        if budget > MAX_GRAPH_BYTES:
            raise QuartetGraphError("graph text budget exceeded")

    for field in ("schema_version", "graph_id", "title"):
        check_text(graph[field], field)
    if graph["schema_version"] != SCHEMA_VERSION:
        raise QuartetGraphError("unsupported quartet graph schema")
    authority = _closed(graph["authority"], {"github_source", "huggingface_target", "status"},
                        "authority")
    for value in authority.values():
        check_text(value, "authority")
    if graph["graph_id"] != "szl-quartet-math-graph" or authority != {
        "github_source": "https://github.com/szl-holdings/szl-frontier",
        "huggingface_target": "SZLHOLDINGS",
        "status": "proposal",
    }:
        raise QuartetGraphError("invalid graph authority")

    def records(key: str, fields: tuple[str, ...]) -> set[str]:
        items = graph[key]
        limit = len(REQUIRED_ROLES) if key == "quartet" else MAX_GRAPH_NODES
        if type(items) is not list or not items or len(items) > limit:
            raise QuartetGraphError(f"missing or excessive {key}")
        ids = set()
        for item in items:
            _closed(item, set(fields), key)
            for field in fields:
                check_text(item[field], key)
            _id(item["id"])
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
    if any(node["kind"] not in ALLOWED_KINDS for node in graph["nodes"]):
        raise QuartetGraphError("invalid proposal kind")
    gates = graph["promotion_gates"]
    if type(gates) is not list or len(gates) != len(REQUIRED_GATES):
        raise QuartetGraphError("invalid promotion gates")
    for gate in gates:
        check_text(gate, "promotion gate")
    if set(gates) != REQUIRED_GATES:
        raise QuartetGraphError("invalid promotion gates")

    edges = graph["edges"]
    if type(edges) is not list or not edges or len(edges) > MAX_GRAPH_EDGES:
        raise QuartetGraphError("missing or excessive edges")
    vertices = roles | nodes
    predecessors: dict[str, set[str]] = {vertex: set() for vertex in vertices}
    for edge in edges:
        if type(edge) is not list or len(edge) != 2:
            raise QuartetGraphError("edges must be [source, target] pairs")
        source, target = edge
        _id(source)
        _id(target)
        check_text(source, "edge")
        check_text(target, "edge")
        if source == target:
            raise QuartetGraphError("self-loop")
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
    # Preserve the reviewed v1 list order and bytes: sorting the vertices/edges
    # would silently change the existing receipt identity.
    raw = (json.dumps(graph, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False) + "\n").encode("utf-8")
    if len(raw) > MAX_GRAPH_BYTES:
        raise QuartetGraphError("canonical graph size exceeded")
    return raw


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
