# Daily deterministic digests

## GitHub Actions operations

The daily workflow runs at 06:30 America/Chicago. Reconciliation runs at minutes
13 and 43. Both share the dashboard concurrency group with the inspection job.
Keep the local daemon off when using these workflows.

Store the App key as `STEWARD_APP_PRIVATE_KEY`. Give `STEWARD_STATE_SSH` write
access only to the private state repository. `STEWARD_STATE_KEY` is a random
32-byte AES key encoded as base64. Back it up independently before rotating or
removing secrets. Losing it makes previous checkpoints unreadable. The private
repository starts with an INITIALIZE marker, consumed on the first checkpoint.
Restore requires an authenticated index and every referenced encrypted block.
Never reinitialize an existing ledger. Keep full Git history for recovery.
After seven days, completed publications keep their accepted identifiers and
metadata hashes in the working ledger. The `digest_archive.checkpoint` column
points to the private Git commit holding the full plan and responses. For an
audit, check out that commit separately and call `StateVault.restore()` with
an unused database path and the original key. Keep restored copies read-only.
Live publications retain all source evidence, including shared responses.

Leave `STEWARD_STAGE` unset for collection only. After a complete observation,
set it to `active` and dispatch reconciliation. Only gem-lasso can publish until
its merged files and hrwatts approval on the validated commit are verified.
Use `pilot` to hold the other four repositories even after that approval.
Set `observe` to pause new PRs. Separately disable auto-merge on existing PRs
if a rollback needs to halt those as well.

Bind the required digest check to App 5906344. Reconciliation reports a neutral
result for unrelated PRs after verifying all changed paths. For each repository
the oldest queued date advances after a verified merge or explicit closure.
Issue #1 shows pending dates and PR links. Review requests go to hrwatts.
Failed records are retried from the daily workflow's manual repository and date
inputs. Use the original YYYY-MM-DD Chicago date. A retry cannot reconstruct
source responses that were unavailable at the time of a failure.

Local equivalents use the configured database and inventory:

    npm run steward -- digest --status
    npm run steward -- digest --reconcile
    npm run steward -- digest --retry hrwatts/gem-lasso 2026-12-16

The scheduled workflows own production state. Local commands use a separate
database unless a restored copy is explicitly supplied. Never run two publishers.

Repository Steward can publish useful, source-backed research updates without
LLMs or arbitrary web scraping. The feature is opt-in on each inventory entry
and defaults to `observe`, which performs no GitHub writes.

## Configure repositories and sources

Start from `examples/digest/repositories.json`. Each enabled entry declares its
reviewer, subject terms, explicit sources, deterministic selection limits, and
one repository-relative output directory. Supported sources are RSS/Atom feeds,
Crossref, PubMed, arXiv, and GitHub releases. An `installation_id` can be added
to each inventory entry; otherwise `GITHUB_INSTALLATION_ID` is used.

The account named by `reviewer` must submit the GitHub review. If separate
profiles such as `hrwatts` and `hrwdata` should each receive attributable review
activity, configure that account as reviewer for its own repositories and
install the GitHub App on each account.

Set `publication.publish_no_change` to `true` when a successful source check
should create a reviewable daily record even when zero items qualify. The PR
contains a zero-item Markdown digest plus a manifest of source snapshot hashes
and aggregate selection decisions; it is never an empty commit. The default is `false`.
Required-source failures still fail closed and create no PR.

`publication.manifest_format` is `compact-v2`. Repository manifests retain the
full SHA-256 provenance chain, source retrieval receipts, aggregate selection
counts, and accepted-item identifiers, while the complete per-candidate ledger
and raw responses remain in the durable evidence store. This keeps daily PR
diffs reviewable and prevents generated search results from inflating source
repository history. Evidence plans are keyed by configuration hash so a
superseding configuration never overwrites an earlier plan.

## Rollout modes

1. Set `REPOSITORY_STEWARD_DIGEST_MODE=observe`, run
   `npm run steward -- digest --observe`, and inspect `artifacts/digests`.
2. Set the mode to `draft` and run `npm run steward -- digest --publish`. The App
   creates a draft PR but cannot enable auto-merge.
3. Configure the repository rules below, set the mode to `active`, run
   `npm run steward -- doctor`, then publish.

Active mode fails closed unless the default branch:

- is protected;
- requires at least one approving review;
- dismisses stale approvals;
- requires `repository-steward/digest-validation`;
- belongs to a repository with auto-merge enabled; and
- grants the configured reviewer write permission.

The GitHub App needs metadata read, administration read, contents write, pull
requests write, checks write, and issues write. Repository Steward creates the
branch and commit as the App, requests the human review, records a successful
validation check against the exact head SHA, and enables auto-merge. It never
submits a review or creates a commit as the configured user.

Publication branches include the logical date and a short configuration digest,
for example `repository-steward/digest/2026-11-24-0123456789ab`. A corrected
configuration can therefore supersede an unmerged daily PR without reusing or
rewriting its validated branch.

## Scheduling and alerts

The daemon keeps inspection scheduling separate and calculates the digest run at
06:30 in `America/Chicago`, including daylight-saving transitions. Override this
with `REPOSITORY_STEWARD_DIGEST_TIME` and
`REPOSITORY_STEWARD_DIGEST_TIMEZONE`. Review requests provide actionable GitHub
notifications; the central dashboard lists ready, draft, merged, no-change, and
failed digest runs.

For a daily acknowledgement workflow, use `active` mode. Draft PRs cannot
receive the final approval required for auto-merge. In active mode the App
requests the configured reviewer, so GitHub sends the normal review-request
notification; the human approval remains the acknowledgement action.

## Failure and recovery

Required-source failure produces no branch or PR. Optional-source failure is
retained in evidence. Publication keys contain repository, local date, and the
configuration digest, so retries reuse durable plans. Existing daily files are
never overwritten. A changed PR head fails reconciliation, and merged files are
verified byte-for-byte against the stored plan. Correct the cause and rerun; do
not delete production digest state to force a retry.

Back up PostgreSQL and `REPOSITORY_STEWARD_DIGEST_EVIDENCE_ROOT` together. Raw
responses are part of reproducibility evidence and should have the same retention
policy as publication records.
