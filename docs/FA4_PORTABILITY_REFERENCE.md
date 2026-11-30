# SZL-Frontier FA4/TK Portability Reference v1 (leader absorb, propose-only)

Status: PROPOSE-ONLY leader absorb (leaders-per-repo map row L107, szl-frontier). No merge without explicit owner GO. This document adds a reference only; it changes no code, no CI, no workflow, and makes no performance claim.

## Purpose

One frontier benchmark, N hardware backends, identical numeric tolerances, one signed witness receipt per backend. This is the estate portability posture inspired by the FlashAttention-4 asymmetric-hardware stance (backend specialization with a portable reference fallback, never receipt-attesting speed as correctness) and the ThunderKittens 2.0 tile-level abstraction (clean portability across GPU generations; verified observable: hazyresearch.stanford.edu/blog/2026-02-19-tk-2, together.ai Vera Rubin port).

## The reference contract (per frontier run target)

1. A frontier benchmark target declares its spec once: operator or eval suite id, dtype, tolerance gate (max_abs_error target), seed, and the algorithm-declared digest (szl.canon/v1 canonical bytes). The spec lives beside the target, not inside any backend.
2. The reference backend is declared per target in the run manifest. Every candidate hardware backend (cpu, cuda, rocm, and any Salad container-group GPU class) specializes the SAME spec; none may change numerics.
3. Fail-closed to reference: any backend that cannot prove parity falls back to the reference path. Denial is the default; acceleration is never an excuse for divergence.
4. Parity measurement produces one witness per backend per target, riding the existing receipts idiom in this package (python/szl_frontier/receipts.py and the edge witness pattern in edge_witness.py): target, source_revision, backend, hardware_fingerprint, dtype, shape, seed, max_abs_error, correctness_parity_pass, compile_mode, receipt_sha256. Schema rule is verbatim law: a witness without max_abs_error and correctness_parity_pass cannot support any acceleration claim.
5. Identical tolerances: all backends of one target share one tolerance gate; a backend may be stricter, never looser, and any stricter setting must be recorded in the witness.

## Conformance treadmill

For each frontier run target, in priority order: run candidate backend vs reference on identical seeded inputs, record max_abs_error, witness PASS only within the tolerance gate, land the witness in docs/receipts/ beside the existing boot-watch receipts. Speed may be reported ONLY beside a parity witness (benchmark receipts first; speed never substitutes for correctness).

## Baseline clause (DeepGEMM)

For GEMM-class estate comparisons, DeepGEMM (github.com/deepseek-ai/DeepGEMM) is the comparison BASELINE-CLASS reference, consistent with prior-absorb posture. Watch-mark: no estate receipt exists yet, so no DeepGEMM number is claimed anywhere in this proposal; a baseline becomes real only when a measured cross-GPU receipt lands.

## Honesty gates (carried verbatim)

The honesty matrix doctrine stands: published test failures stay failed; blocked tokens are not a product; excluded packages stay excluded until their own CI repairs land. STD BENCH stays NOT_RUN until a standard benchmark actually runs. This reference adds no exception.

## Honest gaps in this proposal

- No cross-GPU parity witness exists yet for any szl-frontier target; this proposal measures nothing and claims nothing.
- Signed benchmark receipts remain OWED: the map row stays unlanded until witnesses land under this contract.
- Never speed-as-correctness: any future performance number in this repo must sit beside a parity witness and a signed receipt.

## Sources

- FlashAttention-4 (arXiv 2603.05451; tridao.me; pytorch.org low-precision FA4 post): asymmetric-hardware posture, round-1 absorbed, banked in the leaders map.
- ThunderKittens 2.0 (Hazy Research, 2026-02-19): tile-level abstraction reference - VERIFIED observable.
- DeepGEMM (DeepSeek): BLAS baseline reference - WATCH, unmeasured by this estate until a receipt lands.

## Provenance

- Absorb lap: LAP62 (2026-11-30), Kimi Pro hard-work order item 2.
- Pinned base at authoring: szl-frontier main 9ed717c63f73ea2b4ff514902350c4468d4e86bf (previous pin c6d6b080 advanced by CI housekeeping #361; disclosed, re-pinned).
- Sibling precedent: szl-kernels docs/PORTABILITY_REFERENCE.md (Cluster C propose-only absorb).
