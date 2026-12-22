---
id: "0204"
kind: "change"
title: "Embed Ledger in applications with sync and briefings"
date: "2026-12-22"
updated: "2026-12-22"
status: "landed"
areas:
  - "architecture"
  - "sync"
  - "agents"
files:
  - "README.md"
  - "docs/API.md"
  - "docs/ARCHITECTURE.md"
  - "docs/EMBEDDED.md"
  - "docs/PRODUCT.md"
  - "docs/ROADMAP.md"
  - "package.json"
  - "src/embedded/**"
  - "src/machine.ts"
  - "src/pathPatterns.ts"
  - "test/embedded/**"
symbols:
  - "openLedger"
  - "syncLedger"
  - "consolidateSession"
  - "buildBriefing"
  - "LedgerRecorder"
docs:
  - "docs/API.md"
  - "docs/ARCHITECTURE.md"
  - "docs/EMBEDDED.md"
  - "docs/PRODUCT.md"
  - "docs/ROADMAP.md"
docsImpact:
  status: "updated"
  reason: "EMBEDDED.md documents the embedded Ledger, and the architecture, API, product, roadmap, and README docs point to it."
  docs:
    - "docs/EMBEDDED.md"
    - "docs/ARCHITECTURE.md"
    - "docs/API.md"
    - "docs/PRODUCT.md"
    - "docs/ROADMAP.md"
    - "README.md"
commits: []
decisions:
  - "D010"
release: "v0.9.6"
---

# 0204: Embed Ledger in applications with sync and briefings

## Summary

`@kylebegeman/ledger/engine`, `/capture`, `/sync`, `/context`, and
`/repository` let an application keep a project's history itself. Activity,
receipts, and knowledge are separate levels over an append-only event log with
SQLite, file, and memory stores.

- Capture records requests, edits, commands, commits, and releases, redacts
  credentials, and consolidates activity into receipts without a model.
- Sync keeps several computers level through a host. It survives interruption,
  refuses history with holes, merges concurrent edits by field, and repairs a
  replica that was cloned or restored.
- Truth status follows confirmations, replacements, and reverts, and an agent
  cannot confirm its own claim without observed evidence.
- Context answers questions with sourced lines inside a token budget.
- Settings every replica follows, such as excluded paths, sync with the history.
- `importRepository` and `exportRepository` convert to and from Markdown.

## Why

Loom needs every project to have a Ledger on every computer, without writing
into repositories. Sequential receipt ids, repository discovery, and a refresh
stream without replay could not support that. Decision D010 records the choice
and the rejected alternatives.

## Changed Files

### Event log and stores

- Files: `src/embedded/**`, `src/machine.ts`, `test/embedded/**`
- Changed: The engine, three stores behind one contract, and their tests. New
  error codes: `confirmation-needs-evidence`, `history-diverged`,
  `history-erased`, `record-conflict`, `store-conflict`, and
  `sync-incompatible`.
- Anchor: `openLedger`, `LedgerStore`, `foldRecord`, `resolveTruths`, `applyPage`
- On conflict: Views must stay functions of the event set. Anything that
  depends on arrival order makes replicas disagree. Every change runs inside
  `transact` and must start from what the store holds. An event's id, content,
  and content hash never change; only its place in a log does. Refer to events
  by id, never by place.

### Path patterns

- Files: `src/pathPatterns.ts`
- Changed: Wildcards match in time proportional to path times pattern, instead
  of through a backtracking expression.
- Anchor: `wildcardMatches`
- On conflict: Patterns can arrive from another computer, so keep the bound.

### Package entry points

- Files: `package.json`
- Changed: Five subpath exports.
- Anchor: `./engine`
- On conflict: Keep the entry points free of assets, `import.meta`, the
  renderer, and MCP, and keep YAML in `/repository` alone. Checking a bundle's
  metadata missed that the engine loaded a CommonJS parser that an ES module
  bundle cannot run, so the test runs every bundle.

### Docs

- Files: `docs/EMBEDDED.md`, `docs/ARCHITECTURE.md`, `docs/API.md`,
  `docs/PRODUCT.md`, `docs/ROADMAP.md`, `README.md`
- Changed: The embedded guide, its place in the architecture, and pointers.
- Anchor: `Embedded Ledger`
- On conflict: Keep the limits stated in EMBEDDED.md, such as overwritten edits
  that cannot be recovered and secrets that redaction can miss.

## Behavior And UX Impact

Existing commands, records, and the reader behave as before. Applications can
embed Ledger with no new dependency.

## Invariants

- Replicas that hold the same events show the same records, statuses, labels,
  and conflicts, whatever order the events arrived in.
- An event is accepted only when every earlier event of its replica is
  accounted for and it follows the same history.
- When copies of a replica part, the client's events move to a log whose id
  follows from where they part, so every holder builds the same log. The move
  is one commit, and the host's log never changes.
- Sync reports `complete` only when nothing was left out.
- Nothing from a page is stored while two copies of a replica disagree.
- A replica never writes while its own later events are still arriving.
- Text is redacted before it is hashed or stored.
- Erased content does not come back, including from a replica that was offline,
  and cannot be guessed from what is kept.
- Work on a page or a query grows no faster than its size allows, whoever sent
  it.
- Retention never removes receipts, knowledge, or history the host has not
  acknowledged.
- Consolidation never replaces a statement or title that someone wrote.
- An agent's confirmation without observed evidence never counts, on any
  replica.
- The entry points bundle into one file that loads nothing beside it.

## Verification

- `npx vitest run test/embedded`
- `npm run ci`

## Notes

Two independent reviews reproduced 21 and then 12 defects, among them unnoticed
clones, content left behind after erasure, and pages that could stall a host.
Most of the second set had one cause: events were named by their place in a log,
so moving them meant rewriting every reference to them. Events now have
permanent ids, and a move changes places alone. Each defect has a test in
`test/embedded/durability.test.ts` or `capture.test.ts`.

The randomized convergence test had passed at first without ever creating a
record, and later without ever expiring one. The version here restores hosts
from backups, clones computers, crashes them between commits, and checks that
each of those happened and that nothing any computer held was lost. A longer
search found one more defect, a moved log that could drop content it alone held.
After the fix, 6,000 seeds ran without a difference.

On an M-series Mac with 60,000 edits and 3,000 receipts in a 148 MB SQLite
file, recording a turn took 1 ms, a briefing 36 ms, a search 3 to 6 ms, and a
sync with nothing new 1 ms. Sending the whole history to an empty host took 10
seconds.

Redaction found credential-shaped text in about 0.07% of the lines of a
1.1-million-line codebase, nearly all of it test fixtures.
