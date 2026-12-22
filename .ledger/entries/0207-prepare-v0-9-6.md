---
id: "0207"
kind: "change"
title: "Prepare v0.9.6"
date: "2026-12-22"
updated: "2026-12-22"
status: "landed"
areas:
  - "release"
files:
  - ".ledger/releases/v0.9.6.md"
  - "README.md"
  - "assets/readme/adopt.svg"
  - "docs/HANDOFF.md"
  - "docs/PUBLISHING.md"
  - "package-lock.json"
  - "package.json"
symbols: []
docs:
  - "README.md"
  - "docs/HANDOFF.md"
  - "docs/PUBLISHING.md"
docsImpact:
  status: "updated"
  reason: "Installation pins, publishing examples, and the handoff describe v0.9.6 and the embedded engine."
  docs:
    - "README.md"
    - "docs/PUBLISHING.md"
    - "docs/HANDOFF.md"
commits: []
related:
  - "0204"
  - "0205"
  - "0206"
release: "v0.9.6"
---

# 0207: Prepare v0.9.6

## Summary

Prepares v0.9.6 with the embeddable engine, the memory commands, the replayed
event stream, and the dependency updates. Updates installation pins and assigns
receipts 0204 through 0206 to the release.

## Why

Loom's project Ledgers need a published package. The work is additive: existing
Markdown repositories, commands, hooks, and the reader behave as before, so it
ships as a patch.

## Changed Files

### Version and release metadata

- Files: `package.json`, `package-lock.json`, `.ledger/releases/v0.9.6.md`, and
  receipts 0204 through 0206.
- Changed: package version 0.9.6, release assignment, and public notes.
- On conflict: keep package, lockfile, release record, and tag versions aligned.

### Setup and handoff

- Files: `README.md`, `docs/PUBLISHING.md`, `docs/HANDOFF.md`, `assets/readme/adopt.svg`
- Changed: setup and action pins use 0.9.6, the adoption artwork follows the
  version, and the handoff describes the embedded engine and its host.
- On conflict: regenerate artwork from its script and preserve historical versions.

## Behavior And UX Impact

The published CLI reports 0.9.6. There are no new production dependencies.

## Invariants

- The tag, package version, and release record agree.
- The release includes receipts 0204 through 0207.
- Tag publication uses the existing trusted-publishing workflow.

## Verification

- `npm run ci`
- `npm run release:build`
- `npm run readme:check`
- `node dist/cli.js ci --base origin/master --head HEAD`

## Notes

Pushing the `v0.9.6` tag publishes to npm. Kyle merges the pull request and
pushes the tag.
