# Agent mesh operator access

The server checks the application account ID and email returned by its session resolver on every request. The configured pair must match one entry. The email must also be on the existing operator list. The check covers creating, reading, listing and cancelling runs.

## Deployment configuration

1. Verify the identity provider and account linking policy before enrolment. Obtain the stable application user ID through the trusted deployment's account administration process. A display name, a request body and an email alone cannot establish account ownership.
2. Keep the comma-separated email list in `SZL_ORCHESTRATOR_OPERATORS`. Add `SZL_ORCHESTRATOR_OPERATOR_BINDINGS` as a server-only JSON array of objects with exactly two fields, `id` and `email`. A fictional example is `[{"id":"account-example","email":"operator@example.invalid"}]`. Never commit real values. IDs are case sensitive.
3. A missing list or missing bindings grants nobody access. Invalid JSON, invalid entries, repeated IDs and repeated normalized addresses disable the whole binding list. The development fallback identity is excluded.
4. Confirm an authorized session can list runs and a different account cannot. Leave cloud admission off during that check. A signed-out request returns 401. A signed-in account without a matching pair receives 403.

Removing an address or its binding revokes access on subsequent requests after the deployment reads the new configuration. Running work is separate. Cancel outstanding work before revocation if necessary. An identity provider that incorrectly links two people to the same application account must be corrected independently.

This gate grants no deployment or release authority. Model admission and the call budget remain separate.

## Reading proposal evidence

The Runs API compares a closed review against its stored task, target repository, ordered plan, step text, model roles, reviewer reasons, outcome and attempt count. The list and detail return the same `evidence` field. A match confirms internal consistency only. A caller needs independent evidence for provider execution, deployment or production use.

- `MATCHED` means the stored review and all required unsigned receipts agree. A proposal is still unexecuted. A reviewer can abstain.
- `INCOMPLETE` includes active, interrupted, cancelled and failed runs. Historical plans without a recorded target cannot confirm the full result. Preserve them as history.
- `MISMATCH` withholds outputs and the review. Check the recorded run and step data before submitting another request. These checks never schedule a model call.

The sender and verifier use the same request serialization. Version 2 requests direct Kimi answers within the original token limits. Earlier bound runs still verify against the original request bytes. Truncated answers cannot pass review. For each stage the server checks the recorded request hash against the reconstructed input, including the exact transcript reviewed by Nemotron. A worker result must also match the recorded response hash. Planner and reviewer replies are parsed into structured fields. Their original response text is not retained, so this check cannot independently reconstruct those two raw responses. Receipts remain unsigned and give no authority to run a proposal.

## Provider waits and saved text

For a 429 or 5xx response, the model client honors a retry interval up to 20 seconds if the next attempt fits within the remaining time. It accepts seconds (including fractions rounded up to milliseconds) or a standard GMT date such as `Mon, 28 Dec 2026 12:00:00 GMT`. Without a retry header it uses the existing backoff. An excessive, malformed or ambiguous interval ends the run before another call is reserved. The Runs panel shows the reason. While model requests are enabled, the same operator can replay the original request ID, task and target to retrieve the saved outcome.

Tasks, model replies, decoded plan instructions and reviewer reasons must contain valid Unicode text without NUL. The server rejects invalid tasks before scheduling. An invalid reply ends the run. The reason length limit preserves complete Unicode pairs.

## Recovering an interrupted run

The executor runs inside the app process. A restart can interrupt a run. After more than 15 minutes without a heartbeat, listing, opening or cancelling a run records the interruption and frees its active slot. Starting new work also checks the operator's active slots, including runs outside the latest page. Opening a run affects only that run. Neither recovery nor refresh restarts model work.

If a create response is lost, retry the same task from the same open panel. The browser reuses its request ID. After a reload or sign-in change, inspect the list before submitting again. A request reservation can use part of the call budget even if cancellation prevents dispatch. An already dispatched provider request may finish, but it cannot overwrite a cancelled or expired run.

Hidden tabs stop reading. Returning to the panel checks the signed-in operator again. A changed account clears the draft and retry ID. A list failure hides stale results. A detail failure leaves the other runs and their cancellation controls available. After access is denied, use **Refresh runs** to check access again.
