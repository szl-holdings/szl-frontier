"""Check the live Quartet proposal against two independently collected publisher receipts.

Only public, fixed-origin GETs. Matching observations never authorize release or
execution. The caller supplies trusted publisher artifacts and the protected
GitHub revision. This module does not authenticate the issuer of those files.
"""

from __future__ import annotations

import argparse
import http.client
import json
import re
import signal
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from . import quartet

REPOSITORY = "szl-holdings/szl-frontier"
SPACE = "SZLHOLDINGS/szl-frontier"
HOST = "szlholdings-szl-frontier.hf.space"
HUB = "huggingface.co"
INFO = f"/api/spaces/{SPACE}"
ACTOR = "frontier/quartet"
TTL_MS = 120_000
SKEW_MS = 5_000
DEADLINE_SECONDS = 45
MAX_BYTES = 512 * 1024
SHA = re.compile(r"[0-9a-f]{40}")
Document = dict[str, Any]
Fetch = Callable[[str, str], Document]


class ReadbackError(ValueError):
    """A bounded diagnostic, safe to include in a public failure summary."""


def require(condition: bool, why: str) -> None:
    if not condition:
        raise ReadbackError(why)


def decode(raw: bytes) -> Document:
    require(0 < len(raw) <= MAX_BYTES, "document size")
    quartet._bound_json_depth(raw)
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=quartet._unique_object,
                       parse_constant=quartet._reject_constant)
    require(type(value) is dict, "expected JSON object")
    return value


def get(host: str, path: str) -> Document:
    """No redirects, proxy configuration, credentials or user-supplied hosts."""
    require(host in (HUB, HOST), "origin")
    conn = http.client.HTTPSConnection(host, timeout=8)
    try:
        conn.request("GET", path, headers={"Cache-Control": "no-cache", "Accept-Encoding": "identity"})
        response = conn.getresponse()
        require(response.status == 200, f"HTTP {response.status} at {path}")
        mime = response.getheader("Content-Type", "").split(";")[0].strip().lower()
        if host == HUB and path.startswith("/spaces/"):
            revision = path.split("/")[5]
            require(response.getheader("X-Repo-Commit") == revision, "Hub blob revision")
            require(mime in ("text/plain", "application/json"), "Hub blob type")
        else:
            require(mime == "application/json", "response type")
        if host == HOST and path in ("/api/quartet", "/api/ready"):
            kind = "quartet" if path == "/api/quartet" else "readiness"
            require(response.getheader("X-SZL-Kind") == kind and
                    response.getheader("X-SZL-Production-Authorization") == "false" and
                    response.getheader("Cache-Control") == "no-store", "response policy")
        raw = response.read(MAX_BYTES + 1)
        length = response.getheader("Content-Length")
        require(length is None or length == str(len(raw)), "incomplete response")
        return decode(raw)
    finally:
        conn.close()


def deployment(source: str) -> Document:
    return {"authority": "protected-github-source", "schema": "szl.runtime-source/v1",
            "source_repository": REPOSITORY, "source_revision": source, "surface": SPACE}


def validate_publication(record: Document, source: str) -> str:
    """Require the existing Space publisher's verified outcome for this source."""
    oid = record.get("created_oid")
    if type(source) is not str or type(oid) is not str or not SHA.fullmatch(source) or not SHA.fullmatch(oid):
        raise ReadbackError("immutable revisions")
    require(record.get("schema") == "szl.hf-write-receipt/v1" and
            record.get("target") == record.get("repo_type") == "space" and
            record.get("repo_id") == SPACE and record.get("source_repository") == REPOSITORY and
            record.get("source_revision") == source and record.get("verdict") == "VERIFIED" and
            record.get("hub_oid") == oid and record.get("new_commit") is True and
            type(record.get("workflow_run")) is str and
            re.fullmatch(r"[1-9][0-9]*", record["workflow_run"]) is not None, "publisher receipt")
    runtime = record.get("runtime")
    require(type(runtime) is dict and runtime.get("stage") == "RUNNING" and
            runtime.get("running_sha") == oid and runtime.get("deployment") == deployment(source) and
            runtime.get("healthz") == {"schema": "szl.frontier.health/v1", "status": 200} and
            type(runtime["healthz"]["status"]) is int,
            "publisher runtime")
    return oid


def check_snapshot(observed: Document, source: str, now_ms: int) -> int:
    """Mirror the v1 client window, including its exclusive expiry boundary."""
    checked = observed.get("checkedAt")
    expires = observed.get("expiresAt")
    if type(checked) is not int or type(expires) is not int or type(now_ms) is not int:
        raise ReadbackError("observation time")
    require(0 <= checked <= now_ms + SKEW_MS and 0 <= now_ms < expires < 2**53
            and expires == checked + TTL_MS, "observation time")
    require(observed.keys() == {"schema", "graph", "receipt", "checkedAt", "expiresAt",
                                "binding", "promotion", "productionAuthorization", "toolExecution"}
            and observed["schema"] == "szl.frontier.quartet/v1"
            and observed["binding"] == "SOURCE_MATCH" and observed["promotion"] == "HOLD"
            and observed["productionAuthorization"] is False and observed["toolExecution"] is False,
            "proposal boundary")
    quartet.replay(observed["graph"], observed["receipt"], source_revision=source, actor=ACTOR)
    return expires


def check_ready(ready: Document, now_ms: int) -> int:
    require(ready.get("schema") == "szl.frontier.readiness/v1" and
            ready.get("status") == "ready" and ready.get("softwareState") == "OPERATIONAL" and
            all(ready.get(k) is True for k in ("ready", "operationalReady", "catalogLoaded",
                                               "engineHydratable")) and
            ready.get("operationalBlockers") == [] and ready.get("productionReady") is False and
            ready.get("productionAuthorization") is False and ready.get("productionDisposition") == "HOLD"
            and ready.get("productionBlockers") == ready.get("blockers") == ["PRODUCTION_HOLD"],
            "operator readiness")
    stamp = ready.get("checkedAt")
    if type(stamp) is not str:
        raise ReadbackError("readiness timestamp")
    require(re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", stamp) is not None, "readiness timestamp")
    checked = round(datetime.fromisoformat(stamp).timestamp() * 1000)
    require(now_ms - TTL_MS < checked <= now_ms + SKEW_MS, "readiness time")
    return checked + TTL_MS


def check_running(info: Document, oid: str) -> None:
    runtime = info.get("runtime")
    require(info.get("id") == SPACE and info.get("host") == f"https://{HOST}" and
            info.get("sha") == oid and type(runtime) is dict and
            runtime.get("stage") == "RUNNING" and runtime.get("sha") == oid, "Space runtime")


def observe(current: Document, previous: Document, source: str, graph: Document, *,
            fetch: Fetch = get, clock: Callable[[], int] = lambda: time.time_ns() // 1_000_000
            ) -> Document:
    """Start every attempt from scratch. Only return evidence after the final read."""
    oid = validate_publication(current, source)
    prior = previous.get("source_revision", "")
    parent = validate_publication(previous, prior)
    require(current.get("parent_oid") == parent and oid != parent and source != prior and
            current["workflow_run"] != previous["workflow_run"], "publisher lineage")
    quartet.receipt(graph, source_revision=source, actor=ACTOR)

    deadline = time.monotonic() + DEADLINE_SECONDS
    started = last = clock()
    reads = []

    def read(host: str, path: str) -> Document:
        nonlocal last
        doc = fetch(host, path)
        now = clock()
        require(time.monotonic() < deadline and last <= now < started + TTL_MS, "read window")
        last = now
        reads.append(f"https://{host}{path}")
        return doc

    def check_live() -> None:
        check_running(read(HUB, INFO), oid)
        require(read(HOST, "/deployment.json") == deployment(source), "live deployment")

    check_live()
    for revision, expected in ((oid, source), (parent, prior)):
        base = f"/spaces/{SPACE}/raw/{revision}"
        require(read(HUB, base + "/public/deployment.json") == deployment(expected),
                "pinned deployment")
        pinned = read(HUB, base + "/quartet/graph.json")
        require(pinned == graph, "pinned graph")
        quartet.validate_graph(pinned)
    ready = read(HOST, "/api/ready")
    ready_expires = check_ready(ready, last)
    snapshot = read(HOST, "/api/quartet")
    require(snapshot.get("graph") == graph, "live graph differs")
    graph_expires = check_snapshot(snapshot, source, last)
    check_live()

    now = clock()
    expires = min(ready_expires, graph_expires, started + TTL_MS)
    require(time.monotonic() < deadline and last <= now < expires, "expired during read")
    return {
        "schema": "szl.frontier.quartet-readback/v1", "verdict": "OBSERVED",
        "checkedAt": now, "expiresAt": expires, "operationalReady": True,
        "sourceRevision": source, "spaceRevision": oid, "workflowRun": current["workflow_run"],
        "rollbackTarget": {"sourceRevision": prior, "spaceRevision": parent,
                           "workflowRun": previous["workflow_run"]},
        "rollbackExercised": False, "graphSha256": quartet.GRAPH_SHA256,
        "actor": ACTOR, "reads": reads, "productionAuthorization": False,
        "toolExecution": False, "promotion": "HOLD",
    }


def read_publication(path: Path) -> Document:
    with path.open("rb") as stream:
        return decode(stream.read(MAX_BYTES + 1))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-revision", required=True)
    parser.add_argument("--publication", type=Path, required=True)
    parser.add_argument("--previous-publication", type=Path, required=True)
    parser.add_argument("--graph", type=Path, default=Path("quartet/graph.json"))
    args = parser.parse_args(argv)
    try:
        result = observe(read_publication(args.publication),
                         read_publication(args.previous_publication),
                         args.source_revision, quartet.load_graph(args.graph))
    except (ValueError, OSError, http.client.HTTPException, OverflowError) as exc:
        reason = str(exc) if isinstance(exc, ReadbackError) else type(exc).__name__
        result = {"schema": "szl.frontier.quartet-readback/v1", "verdict": "HOLD",
                  "reason": reason, "productionAuthorization": False,
                  "toolExecution": False, "promotion": "HOLD"}
    print(json.dumps(result, sort_keys=True, allow_nan=False))
    return 0 if result["verdict"] == "OBSERVED" else 1


def _timeout(_signum, _frame):
    raise TimeoutError("read deadline")


if __name__ == "__main__":
    # Bound slow DNS, headers and trickled bodies in the standalone POSIX CLI.
    # Library calls never replace a caller's signal handlers.
    if hasattr(signal, "SIGALRM"):
        signal.signal(signal.SIGALRM, _timeout)
        signal.alarm(DEADLINE_SECONDS)
    raise SystemExit(main())
