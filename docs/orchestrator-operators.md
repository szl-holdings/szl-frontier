# Agent mesh operator access

The server checks the application account ID and email returned by its session resolver on every request. The configured pair must match one entry. The email must also be on the existing operator list. The check covers creating, reading, listing and cancelling runs.

## Deployment configuration

1. Verify the identity provider and account linking policy before enrolment. Obtain the stable application user ID through the trusted deployment's account administration process. A display name, a request body and an email alone cannot establish account ownership.
2. Keep the comma-separated email list in `SZL_ORCHESTRATOR_OPERATORS`. Add `SZL_ORCHESTRATOR_OPERATOR_BINDINGS` as a server-only JSON array of objects with exactly two fields, `id` and `email`. A fictional example is `[{"id":"account-example","email":"operator@example.invalid"}]`. Never commit real values. IDs are case sensitive.
3. A missing list or missing bindings grants nobody access. Invalid JSON, invalid entries, repeated IDs and repeated normalized addresses disable the whole binding list. The development fallback identity is excluded.
4. Confirm an authorized session can list runs and a different account cannot. Leave cloud admission off during that check. A signed-out request returns 401. A signed-in account without a matching pair receives 403.

Removing an address or its binding revokes access on subsequent requests after the deployment reads the new configuration. Running work is separate. Cancel outstanding work before revocation if necessary. An identity provider that incorrectly links two people to the same application account must be corrected independently.

This gate grants no deployment or release authority. Model admission and the call budget remain separate.
