---
id: "0208"
kind: "change"
title: "Bring the README up to v0.9.6"
date: "2026-12-23"
updated: "2026-12-23"
status: "landed"
areas:
  - "docs"
  - "readme"
files:
  - "README.md"
  - "docs/EMBEDDED.md"
symbols: []
docs:
  - "README.md"
  - "docs/EMBEDDED.md"
docsImpact:
  status: "updated"
  reason: "The README and the embedding guide are the change."
  docs:
    - "README.md"
    - "docs/EMBEDDED.md"
commits: []
related:
  - "0202"
  - "0204"
  - "S0009"
---

# 0208: Bring the README up to v0.9.6

## Summary

Brings the README up to v0.9.6 after checking every command and claim against
the published package. The embedded section now shows a working example with
its real output, the five entry points, and `ledger memory`. The README also
covers earlier features it had left out: `doctor`, `update`, decisions and
backlog items, changelog migration, and release records.

## Why

Kyle asked for a full pass on the README against the latest release. The
v0.9.6 section opened an empty store and asked it for a briefing, so the
example returned an empty string and never showed how history gets recorded.
`ledger memory` was not mentioned, and the public changelog was shown without
saying how a version gets into it.

## Changed Files

### README.md

- What changed: the embedded example, its output, entry points, and command-line
  use; setup review and `doctor`; changelog migration; finishing a receipt with
  `update`; symbol languages; the other record kinds; reader visit markers and
  view shortcuts; the release record flow; confirmed MCP writes and the local
  server's reconnect behavior; the navigation and documentation table.
- Anchor: `Inside your own application`, `For agents and tools`
- On conflict: Rerun the embedded example and keep the printed briefing equal to
  its output. Keep pins on the latest published version and copy free of em
  dashes.

### docs/EMBEDDED.md

- What changed: the SQLite store's Node floor.
- Anchor: `Storage`
- On conflict: Keep the floor at the first Node release whose built-in driver
  includes FTS5, unless the store stops needing it.

## Behavior And UX Impact

Documentation only. Readers can copy the embedded example and get the briefing
shown below it, and hosts learn that the SQLite store needs Node 22.16.

## Invariants

- Every README command runs as written against the pinned version.
- The embedded example prints exactly the briefing shown below it.
- The README pins the latest published version in every install command and in
  the action reference.

## Verification

- `npm run ci`
- `npm run readme:check`
- `node dist/cli.js ready`
- The README setup, no-hooks, migration, release, and `ledger memory` commands
  were run in scratch repositories with `@kylebegeman/ledger@0.9.6` from npm.
- The embedded example was extracted from the README, run, compared with the
  printed briefing, and typechecked with `--strict`.
- Both file-backed stores were opened on Node 22.0, 22.13, 22.14, 22.15, 22.16,
  22.17, and 24.0.

## Notes

`openSqliteStore` fails on Node 22.13 through 22.15 with `no such module: fts5`,
and before 22.3 with `process.getBuiltinModule is not a function`, while the
package declares Node 22 or newer. The CLI and the file store work on all of
them. This change documents the floor; a clearer error belongs in the store.

Running `ledger migrate changelog` twice imports the same files again under
suggested ids. The README says to run it once.
