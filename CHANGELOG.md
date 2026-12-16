# Changelog

## 0.3.0

- Schedule cloud research and reconciliation with encrypted checkpoints and one open review per repository.
- Track failures, delayed reviews, declined PRs and queued evidence separately from maintenance findings.

- Added deterministic RSS/Atom, Crossref, PubMed, arXiv, and GitHub release digest collection.
- Added fixed scoring, deduplication, source snapshots, manifests, and byte-stable Markdown rendering.
- Added durable digest publication state, webhook delivery deduplication, and multi-installation inventory support.
- Added separately gated observe, draft, and active GitHub PR publication with native review and auto-merge.
- Added the 06:30 America/Chicago digest scheduler and dashboard publication projection.
- Replaced full per-candidate repository manifests with compact, reviewable v2 receipts while retaining complete ledgers in configuration-addressed, SHA-256-verified evidence storage.
- Added configuration-addressed publication branches and explicit same-day PR supersession.

## 0.2.0 - 2026-11-23

- Added detector-declared collection prerequisites and fixed unknown-file handling.
- Added an explicit superseded lifecycle for detector-version transitions.
- Added an explicit monotonic R0-R6 risk model.
- Added content-addressed evidence manifests and certificate artifacts.
- Added paginated, bounded-retry GitHub reads with fail-closed authentication.
- Added a PostgreSQL-locked scheduler daemon, health endpoints, and operator CLI.
- Added a pilot evidence report that cannot automatically approve the mutation gate.
- Added reproducible non-root containers and a turnkey Compose deployment.
- Hardened CI with frozen installs, concurrency controls, and commit-pinned actions.
