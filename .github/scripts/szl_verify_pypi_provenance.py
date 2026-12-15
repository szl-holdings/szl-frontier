#!/usr/bin/env python3
"""Verify that every PyPI file for a release has matching PEP 740 provenance."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
import urllib.request
from pathlib import Path
from urllib.parse import quote


def get_json(url: str) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": "szl-pypi-provenance-gate/1"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def find_subject_digests(value: object) -> set[str]:
    found: set[str] = set()
    if isinstance(value, dict):
        subject = value.get("subject")
        if isinstance(subject, list):
            for item in subject:
                if isinstance(item, dict):
                    digest = item.get("digest")
                    if isinstance(digest, dict):
                        sha = digest.get("sha256")
                        if isinstance(sha, str):
                            found.add(sha)
        for child in value.values():
            found.update(find_subject_digests(child))
    elif isinstance(value, list):
        for child in value:
            found.update(find_subject_digests(child))
    return found


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--out", default="pypi-provenance.json")
    arguments = parser.parse_args()

    project = arguments.project.lower().replace("_", "-")
    metadata = get_json(
        f"https://pypi.org/pypi/{quote(project)}/{quote(arguments.version)}/json"
    )
    files = metadata.get("urls") or []
    if not files:
        raise SystemExit(f"No PyPI files found for {project}=={arguments.version}")

    results = []
    for file_info in files:
        filename = file_info["filename"]
        expected = file_info.get("digests", {}).get("sha256")
        if not isinstance(expected, str):
            raise SystemExit(f"{filename}: PyPI did not return a sha256 digest")
        provenance_url = (
            "https://pypi.org/integrity/"
            f"{quote(project)}/{quote(arguments.version)}/{quote(filename)}/provenance"
        )
        provenance = get_json(provenance_url)
        bundles = provenance.get("attestation_bundles")
        if not isinstance(bundles, list) or not bundles:
            raise SystemExit(f"{filename}: no PEP 740 attestation bundle")
        subjects = find_subject_digests(provenance)
        for bundle in bundles:
            for attestation in bundle.get("attestations", []):
                envelope = attestation.get("envelope", {})
                statement = envelope.get("statement")
                if isinstance(statement, str):
                    decoded = base64.b64decode(statement)
                    subjects.update(find_subject_digests(json.loads(decoded)))
        if expected not in subjects:
            raise SystemExit(
                f"{filename}: provenance subjects {sorted(subjects)} do not include "
                f"PyPI digest {expected}"
            )
        result = {
            "filename": filename,
            "sha256": expected,
            "provenance_url": provenance_url,
            "provenance_sha256": hashlib.sha256(
                json.dumps(provenance, sort_keys=True).encode("utf-8")
            ).hexdigest(),
            "attestation_bundles": len(bundles),
            "subject_digest_match": True,
        }
        results.append(result)

    receipt = {
        "schema": "szl.pypi-provenance/v1",
        "project": project,
        "version": arguments.version,
        "files": results,
        "status": "PASS",
    }
    Path(arguments.out).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt, indent=2))
    print("PyPI provenance gate PASS", flush=True)


if __name__ == "__main__":
    main()
