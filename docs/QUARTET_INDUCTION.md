# Reviewing the Quartet induction example

The [Lean file](../public/quartet/proofs/Quartet.lean) proves a conditional
statement about the order of the six implications listed in
[BCHM v2, pp. 13–14](https://arxiv.org/pdf/math/0610203v2#page=13).
Index zero denotes a chosen starting dimension. The construction works
for all later dimensions if D, E and F hold at that starting index and
the six rules hold at every step.

| Lean declaration | What a referee should check |
| --- | --- |
| `step` and `closure` | A and B use the previous F and E. C uses A and B. D also needs the previous D. E and F then follow. |
| `minimum` | The initial three truths are necessary for a uniform guarantee over abstract predicates, even if A, B and C hold initially. A specific geometry can impose extra relations. |
| `modelOfPseudoEffective` | This is implication composition over a shared domain. One must still supply the domain and identify the intermediate effective divisor condition for Theorems D and C. |

## Reproduce the check

Run from the repository root on a remote Linux runner with Lean 4.35.0.
Use a new working directory for compiled output.

```bash
set -eu
src=public/quartet/proofs/Quartet.lean
echo "6429a136b7f0bb41346e09cc0897176f20bb2dc5a1c19c4e0fb02d59e00a71d6  $src" | sha256sum -c -
work=$(mktemp -d)
cp "$src" "$work/Quartet.lean"
cd "$work"
export LEAN_PATH="$PWD"
lean --version
lean -j1 -DwarningAsError=true -o Quartet.olean Quartet.lean
leanchecker --verbose Quartet
```

The three printed axiom lists should be empty. Explicit premises remain.
The compiler and bundled checker share Lean's kernel. A second implementation
would provide a different check. Compare the source claims independently.

## What remains open

No geometric definitions, base cases or proofs of the six input theorems
are supplied. A source match on the read-only panel verifies the bytes
of this example. No signature or decision by a mathematical referee is
present. The graph and its publication, attribution and approval gates
remain unchanged. Local previews without a source receipt hide the proof
control. A changed, missing or oversized file cannot be displayed.
