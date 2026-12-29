# Frontier orchestrator design

## Current execution policy

This draft defaults to zero model requests. No cloud spend is approved.
Leave `SZL_ORCHESTRATOR_ALLOW_CLOUD` unset. A key, an operator session and
a local Ollama listener grant no spending authority. Even a loopback Ollama
daemon can delegate to a cloud model. An operator with separate spending
approval can explicitly set the flag to `1` for the relevant deployment.
The hosted endpoint requires its own key. A loopback endpoint receives no
hosted credentials. Transport metadata cannot prove inference location.

The planner can produce bounded text proposals for code steps. The reviewer
sees each proposal, and agreement yields `PROPOSED`. This state releases the
active slot and carries no execution, merge or release authority. Existing runs
remain readable while model requests are disabled. The future worker described
below is outside this phase.

Date: 2026-12-28. Status: draft for Stephen's approval. Nothing here is built.

## Intent

Stephen wants Kimi, Nemotron and Codex to work as one team, started from the Frontier front end, running both in the public Frontier app and privately on `forever-home` over Tailscale. The reason (my reading, not stated by him): stop depending on a laptop that keeps running out of memory and on dozens of separate sessions that collide.

## Goals

- A signed-in operator submits a task in Frontier and watches one run move through plan, work and review.
- Kimi plans, Codex does code work, Nemotron independently reviews. Each step leaves a receipt.
- The same code runs in two places: the public Hugging Face Space and a private copy on `forever-home` reachable only on Tailscale.
- The laptop is not needed once this runs.

## Non-goals

- Lifting Frontier's production HOLD. The app's own ledger says "Do not promote HOLD"; this ships as an evaluation feature with `productionAuthorization: false`.
- Merging anything. Codex opens draft pull requests only.
- Replacing Grok. The existing Grok idea-expansion path is untouched.
- Training or serving models on the `forever-home` GPU.

## Anti-goals (failure even if it works)

- Anything on `forever-home` reachable from the public internet.
- A run that can push to a protected branch, merge, or change repo settings.
- A model verdict treated as authority. Nemotron's review is advisory and shown as such.
- Disturbing the services already running on `forever-home` (it is a shared machine with about 20 other services and 44 GB of its GPU memory in use).
- Receipts that contain prompts, completions or keys. They hold hashes only, like the Grok receipts.

## What exists today (MEASURED 2026-12-28)

| Part | State |
| --- | --- |
| Frontier app | TanStack Start + React, better-auth sign-in. Live on the Space at commit `4c528571`; its `/healthz` reports a Neon database connected. Schema is raw SQL in `migrations/*.sql` applied by `scripts/migrate.mjs`; the only migration today is for auth, so these would be the first app tables. |
| Sign-in roles | None. `src/lib/auth/verify.server.ts` returns only id and email; there is no operator concept. |
| Model calls in the app | Grok only, via `src/lib/ai/grok-client.ts`: timeouts, retry caps, hash-only receipt. |
| Model registry | `src/lib/models/registry.ts`. Has a placeholder `nemotron-specialist` (kind `specialist`, status `shadow`); Kimi is absent. Kinds are limited to reasoner, embedder, specialist. `routeModel` is stateless. |
| Agent mesh page | `src/routes/mesh.tsx`. Agents are simulated in the browser store `useOrchestrator`. |
| Capability leases | `src/lib/frontier/leases.ts` defines the lease shape (call cap, expiry, allowed targets), but cost is hard-coded to 0, nothing counts calls used, and leases are not stored. `/api/leases` serves a fixed demo. |
| Receipts | `src/lib/frontier/receipt-envelope.ts` seals single receipts with sha256 but has no chaining and a closed list of kinds. A hash chain exists only for a different receipt type in `src/lib/covenant/verify-chain.ts`. |
| Codex in the app | `src/routes/api/codex.ts` serves a ledger of lanes only. Nothing runs Codex. |
| Ollama hosted API | `https://ollama.com/api/tags` lists `kimi-k3.1-pro` and `nemotron-3.5-super`. A chat call with the key saved in the cloud environment returned HTTP 401, so a working key is not yet in hand. |
| Laptop Ollama | Both models answered a test prompt through the laptop's signed-in Ollama. |
| `forever-home` | 48 cores, 503 GB RAM (462 GB available), 1.8 TB free disk, RTX PRO 6000 Blackwell 96 GB. Has Docker, Ollama, Tailscale, git, python3. Does not have node, gh or codex. Existing services bind to the Tailscale address `100.113.110.60` on their own ports. |

## Approaches considered

1. **Pull worker (chosen by Stephen: "do all you recommend").** The app calls Kimi and Nemotron on Ollama's hosted API. Codex jobs go into a queue in the app database. A worker on `forever-home` makes outbound HTTPS calls to claim jobs and post results. Nothing at home is exposed. Trade-off: two moving parts (app and worker) and a queue to keep honest.
2. **Public tunnel.** The app forwards runs to an orchestrator on `forever-home` through a public Tailscale tunnel. One place for logic, but the home machine becomes internet-reachable and the public feature dies when home is down. Rejected: it is the first anti-goal.
3. **Models only first.** Kimi and Nemotron in the app, no Codex. Smallest. It is the first half of approach 1, so it becomes phase 1 rather than a separate choice.

## Design

### How a run goes

1. A signed-in operator opens Agent mesh, types a task and picks a target repository from an allow-list. Submitting creates a run and issues a capability lease for it (call cap, cost cap, expiry, the one target repo).
2. **Plan (Kimi).** The server asks Kimi for a plan as strict JSON: a short list of steps, each `analysis` or `code`. A reply that does not parse or exceeds the step cap fails the run closed.
3. **Work.** `analysis` steps are answered by Kimi in the app. Each `code` step produces an unexecuted proposal. A future worker could accept a separately approved job.
4. **Codex job (worker).** The worker claims the job, makes a fresh clone of the target repo in a throwaway container, runs Codex non-interactively with the step as its instruction, runs the repo's own tests, and opens a draft pull request on a new branch. It posts back the PR link, the diff hash, the test outcome and a log hash.
5. **Review (Nemotron).** The server sends Nemotron the task, the plan and the result summary (for code: the diff) and asks for one of `AGREE`, `DISAGREE`, `ABSTAIN` with reasons. Nemotron never sees Kimi's self-assessment, only its outputs.
6. **Close.** The run ends as `COMPLETE` (reviewer agreed), `DISPUTED` (reviewer disagreed) or `FAILED`. A disputed run is shown as disputed; nothing is retried automatically and nothing is merged in any state.

Every step seals a receipt chained to the previous one. The run page shows the chain and lets the operator verify it.

### Parts

- **Ollama client** (`src/lib/ai/ollama-client.ts`). Same shape and limits as the Grok client: per-attempt timeout, total deadline, capped retries on 429/5xx/network only, completion accepted only when finished normally, hash-only receipt. Base URL and key come from environment, so the Space points at `https://ollama.com` and the private copy can point at a local Ollama.
- **Model registry.** Add `kimi-k3.1-pro` as `reasoner` with mandate "planner". Add `nemotron-3.5-super` with a new kind `reviewer`; the existing `nemotron-specialist` placeholder stays as it is so old references resolve. `routeModel` gains two tasks, `plan` and `review`. The rule that planner and reviewer must differ in one run is enforced by the run engine, which knows the run, not by `routeModel`.
- **Run engine** (`src/lib/frontier/orchestrator/`). A small state machine over runs and steps, framework-free so it runs under the existing `node --test` setup. States: `QUEUED`, `PLANNING`, `WORKING`, `REVIEWING`, `COMPLETE`, `PROPOSED`, `DISPUTED`, `FAILED`, `CANCELLED`.
- **Storage.** Four tables as a new raw-SQL migration in `migrations/`, queried through the existing `getSql()` helper: `orchestrator_runs`, `orchestrator_steps`, `orchestrator_jobs`, `orchestrator_leases`. Jobs carry a claim token and a claim expiry. A job whose claim expires is marked failed and fails its run; there is no automatic retry.
- **Leases.** Each provider attempt consumes a reservation before dispatch, including retries. Ten reservations cover one plan, eight work steps and one review without retries. Admission failures before transport consume none.
- **Receipt chain.** A new chained wrapper around `sealReceipt` (each receipt carries the previous receipt's digest) with a verifier, plus new receipt kinds for plan, analysis, job and review. The covenant chain is not reused.
- **Operators.** A new allow-list of email addresses, read from an environment variable. A signed-in user not on the list gets a refusal on every run endpoint. Default list: Stephen's account only (my call; see Needs Stephen).
- **Operator API** (allow-listed operators only): create run, get run, list runs, cancel run.
- **Worker API** (worker credential only): claim next job, heartbeat, post result. The worker credential is a separate secret from user sign-in and can do nothing else.
- **Worker** (`worker/`, runs on `forever-home`). A container image with node, the Codex CLI, git and gh. It polls the app and handles each job in two stages so that model-written code never runs next to credentials. Stage one: a child container with no network and no credentials receives the clone, runs Codex's edits and the repo's tests, and returns a patch. Stage two: the outer worker, which holds the GitHub token, applies the patch to a new branch and opens the draft PR. The Codex sign-in is mounted only into the Codex step, never into the test step. It runs as its own Docker Compose project, with a memory and CPU limit and no GPU access.
- **Front end.** The Agent mesh page gets a "Runs" panel: a task box, the run list, and a run view with the step timeline, the plan, the draft PR link, the reviewer verdict and the receipt chain. The simulated agents stay, labelled as simulated.
- **Private copy.** The same app image runs on `forever-home`, bound to the Tailscale address only on a free port, with its own Postgres container. It is a separate instance with separate data; it does not sync with the Space. It reaches Kimi and Nemotron through the Ollama already installed on `forever-home`, signed in to Ollama's hosted models the way the laptop is (my call). Running models locally on the GPU stays a non-goal for now.

### Rules that hold everywhere

- Only a signed-in operator can start a run. Anonymous visitors see nothing of runs.
- Codex writes are limited to: create a branch whose name starts with `orchestrator/`, push to it, open a draft PR. The GitHub credential on the worker is scoped to exactly that on the allow-listed repos.
- The repo allow-list starts with `szl-frontier` only (my call; Stephen can widen it).
- One draft PR per run, containing all of that run's code steps. A plan may have at most 8 steps, and an operator may have at most 2 runs active at once (my calls).
- Zero budget is the default. A call count never constitutes spending authorization.
- No path under `szl-forge/clinical-gateway/` is ever a target, and no run may read it.
- All new endpoints return `productionAuthorization: false`.

### Phases

1. **Models in the app.** Ollama client, registry change, run engine with analysis and inert code proposals, operator API, Runs panel. Shippable alone.
2. **Queue and worker.** Jobs table, worker API, worker image, Codex draft-PR flow.
3. **Private copy on `forever-home`.** Compose project for app + database + worker, bound to Tailscale.

Each phase lands as its own draft PR on `szl-frontier`. Merging each is Stephen's named approval.

## Needs Stephen (cannot be done by the builder)

0. Who may start runs. I default to your account only. Say if anyone else should be on the list.
1. A working Ollama hosted-API key, set as a secret on the Space. The one saved in the cloud environment returned 401.
2. Sign Codex in on `forever-home` (ChatGPT device sign-in), once the worker image exists.
3. A GitHub fine-grained token for the worker: contents and pull-requests write on `szl-frontier` only.
4. By-name approval for each change on `forever-home` (creating the Compose project, starting it).
5. By-name approval for each draft PR merge.

## Left to the builder

- Exact table columns and migration numbering.
- Prompt wording for plan and review, and the JSON schemas they must satisfy.
- Poll interval, claim expiry and retry counts for the worker.
- Visual layout of the Runs panel within the existing component set.
- The free port on `forever-home` for the private copy.
