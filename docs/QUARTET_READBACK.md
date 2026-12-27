# Verify a live Quartet proposal

Use this after the Space publisher finishes, or after a suspected restart.
The observer reads ten public URLs. It cannot publish, authorize execution,
change the Space, or perform a rollback.

## Inputs and trust

1. Independently verify the protected `main` commit of
   `szl-holdings/szl-frontier`. Use the full 40-character SHA as
   `EXPECTED_SOURCE`. Use a reviewed checkout with the same pinned graph.
2. In [Sync Hugging Face Space](https://github.com/szl-holdings/szl-frontier/actions/workflows/hf-sync.yml),
   verify the successful Space job for that commit. Extract `space.json`
   from its `hf-write-receipt-space` artifact into `current/`.
3. Find the successful Space job whose `created_oid` equals the current
   receipt's `parent_oid`. Verify the run and its source separately. Extract
   its `space.json` into `previous/`. The previous *workflow run* may have
   failed or published another asset. The Space parent determines which
   artifact to use.

The caller authenticates these artifacts and the two workflow runs. The
observer checks consistency only. A copied JSON file provides no proof of
who issued it. Missing evidence, a reused publication or a changed graph
requires a separate review. Never edit the receipt to make the check pass.

## Run from the repository root

Use Python 3.11+ on a remote Linux runner with a synchronized clock.
No token or third-party dependency is required.

```sh
PYTHONPATH=python python3 -B -m szl_frontier.quartet_readback \
  --source-revision "$EXPECTED_SOURCE" \
  --publication current/space.json \
  --previous-publication previous/space.json
```

The check compares Hub head, running revision and live deployment identity
before and after reading the two immutable deployment records and graphs,
`/api/ready` and `/api/quartet`. It replays the receipt with the reviewed
graph and expected actor. Bracketing can detect a change between reads.
It cannot prove uninterrupted service between samples or verify all Space files.

- **Exit 0** emits `OBSERVED` with Unix millisecond times. Discard the result
  at or after `expiresAt`. The validity window is at most two minutes and
  permits up to five seconds of future clock skew when each response arrives.
  `rollbackTarget` identifies a readable candidate. Restoration is untested.
  Production stays on hold and execution remains disabled.
- **Nonzero exit, malformed output or interruption** means hold. Discard any
  partial output. Verify the two runs again and restart the complete check.
  The standalone Linux CLI has a 45-second deadline. On platforms without
  `SIGALRM` and when embedding the library, impose an external process deadline.

The existing Python suite discovers the offline tests automatically. To run
just these cases, use the following command on the remote runner.

```sh
PYTHONPATH=python python3 -B -m unittest discover -s python/tests -p test_quartet_readback.py -v
```
