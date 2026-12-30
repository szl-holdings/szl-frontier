# Solo review on a private host

A single command sends one public task to Kimi K3.1 Pro through an existing Ollama listener and asks Nemotron 3.5 Super to review the answer. It uses the same engine, review rules and token accounting as Agent mesh. The account that starts the command owns its files. It has no access to hosted runs and creates no web account, service or listener.

Use a trusted checkout on the remote host, Node 22.18 or newer, and a private directory **outside** the checkout for evidence. Neither a model pull nor a package install is part of this command. The existing daemon must already have both signed-in cloud tags. To check the tag metadata without generating text, run this from the repository root.

```sh
node scripts/frontier-solo.mjs check
```

The runner reads the local catalog before the first call and again after each successful response, including the review. Both the CLI and the exported runner enforce the same checks. A conflicting name, duplicate tag, invalid response, or catalog larger than 1 MiB stops the run. Each read has a four-second limit within the shared 45-second request deadline. If a check fails after generation, the CLI saves an incomplete record with `CATALOG_UNVERIFIED`, counts the attempt and withholds the affected output from the next stage. There is no automatic retry.

Check the remote model name, host and tag digest before updating the two pins and their fixture. These identify the daemon's routing metadata. They do not identify physical inference hardware or attest provider weights.

## Request a proposal

Cloud calls can cost money. Use the following command only with a separately authorized budget. Every invocation requires the explicit flag. Only send material approved for both cloud models. The input is the entire task. No files or repository contents are added. Keep the task under 4,000 characters and ask for exactly one step.

```sh
printf '%s\n' 'One code step. Draft a TypeScript median function for a nonempty list of finite integers and one test for an even length. Do not execute it.' |
  node scripts/frontier-solo.mjs run "$HOME/frontier-review-001.json" --allow-cloud
```

Use a new filename per task. The CLI reserves it exclusively with mode 0600 before the first generation. It sends at most three attempts with no retries, starting with a plan, followed by one answer and a review. Each goes to the existing loopback daemon at port 11434. A multi-step plan ends the run after the first response. No provider key is read from the application or forwarded to the daemon.

The result includes `timing.retries` and `timing.timeMs` from the same accounting function as the operator panel. This sums serial client call times, excluding catalog checks and file operations. Missing durations remain unknown.

Save the printed `anchor` and `fileSha256` independently. The private file includes the task, answer, review and receipts. Keep it out of version control. An interruption can leave an empty or partial file. A provider may have processed a request even if the reply was lost. Review the outcome before starting another task.

## Reopen without generation

Use the saved values in the order shown. The command reads only the file and the checkout. It verifies the full file hash, terminal receipt digest, chain and transcript before displaying text. A verified v2 file reports `ALL_STAGES` for the catalog and checks both pinned digests in all four snapshots. Original v1 files with matching pins report `PREFLIGHT_ONLY`. The independent file hash covers catalog snapshots outside the receipt chain. These samples cannot rule out changes between reads. The review and proposal remain untrusted text. Never pipe the result into a shell.

```sh
node scripts/frontier-solo.mjs verify "$HOME/frontier-review-001.json" "$ANCHOR" "$FILE_SHA256"
```

Exit 0 means the check passed or the models agreed. Exit 2 means a failed run, disagreement or abstention. Exit 1 means invalid input, a transport configuration problem or failed verification. A disputed review can still have matching receipts. A code proposal always remains unexecuted. The hashes are unsigned and best kept with an independent record of the command and source revision.

## Hosted operator access is separate

For the Space, follow [operator enrolment](orchestrator-operators.md). Check `/api/auth/operator-entry` first. Once it reports available, an enrolled account can sign in and inspect `GET /api/orchestrator/runs`. This may reconcile interrupted runs. It requests no model completions. The response should be 200 and `canStart` should be false while model access is disabled.

Hosted Ollama requires its own server-side `OLLAMA_API_KEY`. The default provider is `https://ollama.com`. Enable `SZL_ORCHESTRATOR_ALLOW_CLOUD=1` only after separate spending approval. The resulting `canStart` flag checks configuration. It cannot prove provider reachability or a successful request. A Space's loopback address points to the Space itself. This CLI never configures the Space.
