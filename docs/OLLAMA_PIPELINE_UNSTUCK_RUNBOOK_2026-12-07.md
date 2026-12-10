<!-- szl:header v1 -->
# Ollama Pipeline Unstuck Runbook — 2026-12-07

**Status:** VERIFIED — pipeline restored and exercised end-to-end (cloud reviewer + local witness).
**Disposition:** No production claims. Frontier CI parity evidence on the exact protected-main SHA remains REQUIRED (see verdict below).
**Provenance:** Authored in an AI-assisted owner-directed session (Vibe/GLM + Desktop Commander on workstation `betterwithage`), with model outputs captured verbatim as evidence. Fail-closed doctrine preserved throughout.

## 1. Symptom (observed 2026-12-07)

Estate automation had ~14 `ollama run` client processes hung on the workstation (zombie CLI clients with real estate prompts: a11oy-net source-witness diagnostics, frontier CI review, wiring-contract analysis, readiness probes). Zero output from any of them; `/api/tags` intermittently timed out under the pile-up. The sovereign runtime server (`AppData\Local\SZL\Sovereign\rt9274\x\ollama.exe serve`, PID 45636) was actively consuming CPU while clients hung.

## 2. Root cause (verified by direct experiment)

1. **Argument prompts hang under non-TTY stdin.** `ollama run <model> "<prompt>"` blocks waiting on stdin whenever stdin is a pipe (Desktop Commander and equivalent runners). The request never completes and never prints. Verified: five separate argument-prompt invocations (local and cloud models, small and large) all produced zero output indefinitely.
2. **PowerShell BOM breaks REST JSON.** `Set-Content -Encoding UTF8` writes a UTF-8 BOM; the Ollama server rejects BOM-prefixed JSON (`invalid character ... looking for beginning of value`). Use `[Text.Encoding]::UTF8.GetBytes(...)` and post bytes.

## 3. Verified working invocations

**Pattern A — stdin pipe (one-shot CLI):**

```powershell
"prompt text" | ollama run <model>
Get-Content prompt.txt -Raw | ollama run <model>
```

**Pattern B — REST (preferred for automation; BOM-free bytes):**

```powershell
$p    = [IO.File]::ReadAllText('prompt.txt')
$pj   = ConvertTo-Json -InputObject $p
$body  = '{"model":"<model>","prompt":' + $pj + ',"stream":false}'
$bytes = [Text.Encoding]::UTF8.GetBytes($body)
$r = Invoke-RestMethod -Method Post -Uri http://localhost:11434/api/generate -ContentType 'application/json' -Body $bytes -TimeoutSec 280
[IO.File]::WriteAllText('output.txt', $r.response)
```

Do NOT use `ollama run <model> "<prompt>"` from any piped/non-interactive runner.

## 4. Cleanup record (this session)

Killed 14 zombie run clients (PIDs: 57992, 34200, 34408, 62804, 65220, 59932, 37488, 60472, 37972, 64656, 49932, 41260, 21212, 40708) plus 5 diagnosis shells. **Preserved:** both server processes (standard server PID 10148; sovereign rt9274 serve PID 45636) — untouched. Post-cleanup: /api/tags returns 31 models, healthy. Any estate job whose prompt appears in that PID list must be re-issued via Pattern A or B; it produced no output before being killed.

## 5. Frontier health verification (protected main f9d0fce, 2026-12-07)

- npm ci — exit 0 (395 packages, 0 vulnerabilities, 36s; re-run 34s, exit 0).
- Local suite — 269/269 tests pass, 15 suites (node --test).
- The previously reported CI failure (npm ci Missing lru-cache@11.5.4, observed against older SHA e9b1aa6e) does NOT reproduce at f9d0fce; package-lock.json contains both node_modules/lru-cache@5.1.1 and node_modules/nitro/node_modules/lru-cache@11.5.4.
- Still required: green ci.yml (native-browser) and frontier-proof.yml runs on exactly f9d0fcea2cc3b8c4e15ae68efb729b4d03c67510.

## 6. Model evidence (verbatim outputs, 2026-12-07)

### 6.1 Kimi Pro reviewer (kimi-k3.1-pro:cloud via Pattern B)

```json
{
  "verdict": "PROVISIONAL_NO_GO: Local verification is green at f9d0fcea2cc3b8c4e15ae68efb729b4d03c67510, but completion, promotion, or closure is not approved until the required GitHub Actions evidence is green for that exact commit. Open estate items remain independently unresolved.",
  "ci_assessment": "The earlier npm ci lru-cache failure was observed on older SHA e9b1aa6e and does not reproduce at f9d0fce; the lockfile contains both lru-cache@5.1.1 and nitro's nested lru-cache@11.5.4. Local evidence is npm ci exit 0, 395 packages, 0 vulnerabilities, and 269/269 tests across 15 suites. This does not establish hosted-CI parity: ci.yml native-browser and frontier-proof.yml still require successful, inspectable runs on f9d0fce.",
  "five_next_steps": [
    "Using only the existing workflows and available no-cost capacity, obtain ci.yml native-browser and frontier-proof.yml runs whose head SHA is exactly f9d0fcea2cc3b8c4e15ae68efb729b4d03c67510; reject results from e9b1aa6e, another SHA, or an unrecorded SHA.",
    "For the native-browser CI evidence, capture the run ID and URL and verify that every required step ran rather than being skipped; require a successful job and logs sufficient to compare dependency installation and test results with the local baseline, including 269/269 tests if that suite is in the job's scope.",
    "For frontier-proof.yml, capture the run ID and URL and verify successful completion of all required proof gates on the same SHA; treat missing logs, skipped gates, stale artifacts, cancelled runs, or inconclusive results as failure and keep the review blocked.",
    "After both workflows are green, perform a protected-main evidence review tying the local results, hosted run identifiers, commit SHA, lockfile state, and executed check contexts together; record only CI parity if supported, without merging additional unverified changes or claiming estate completion.",
    "Reassess the open estate items separately after the CI record is settled: keep issue #151 as a P0 alignment-drift item and retain issues #47 and #37 until their own evaluation and frontier-wave acceptance evidence exists; do not infer their resolution from the local or CI results for f9d0fce."
  ],
  "stop_conditions": [
    "Stop and remain blocked if either required workflow is absent, pending, failed, cancelled, timed out, inconclusive, or associated with any commit other than f9d0fcea2cc3b8c4e15ae68efb729b4d03c67510.",
    "Stop on any npm ci failure, lockfile or dependency-resolution mismatch, test failure, unexpected reduction in executed test scope, or inability to produce auditable logs supporting hosted/local parity.",
    "Stop if any required CI or frontier-proof gate is skipped, waived, supplied only by stale artifacts, or cannot be traced to an immutable run identifier and the verified SHA.",
    "Invalidate the evidence set and restart verification if protected main advances or relevant source, workflow, manifest, or lockfile content changes before approval.",
    "Do not purchase runners, services, or other compute to bypass a blockage; record insufficient existing capacity as blocked. Do not merge unverified code, close unrelated issues, or claim completion while any applicable gate remains unsatisfied."
  ]
}
```

### 6.2 Nemo independent witness (mistral-nemo:12b local, via Pattern B)

```json
{"witness_verdict": "CONFIRM_PROVISIONAL_NO_GO", "overclaim_found": false, "overclaim_detail": "", "notes": "PROVISIONAL_NO_GO is appropriate until successful CI runs for SHA f9d0fce are verified."}
```

## 7. Standing consequences

- The estate's Ollama-driven jobs must use Pattern A or B until Ollama's non-TTY argument-prompt behavior is fixed upstream.
- Frontier CI parity on f9d0fce (or the current protected head if it advances, per stop condition 4) is the next required evidence.
- No claims of estate completion, readiness, or production promotion are made by this runbook. Lambda = Conjecture 1. Reachability is not readiness.
