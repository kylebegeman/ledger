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
- Sync keeps several computers level through a host. A history is a set of
  events named by their content, so cloned disks, restored backups, and old
  bundles merge like anything else. Both sides add up what they hold to know
  that they are done. Concurrent edits merge by field.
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
  error codes: `confirmation-needs-evidence`,
  `history-erased`, `record-conflict`, `store-conflict`, and
  `sync-incompatible`.
- Anchor: `openLedger`, `LedgerStore`, `foldRecord`, `resolveTruths`, `applyPage`
- On conflict: Views must stay functions of the event set. Anything that
  depends on arrival order makes replicas disagree. Every change runs inside
  `transact` and must start from what the store holds. An event's id is a hash
  of its content, so nothing about it can change. A position in a store is that
  store's own business; never let meaning depend on one.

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
- An event's id is a hash of everything it says. Another event under a known id
  is refused, so a client can add to a history and never change it.
- Without permission to erase, a client cannot erase, whether it sends an
  erasure or says that events are gone already.
- A sync is done when both sides add up to the same, or when what differs was
  refused and is listed. Positions only make it faster.
- One event that cannot be accepted holds up nothing else.
- Text is redacted before it is hashed or stored.
- Erased content does not come back, including from a replica that was offline,
  and cannot be guessed from what is kept.
- Work on a page or a query grows no faster than its size allows, whoever sent
  it.
- Retention never removes receipts, knowledge, or activity the host would still
  take and has not received. A copy never takes activity older than its horizon.
- Consolidation replaces only what rests on activity it can see, and stops
  writing when nothing new was recorded, on one computer or on several.
- Consolidation never replaces what someone wrote. `authored` lists the fields
  that are theirs, and concurrent edits prefer them.
- A check confirms a receipt only when it began after the last edit to its files.
- Each change has one receipt that holds: every commit with all its versions, and
  one for whatever a conversation has not committed. A receipt that is taken into
  another one gives it everything a person or agent wrote.
- Work lands when a version of it is seen on a landed branch, or a pull request
  from its own branch into a landed one is merged with it. Nothing is attributed
  by guessing, and what somebody else wrote is no work of this history.
- An explanation goes into one receipt, once: the one with most of the files it is
  about. Every word in a receipt names the explanation it came from, so it can
  move or be erased, and one that a person removed does not come back.
- What an explanation calls a receipt, or says of its outcome, is worked out again
  like everything observed. Only what is written into a receipt is `authored`.
- A revision is kept for good, so consolidation writes one only when the receipt
  would say something else, within a budget per receipt.
- One receipt that cannot be written does not keep the others from it, and an
  erased one does not come back.
- An agent's confirmation without observed evidence never counts, on any
  replica.
- The entry points bundle into one file that loads nothing beside it.

## Verification

- `npx vitest run test/embedded`
- `npm run ci`

## Notes

Six independent reviews shaped this before anyone used it. The first two found
21 and 12 defects and the third 12 more, among them two ways to lose events
without any hostile client. Most had one cause: each replica had a numbered log,
so clones and restored backups put different events in the same places, and
every fix had to move places and account for the ones that were left. Events are
now named by their content and a history is only a set, which removed the
machinery instead of repairing it. D010 records the choice.

The fourth and fifth reviews found that design sound and nearly all of their 32
defects in consolidation. Uncommitted work was split into receipts by area, which
then had to be merged, split, and replaced. That lost words, called work landed
that was not, brought back what was reverted or erased, and let computers take
turns forever. Changes are now told apart by replaying the activity in
`timeline.ts`, with one receipt for everything uncommitted, and observed facts
and written statements live in separate fields.

The sixth confirmed that and found eight more ways to go wrong, all where words
and Git meet: an explanation stayed with the first commit when work was committed
in parts, a title or outcome from one was never revised, a merge counted for
commits it did not have, a colleague's rebased commit became the conversation's
work, erasing missed words that other receipts had taken over, and taking a
commit out of a receipt made consolidation write forever. Words now carry their
source, and names and outcomes are derived from it. Each defect of every review
has a test in `test/embedded/`.

The randomized convergence test had passed at first without ever creating a
record, later without ever expiring one, and once more after the redesign
because a sync repairs whatever went wrong before it. It now also compares both
sides right after every sync, uses a host that is a client of another host,
replays old bundles, and lets other computers write in between. A second one
does the same for receipts: three computers, people writing at any of them,
amended commits, renames, and commits by others, with checks that no word is
lost and every commit has a receipt that holds. It found what no written test
had, before and after the rewrite. Another one tells stories whose right ending is
known: which receipt each word belongs in, which commits landed, and what was
erased. It found a dozen more defects while the sixth review was being fixed. The
last one compares records that judge each
other with an index built from nothing.

On an M-series Mac with 60,000 edits and 3,000 receipts in a 143 MB SQLite
file, recording a turn took 1 ms, a briefing 16 ms, a search 7 ms, a sync with
nothing new under 1 ms, and finding and repairing one missing event 2 ms.
Sending the whole history to an empty host took 9 seconds.

Redaction found credential-shaped text in about 0.07% of the lines of a
1.1-million-line codebase, nearly all of it test fixtures.
