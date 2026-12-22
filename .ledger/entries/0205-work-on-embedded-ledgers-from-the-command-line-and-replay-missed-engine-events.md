---
id: "0205"
kind: "change"
title: "Work on embedded Ledgers from the command line and replay missed engine events"
date: "2026-12-22"
updated: "2026-12-22"
status: "landed"
areas:
  - "cli"
  - "server"
files:
  - "docs/ARCHITECTURE.md"
  - "docs/COMMANDS.md"
  - "src/engine.ts"
  - "src/operations/definitions/memory.ts"
  - "src/operations/registry.ts"
  - "src/reader/runtime.ts"
  - "test/embedded/memoryCommands.test.ts"
  - "test/engine.test.ts"
  - "test/fixtures/operations-contract.json"
symbols:
  - "memoryStatusOperation"
  - "replayEvents"
docs:
  - "docs/ARCHITECTURE.md"
  - "docs/COMMANDS.md"
  - "docs/EMBEDDED.md"
docsImpact:
  status: "updated"
  reason: "The command reference is regenerated, EMBEDDED.md shows the memory commands, and ARCHITECTURE.md describes event replay."
  docs:
    - "docs/COMMANDS.md"
    - "docs/EMBEDDED.md"
    - "docs/ARCHITECTURE.md"
commits: []
decisions:
  - "D010"
related:
  - "0204"
release: "v0.9.6"
---

# 0205: Work on embedded Ledgers from the command line and replay missed engine events

## Summary

`ledger memory` works on an embedded Ledger file from the command line: status,
import, export, sync, brief, search, and handoff. The engine's `/events` stream
now carries event ids, so a client that reconnects gets what it missed or a
`resync` event telling it to reload.

## Why

An embedded Ledger should not need the application that wrote it. The commands
let someone read, move, and back up a history on its own. The event stream had
told clients to refresh without a way to know what they had missed while
disconnected.

## Changed Files

### Memory commands

- Files: `src/operations/definitions/memory.ts`, `src/operations/registry.ts`,
  `test/embedded/memoryCommands.test.ts`, `docs/COMMANDS.md`,
  `test/fixtures/operations-contract.json`
- Changed: Seven operations, the regenerated contract, and the command
  reference.
- Anchor: `memoryStatusOperation`, `withLedger`
- On conflict: Keep `workspace: "none"`. These commands take file paths, and
  that keeps them off the HTTP API.

### Event stream replay

- Files: `src/engine.ts`, `src/reader/runtime.ts`, `test/engine.test.ts`
- Changed: Ids on every event, a buffer of the last 256, and `resync`. The
  reader reloads on `resync`.
- Anchor: `replayEvents`
- On conflict: A client that may have missed something must receive the events
  or `resync`, never silence.

## Behavior And UX Impact

A reader left open while its engine restarts reloads itself. The contract gains
seven operations and changes none.

## Invariants

- The HTTP API never offers a command that takes a file path.
- `ledger memory export` never replaces a file.
- A reconnecting client gets every missed event or a `resync`.

## Verification

- `npx vitest run test/embedded/memoryCommands.test.ts test/engine.test.ts`
- `npx vitest run test/operations.test.ts test/commandReference.test.ts`
- `npm run ci`

## Notes

These operations have no MCP tools. A host that embeds Ledger offers its own,
scoped to the project in use.
