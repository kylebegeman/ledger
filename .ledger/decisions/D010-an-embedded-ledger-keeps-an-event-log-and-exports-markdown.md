---
id: "D010"
kind: "decision"
title: "An embedded Ledger keeps an event log and exports Markdown"
date: "2026-12-22"
updated: "2026-12-22"
status: "accepted"
areas:
  - "architecture"
  - "sync"
related:
  - "D001"
  - "D005"
  - "D006"
  - "D007"
docs:
  - "docs/EMBEDDED.md"
  - "docs/ARCHITECTURE.md"
---

# D010: An embedded Ledger keeps an event log and exports Markdown

## Context

Loom is adopting Ledger as the history of every project it hosts, on every
computer it runs on. Kyle asked for that on 2026-12-22, along with the changes
to Ledger it needs. The repository workflow does not fit that use:

- Records live in the repository, so a host would have to write into projects
  that never asked for it.
- Receipt ids are sequential and local, so two computers create the same id.
- The event stream tells clients to refresh and says nothing about what they
  missed.
- Recording every edit as a receipt would bury the useful ones.

D001 makes Markdown the source of truth. D006 retired repository federation
until a named adopter needed it, and Loom is that adopter.

## Decision

Ledger gains an embedded form beside the repository form.

1. Its source of truth is a set of events, held in storage the host chooses. An
   event's id is a hash of its content. Records, conflicts, and truth status are
   functions of the set, so replicas that hold the same events agree. Copies are
   compared by what their events add up to, and merged by exchanging the rest.
2. D001 still governs repositories. An embedded Ledger exports to the same
   Markdown records and imports them, so history never depends on the host.
3. Activity, receipts, and knowledge are separate levels. Activity can expire;
   the other two cannot.
4. Ledger owns the format, reconciliation, and redaction. The host owns storage
   location, transport, sign-in, and permissions. The package ships no network
   client or server for it.
5. Nothing in it calls a model. Consolidation is deterministic.
6. An agent cannot confirm its own claim without evidence a tool observed.
7. It ships as subpath exports that a host can bundle, with no new
   production dependency.

Rejected:

- **Syncing Markdown files.** Concurrent edits to one file need a merge tool,
  deleted text cannot be kept from coming back, and a missed change is
  invisible.
- **A CRDT library.** It would add a production dependency and an opaque
  format, and records change rarely enough that a field-by-field merge with
  visible conflicts is easier to trust.
- **A numbered log for each replica.** The first version had one, with a hash
  chain to find gaps. Every cloned disk and restored backup then put different
  events in the same places, and moving one of them aside, while keeping account
  of places whose content was erased or expired, lost events in two reviews in a
  row. A set has no places to disagree about.
- **Signed events.** D006's reasoning still holds: replicas of one Ledger trust
  each other, and ids already catch damage.
- **A separate package.** The two forms share records, path patterns, and the
  Markdown bridge, and would drift apart.

## Consequences

The package holds two storage models, and a change to record fields has to
consider both. Hosts must supply sign-in and decide which clients may erase. The
event format is versioned from the start, because old events stay in people's
histories.

## Revisit Criteria

Revisit if a second host needs transport that this package could share, if
replicas of one Ledger stop trusting each other, or if the two storage models
start to need different record fields.
