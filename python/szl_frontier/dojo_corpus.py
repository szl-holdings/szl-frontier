# SPDX-License-Identifier: Apache-2.0
"""Read-only lexical preflight for Dojo corpus handoffs.

A review receipt is not a training lease, semantic decontamination proof,
rights admission, or promotion decision. No prompts or answers are emitted.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

SCHEMA = "szl.frontier.dojo-corpus-preflight/v1"
MAX_BYTES = 128 * 1024 * 1024
MAX_ROWS = 100_000
MAX_LINE = 1024 * 1024
SHA = re.compile(r"[0-9a-f]{64}\Z")
WORD = re.compile(r"[^\W_]+", re.UNICODE)


class PreflightError(ValueError):
    """Invalid or unavailable evidence; never include source content."""


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _unique_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise PreflightError("duplicate JSON key")
        out[key] = value
    return out


def _reject_constant(_: str) -> None:
    raise PreflightError("non-finite JSON value")


def _load(path: Path, expected: str, label: str) -> list[dict[str, Any]]:
    if not isinstance(expected, str) or not SHA.fullmatch(expected):
        raise PreflightError(label + ": invalid expected SHA-256")
    try:
        with path.open("rb") as stream:
            data = stream.read(MAX_BYTES + 1)
    except OSError:
        raise PreflightError(label + ": input unavailable") from None
    if len(data) > MAX_BYTES or digest(data) != expected:
        raise PreflightError(label + ": size or digest mismatch")
    rows: list[dict[str, Any]] = []
    try:
        for line in data.splitlines():
            if not line.strip():
                continue
            if len(line) > MAX_LINE or len(rows) >= MAX_ROWS:
                raise PreflightError("row or line bound exceeded")
            row = json.loads(line.decode("utf-8"), object_pairs_hook=_unique_keys,
                             parse_constant=_reject_constant)
            if not isinstance(row, dict):
                raise PreflightError("non-object row")
            rows.append(row)
    except (UnicodeError, ValueError, RecursionError):
        raise PreflightError(label + ": invalid JSONL") from None
    if not rows:
        raise PreflightError(label + ": empty input")
    return rows


def _normal(text: Any) -> str:
    if not isinstance(text, str) or not text.strip():
        raise PreflightError("missing or invalid text field")
    return " ".join(WORD.findall(unicodedata.normalize("NFKC", text).casefold()))


def _training_prompts(row: dict[str, Any]) -> set[str]:
    messages = row.get("messages")
    if not isinstance(messages, list) or not messages:
        raise PreflightError("training messages missing")
    prompts: list[str] = []
    answers = 0
    for message in messages:
        if not isinstance(message, dict):
            raise PreflightError("invalid training message")
        role = message.get("role")
        if role == "user":
            prompts.append(_normal(message.get("content")))
        elif role == "assistant":
            _normal(message.get("content"))
            answers += 1
    if not prompts or not all(prompts) or not answers:
        raise PreflightError("missing user prompt or assistant answer")
    # Check each user turn, not just the first turn or its prefix.
    return set(prompts)


def _shingles(prompt: str) -> set[tuple[str, ...]]:
    words = prompt.split()
    return set(zip(words, words[1:], words[2:], words[3:], words[4:]))


def _corpus_fingerprint(rows: list[dict[str, Any]]) -> str:
    # A reordered copy is still the same multiset of parsed rows.
    identities = sorted(digest(json.dumps(
        row, sort_keys=True, separators=(",", ":"), ensure_ascii=True,
        allow_nan=False).encode("ascii")) for row in rows)
    return digest("".join(identities).encode("ascii"))


def audit(train: Path, heldout: Path, previous: Path, *,
          train_sha256: str, heldout_sha256: str, previous_sha256: str):
    candidates = _load(train, train_sha256, "candidate")
    probes = _load(heldout, heldout_sha256, "heldout")
    prior = _load(previous, previous_sha256, "previous")
    protected: list[str] = []
    diagnostic: list[str] = []
    for row in probes:
        split = row.get("split")
        if split not in ("heldout", "train_seen"):
            raise PreflightError("missing or unsupported probe split")
        prompt = _normal(row.get("prompt"))
        if not prompt:
            raise PreflightError("empty normalized probe")
        (protected if split == "heldout" else diagnostic).append(prompt)
    if not protected:
        raise PreflightError("no protected held-out probes")
    probe_prompts = protected
    exact = set(protected)
    seen_diagnostics = set(diagnostic)
    if exact & seen_diagnostics:
        raise PreflightError("probe split collision")
    # Inverted shingle index: avoids a quadratic scan of long raw strings.
    sizes: dict[int, int] = {}
    index: defaultdict[tuple[str, ...], set[int]] = defaultdict(set)
    for probe_id, prompt in enumerate(probe_prompts):
        grams = _shingles(prompt)
        if len(grams) >= 5:
            sizes[probe_id] = len(grams)
            for gram in grams:
                index[gram].add(probe_id)
    counts: Counter[str] = Counter()
    seen: set[str] = set()
    for row in candidates:
        prompts = _training_prompts(row)
        if prompts & seen:
            counts["repeated_prompt_rows"] += 1
        seen.update(prompts)
        if prompts & exact:
            counts["exact_overlap_rows"] += 1
        if prompts & seen_diagnostics:
            counts["train_seen_exact_rows"] += 1
        near = False
        for prompt in prompts:
            matches: Counter[int] = Counter()
            for gram in _shingles(prompt):
                matches.update(index.get(gram, ()))
            # At least 85% of a probe's distinct contiguous five-word
            # shingles must occur in a single user turn.
            if any(100 * n >= 85 * sizes[i] for i, n in matches.items()):
                near = True
        if near:
            counts["shingle_overlap_rows"] += 1
    for row in prior:
        _training_prompts(row)
    same = _corpus_fingerprint(candidates) == _corpus_fingerprint(prior)
    blockers: list[str] = []
    if same:
        blockers.append("UNCHANGED_CORPUS")
    if counts["exact_overlap_rows"] or counts["shingle_overlap_rows"]:
        blockers.append("HELDOUT_LEXICAL_OVERLAP")
    return {
        "schema": SCHEMA,
        "state": "BLOCKED" if blockers else "SOURCE_REVIEW_REQUIRED",
        "blockers": blockers,
        "input_sha256": {"candidate": train_sha256, "heldout": heldout_sha256,
                         "previous": previous_sha256},
        "counts": {"candidate_rows": len(candidates), "probe_rows": len(probes),
                   "heldout_rows": len(protected), "train_seen_probes": len(diagnostic),
                   "train_seen_exact_rows": counts["train_seen_exact_rows"],
                   "previous_rows": len(prior),
                   "repeated_prompt_rows": counts["repeated_prompt_rows"],
                   "exact_overlap_rows": counts["exact_overlap_rows"],
                   "shingle_overlap_rows": counts["shingle_overlap_rows"]},
        "method": "NFKC_CASEFOLD_WORDS_EXACT_AND_5_WORD_SHINGLES_85_PERCENT",
        "limitations": ["LEXICAL_ONLY", "FAMILY_DISJOINTNESS_UNVERIFIED",
                        "RIGHTS_AND_PROVENANCE_REVIEW_REQUIRED",
                        "REPEATED_PROMPTS_REQUIRE_REVIEW"],
        "raw_examples_emitted": False,
        "training_authority": "NONE",
        "promotion_authority": "NONE",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("train", "heldout", "previous"):
        parser.add_argument("--" + name, required=True, type=Path)
        parser.add_argument("--" + name + "-sha256", required=True)
    a = parser.parse_args()
    try:
        result = audit(a.train, a.heldout, a.previous,
                       train_sha256=a.train_sha256,
                       heldout_sha256=a.heldout_sha256,
                       previous_sha256=a.previous_sha256)
    except PreflightError as exc:
        result = {"schema": SCHEMA, "state": "BLOCKED", "error": str(exc),
                  "training_authority": "NONE", "promotion_authority": "NONE"}
    print(json.dumps(result, sort_keys=True))
    return 2 if result["state"] == "BLOCKED" else 0


if __name__ == "__main__":
    raise SystemExit(main())
