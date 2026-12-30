# Agent mesh operator access

For one task on a private host, see [Solo review](frontier-solo.md). Its files and account are separate from this web application.

The server checks the application account ID and email returned by its session resolver on every request. The configured pair must match one entry. The email must also be on the existing operator list. The check covers creating, reading, listing and cancelling runs.

## Deployment configuration

1. Verify the identity provider and account linking policy before enrolment. Obtain the stable application user ID through the trusted deployment's account administration process. A display name, a request body and an email alone cannot establish account ownership.
2. Keep the comma-separated email list in `SZL_ORCHESTRATOR_OPERATORS`. Add `SZL_ORCHESTRATOR_OPERATOR_BINDINGS` as a server-only JSON array of objects with exactly two fields, `id` and `email`. A fictional example is `[{"id":"account-example","email":"operator@example.invalid"}]`. Never commit real values. IDs are case sensitive.
3. A missing list or missing bindings grants nobody access. Invalid JSON, invalid entries, repeated IDs and repeated normalized addresses disable the whole binding list. The development fallback identity is excluded.
4. Confirm an authorized session can list runs and a different account cannot. Leave cloud admission off during that check. A signed-out request returns 401. A signed-in account without a matching pair receives 403.

Removing an address or its binding revokes access on subsequent requests after the deployment reads the new configuration. Running work is separate. Cancel outstanding work before revocation if necessary. An identity provider that incorrectly links two people to the same application account must be corrected independently.

This gate grants no deployment or release authority. Model admission and the call budget remain separate.

## Signing in from Agent mesh

The **Operator sign-in** link opens `/login`. Check `/api/auth/operator-entry` for a single availability flag. This endpoint returns no identities, account counts or configuration values. Availability checks deployment prerequisites. It does not confirm a successful sign-in or an authorized Runs request.

The runtime defaults to disabled. A deployment using the broker needs `VITE_AUTH_ENABLED=true`, `GROK_AUTH_CLIENT_ID` and `GROK_AUTH_CLIENT_SECRET`. First provision the application account through the trusted identity administrator and confirm its stable user ID before binding it. A placeholder ID cannot grant access. Signing out remains available if the operator list is cleared and the broker and storage are still configured.

The broker requires an HTTPS `BETTER_AUTH_URL` matching the browser origin, enabled federation, the per-app broker client pair, a persistent `BETTER_AUTH_SECRET` of at least 32 characters, PostgreSQL and a configured operator. Register the callbacks `/api/auth/callback/grok-google` and `/api/auth/callback/grok-x` on the same origin. Review the provider and linking policy before enabling either route. The application does not create operator bindings through sign-in.

Provision the optional schema from `migrations/auth/0001_auth.sql` through the deployment's migration process. The availability check validates columns without fetching rows or applying migrations. A preview, a missing schema, or an unconfigured deployment offers no provider buttons. After signing in, the browser returns to `/mesh` and the server checks the session against the operator list again. Model admission is independent.

## Reading proposal evidence

The Runs API compares a closed review against its stored task, target repository, ordered plan, step text, model roles, reviewer reasons, outcome and attempt count. The list and detail return the same `evidence` field. A match confirms internal consistency only. A caller needs independent evidence for provider execution, deployment or production use.

- `MATCHED` means the stored review and all required unsigned receipts agree. A proposal is still unexecuted. A reviewer can abstain.
- `INCOMPLETE` includes active, interrupted, cancelled and failed runs. Historical plans without a recorded target cannot confirm the full result. Preserve them as history.
- `MISMATCH` withholds outputs and the review. Check the recorded run and step data before submitting another request. These checks never schedule a model call.

The sender and verifier use the same request serialization. Version 2 requests direct Kimi answers within the original token limits. Earlier bound runs still verify against the original request bytes. Truncated answers cannot pass review. For each stage the server checks the recorded request hash against the reconstructed input, including the exact transcript reviewed by Nemotron. A worker result must also match the recorded response hash. Planner and reviewer replies are parsed into structured fields. Their original response text is not retained, so this check cannot independently reconstruct those two raw responses. Receipts remain unsigned and give no authority to run a proposal.

## Reading model work by stage

Expand a run with matched evidence to see the plan, each numbered step and
the review. Kimi plans and drafts. Nemotron sees those drafts before judging
them. Its verdict is advisory. A disagreement or abstention can still carry
valid usage observations.

Attempts include retries and must add up to the run's recorded calls.
The Model calls row counts attempts beyond the first for each stage.
It sums client time across stages in milliseconds, including retry waits.
It excludes scheduling and storage between calls. A missing duration hides
the time total without discarding the observed retry count. Input and output tokens come
from the accepted response's `prompt_eval_count` and `eval_count`.
A missing or invalid count appears as a dash. Older receipts have no token
counters. An earlier failed attempt might have consumed tokens, so these
figures cannot establish a bill. Incomplete runs and inconsistent receipts
have no stage table. Opening the table does not request another completion.

This separates outcomes from resources as in
[NVIDIA ToolOrchestra](https://research.nvidia.com/labs/lpr/ToolOrchestra/).
The counter meanings follow the [Ollama chat API](https://docs.ollama.com/api/chat).

## Provider waits and saved text

For a 429 or 5xx response, the model client honors a retry interval up to 20 seconds if the next attempt fits within the remaining time. It accepts seconds (including fractions rounded up to milliseconds) or a standard GMT date such as `Mon, 28 Dec 2026 12:00:00 GMT`. Without a retry header it uses the existing backoff. An excessive, malformed or ambiguous interval ends the run before another call is reserved. The Runs panel shows the reason. While model requests are enabled, the same operator can replay the original request ID, task and target to retrieve the saved outcome.

Tasks, model replies, decoded plan instructions and reviewer reasons must contain valid Unicode text without NUL. The server rejects invalid tasks before scheduling. An invalid reply ends the run. The reason length limit preserves complete Unicode pairs.

## Recovering an interrupted run

The executor runs inside the app process. A restart can interrupt a run. After more than 15 minutes without a heartbeat, listing, opening or cancelling a run records the interruption and frees its active slot. Starting new work also checks the operator's active slots, including runs outside the latest page. Opening a run affects only that run. Neither recovery nor refresh restarts model work.

If a create response is lost, retry the same task from the same open panel. The browser reuses its request ID. After a reload or sign-in change, inspect the list before submitting again. A request reservation can use part of the call budget even if cancellation prevents dispatch. An already dispatched provider request may finish, but it cannot overwrite a cancelled or expired run.

Hidden tabs stop reading. Returning to the panel checks the signed-in operator again. A changed account clears the draft and retry ID. A list failure hides stale results. A detail failure leaves the other runs and their cancellation controls available. After access is denied, use **Refresh runs** to check access again.

## How to interpret a proposal review

The task sets the acceptance criteria. Kimi can draft a test or code change.
Its plan may suggest how to approach the task. A suggestion cannot add a
requirement for the operator. The worker receives text and has no repository
checkout or execution tool. Nemotron sees the original task, the proposed
steps, the outputs and the limits on what the worker could do.

For example, a request to propose a test can be satisfied by a correct test
draft. A request to run that test still needs a measured result. Keep a real
disagreement or abstention on the record. Each new verdict needs at least one
nonblank reason. If the reviewer supplies empty reasons, the run fails.

Version 3 records the request format in the plan receipt. Earlier bound records
retain their original request bytes for verification. A matched review checks
internal consistency. Code remains unexecuted even when the reviewer agrees.
