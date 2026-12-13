# CTO live control room — 2026-12-12

This document is an evidence-only snapshot prepared from a read-only Desktop
Commander and Cloudflare control-plane pass. It is not a merge, deployment,
DNS, secret, or owner-lock authorization.

## Measured runtime state

- Blackwell host: `forever-home`
- GPU: NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition
- Measured at 2026-12-12T23:56:00Z: 97,887 MiB total, 70,461 MiB used,
  26,789 MiB free, 100% utilization, 85 C
- Existing owners include vLLM engines, a Qwen4-35B llama-server, a Dojo
  evaluation lane, Ollama, and long-lived watchdogs.

Admission is **HOLD**. Do not add a model, training/evaluation run, server, or
watcher while an owner lane is active. Re-admit only after an explicit owner
release and reservation, at least 61,440 MiB free, 0% utilization, and no
conflicting watchers.

## Safe parallel lanes

1. GPU-exclusive work is serialized under one owner lock.
2. Short GPU health probes may run concurrently; they must not load or restart
   models.
3. GitHub/Hugging Face/Cloudflare/PyPI audits, provenance/hash/receipt checks,
   and documentation may run in parallel on control-plane capacity.
4. Salad/Brev work is a separate cloud lane and requires a pinned manifest,
   bounded spend, and a verified production receipt.
5. Kimi/Ollama is advisory for control-plane work; it is not a signer,
   approver, merger, deployer, or owner-lock authority.

## Cloudflare readback

Both active tunnels were healthy with remote configuration enabled and four
non-pending connections each at the time of the read. A concrete drift remains:
`gdw.a-11-oy.com` DNS is an unproxied CNAME to `hf.space`, while the tunnel
configuration routes that hostname to a local origin. This requires an
owner-approved hostname/target decision before any DNS change.

## Governance

The frontier checkout was clean and aligned with `origin/main` at
`4f856d9`. No merge, deployment, HF job, DNS mutation, process stop, or
compute launch was performed by this change.
