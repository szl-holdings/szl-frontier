# Dojo corpus preflight

Run this **CPU-only, read-only** check before proposing a new training handoff. Use independently recorded SHA-256 values for all three files; computing a new expected digest from an untrusted replacement does not establish provenance.

```bash
PYTHONPATH=python python -m szl_frontier.dojo_corpus \
  --train candidate.jsonl --train-sha256 "$CANDIDATE_SHA256" \
  --heldout probes.jsonl --heldout-sha256 "$PROBES_SHA256" \
  --previous previous.jsonl --previous-sha256 "$PREVIOUS_SHA256"
```

Training inputs contain JSONL objects with chat messages, including nonempty user prompts and assistant answers. Probe rows require a nonempty prompt and an explicit split of `heldout` or `train_seen`; unknown splits and overlap across split labels fail closed. Train-seen diagnostics are counted separately, not used as evidence of held-out leakage.

The report compares normalized user turns against protected probes and uses contiguous five-word shingles to detect long embedded matches. A reordered copy of the prior parsed corpus is rejected. Repeated prompts are reported, not silently discarded. The output contains hashes, aggregate counts and fixed diagnostics, never prompts or answers.

Exit 2 means blocked or invalid evidence. Exit 0 means **SOURCE_REVIEW_REQUIRED**, not admission. The check cannot establish semantic decontamination, family-disjointness, rights, source authenticity, model quality, resource availability or permission to train. Do not tune on held-out cases or automatically promote a candidate. Preserve the existing independent evaluation gates and the owning seat's resource lease and handoff requirements.

```bash
PYTHONPATH=python python -m unittest discover -s python/tests -p test_dojo_corpus.py
```
