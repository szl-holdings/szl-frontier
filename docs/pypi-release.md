# Publishing the Python control plane

The distribution is `szl-frontier-control-plane`. The CLI is `szl-frontier` and the import is `szl_frontier`. The package reads project files, so run it from a matching checkout. Inspect the installed interface with `szl-frontier --help` and `python -m pydoc szl_frontier`.

## Prepare

1. Submit a version bump for owner review. Use a new version. Retain the review and the commit SHA. Check the full main run including CI, witnesses, scans, package gate and CycloneDX inventory. Never reuse an existing version or move a tag.
2. Keep repository release immutability enabled. The protected `pypi` environment must allow only version tags and require the named owner. When the sole owner authors a PR, GitHub cannot record a self-approval. Record that limitation and obtain a separate owner decision on the exact release. A merge alone does not establish review.
3. After review, tag the green main commit with `v<version>`. The signing workflow requires the published package name to be unused at that version. It rebuilds twice using the commit timestamp, checks the outputs against the main receipt, verifies the SBOM archive and signs the manifest with keyless Cosign. It creates a **draft**. Existing drafts and published assets are never overwritten.
4. Before publishing the GitHub draft, verify the tag target, workflow results, version, manifest signature, two artifact hashes, SBOM and rollback plan. Confirm immutability remains enabled. If the signed evidence changes, stop and investigate. Publish the reviewed draft through GitHub to trigger Trusted Publishing.
5. Review the `pypi` deployment for this exact run in GitHub Actions. Only the named owner can provide the recorded approval. Deployment approval and PR review are distinct records. The publication job rejects bypasses, changed bytes and rerun attempts. The workflow signs a record of the GitHub decision, run, commit and manifest digest with its OIDC identity. This record is a workflow signature. It does not stand in for a personal cryptographic signature. If the first run fails before upload, retain the locked release and start a fresh reviewed version. Never republish the tag.
6. After publication, retain the PyPI verification receipt for both archives and the Actions approval history. Verify the public downloads against the signature identity, commit, tag and release hashes. Keep production on hold pending the separate production decision.

## Roll back or withdraw

Before upload, reject the deployment and retain all evidence. After a partial upload or failed registry check, halt promotion and notify the owner. Preserve the release, logs, attestations and file hashes. Restore the last verified package by exact version and hash together with its matching checkout. Recheck imports and CLI behavior. An authorized PyPI owner can yank the affected release with a reason if consumers are at risk. Avoid deletion and version reuse. Ship the correction under a fresh reviewed version and re-run the entire process.

The shared SZL v2 Python gate remains unchanged. Frontier extends its workflow, so the organization template comparison must account for the reviewed workflow difference.
