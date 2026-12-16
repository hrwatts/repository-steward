# Production Runbook

## Initial validation

1. Configure PostgreSQL and GitHub App installation credentials.
2. Keep `REPOSITORY_STEWARD_MUTATIONS_ENABLED=false`.
3. Run `npm run steward -- doctor`.
4. Start the daemon and confirm `/healthz` reports `status: ok`.
5. Verify the first run's coverage before trusting its findings.
6. Configure dashboard writes only after scan-only operation succeeds.
7. Keep `REPOSITORY_STEWARD_DIGEST_MODE=observe` until digest evidence has been reviewed.

## Routine checks

- `lastCompletedAt` advances at the configured interval;
- `lastError` remains null;
- every expected detector either completed or visibly failed;
- pending dashboard syncs converge;
- artifact manifests verify before evidence is archived;
- PostgreSQL backups complete and restore tests remain current.
- `nextDigestAt` advances daily, source snapshots have artifact manifests, and
  digest PR state converges with GitHub.

## Failure handling

- Authentication errors: stop; verify GitHub App installation scope and identity.
  Do not silently switch to a broader token.
- Rate limits: allow bounded retries to finish, then reduce scan concurrency or
  frequency. Do not loop aggressively.
- Partial collection: retain existing findings and investigate the failed API or
  detector; never mark findings resolved from the partial run.
- Dashboard conflict: preserve the issue body and audit metadata, correct the
  controlled manual block, and retry the same run.
- Database outage: stop scanning and restore PostgreSQL before resuming. Do not
  bootstrap an empty production ledger.
- Required digest source failure: leave the run failed with no PR, repair the
  source or configuration, and retry the same logical date.
- Digest head mismatch: do not reapprove or force-merge; close the changed PR,
  investigate the writer, and regenerate from a fresh default-branch SHA.

## Backup and recovery

Back up PostgreSQL and durable evidence storage together. Recovery is complete
only when inspections, observations, ledgers, sync metadata, and evidence manifests
refer to one consistent point in time.

## Mutation gate

Maintenance repairs remain disabled. The doctor rejects a global mutation
override. Research uses the separate [daily digest rollout](../daily-digests.md)
and only publishes inside the configured research directory.

The 09:00 Chicago Actions watchdog checks the dashboard, queue and latest
workflow results. It shares GitHub's scheduling dependency. An independent
monitor should verify those same signals and report when Actions is unavailable.
