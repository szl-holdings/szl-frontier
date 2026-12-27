"""Replay captured /deployment.json and /api/quartet against an independent Git SHA."""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from szl_frontier import quartet, quartet_readback as rb  # noqa: E402


def _record(pairs):
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError("duplicate field")
    return record


def _reject_constant(_value):
    raise ValueError("non-finite JSON")


def _read(path, limit):
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if not raw or len(raw) > limit:
        raise ValueError("invalid response size")
    quartet._bound_json_depth(raw)
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=_record, parse_constant=_reject_constant)
    if type(data) is not dict:
        raise ValueError("expected an object")
    return data


def verify(deployment_path, snapshot_path, expected_revision, *, now_ms):
    if not rb.SHA.fullmatch(expected_revision):
        raise ValueError("expected a pinned Git SHA")
    identity = _read(deployment_path, 16 * 1024)
    if identity != rb.deployment(expected_revision):
        raise ValueError("deployment identity mismatch")

    observed = _read(snapshot_path, quartet.MAX_GRAPH_BYTES + 16 * 1024)
    expires = rb.check_snapshot(observed, expected_revision, now_ms)
    return {
        "source_revision": expected_revision,
        "payload_sha256": quartet.GRAPH_SHA256,
        "checkedAt": observed["checkedAt"],
        "expiresAt": expires,
        "observedAt": now_ms,
        "result": "SNAPSHOT_REPLAYED",
        "productionAuthorization": False,
        "promotion": "HOLD",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--deployment", type=Path, required=True)
    parser.add_argument("--snapshot", type=Path, required=True)
    parser.add_argument("--revision", required=True, help="Git SHA obtained independently of the Space")
    args = parser.parse_args()
    try:
        report = verify(args.deployment, args.snapshot, args.revision, now_ms=time.time_ns() // 1_000_000)
    except (ValueError, OSError, RecursionError) as exc:
        print(f"Quartet readback failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
