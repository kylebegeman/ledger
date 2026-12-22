# Embedded Ledger

An embedded Ledger is change memory for an application that hosts projects: an
editor, an agent runner, or a build service. It records activity as it happens,
turns it into receipts, keeps several computers level, and answers what an
agent should know before it changes something.

It needs no repository, writes nothing into one, and calls no model. The
Markdown workflow in the rest of these docs is unchanged and does not use it.

## The three modes

| Mode | Source of truth | Used by |
| --- | --- | --- |
| Repository | Markdown under `.ledger/`, in Git | the CLI, MCP server, and reader |
| Embedded | an append-only event log in one file | an application on one computer |
| Connected | the same log, with a host that every computer syncs with | an application on several computers |

Records move between them. `importRepository` reads a repository's Markdown
into an embedded Ledger, and `exportRepository` writes an embedded Ledger as
ordinary Markdown records.

## Entry points

| Import | Contents |
| --- | --- |
| `@kylebegeman/ledger/engine` | `openLedger`, the stores, and retention |
| `@kylebegeman/ledger/capture` | `LedgerRecorder`, consolidation, Git recovery, redaction, and the capture policy |
| `@kylebegeman/ledger/sync` | `syncLedger`, `createSyncHost`, pages, and bundles |
| `@kylebegeman/ledger/context` | briefings, handoffs, reviews, changelogs, and investigations |
| `@kylebegeman/ledger/repository` | `importRepository` and `exportRepository` |

They load no assets and read nothing relative to their own files, so a host can
bundle them into a single file. They use Node 22 or newer and no native addons.
`/repository` also needs the `yaml` package, which is CommonJS on Node. Bundling
it into an ES module needs a bundler that supplies `require`.

```ts
import { openLedger, openSqliteStore } from "@kylebegeman/ledger/engine";
import { consolidateSession, LedgerRecorder } from "@kylebegeman/ledger/capture";
import { buildBriefing } from "@kylebegeman/ledger/context";

const ledger = await openLedger({ store: openSqliteStore({ path: "history.sqlite" }) });
const origin = {
  actor: { kind: "agent", provider: "claude", model: "opus" },
  session: "session-1",
  run: "run-1",
} as const;

const recorder = new LedgerRecorder(ledger, { origin });
await recorder.request("Retry failed uploads");
await recorder.edit({ files: [{ path: "src/upload.ts", kind: "modified" }] });
await recorder.command({ text: "npm test", exitCode: 0 });
await consolidateSession(ledger, { session: "session-1" });

const { text } = await buildBriefing(ledger, { files: ["src/upload.ts"], task: "Resume uploads" });
```

## Three levels of history

- **Activity** is one thing that happened: a request, an edit, a command, a
  test run, a commit, a release, or a gap. It never changes, and it can expire.
- **Receipts** are meaningful units of completed or attempted work. They hold
  the request, the reasons, invariants, failed approaches, open work, and the
  checks that were seen to pass or fail.
- **Knowledge** is what should outlive the work: decisions, constraints,
  lessons, facts, and regressions.

Receipts and knowledge never expire. Neither do releases and gaps.

`consolidateSession` turns activity into receipts without a model. A commit
closes a unit of work. Edits that are not committed yet are grouped by the part
of the project they touch, and small groups from the same run join the work
they accompany. Running it again updates the same receipts. It replaces only
what it observed: a title, reason, or decision that a person or agent wrote
stays as written.

A check counts for a receipt only when it ran after the last edit to that work.
A test that passed before the final change proves nothing about it.

`annotateReceipt` adds the explanation, during the work or after it.

## Observed, authored, or inferred

Every statement carries a `basis`:

- `observed`: a tool recorded it happening
- `authored`: a person, or an agent describing its own work, wrote it
- `inferred`: an interpretation nobody has checked

A record's `truth` says whether it still holds: `confirmed`, `unverified`,
`disputed`, `partially-superseded`, `superseded`, `reverted`, or
`invalidated`. The rules are the same on every replica:

- A person's knowledge starts confirmed, and an agent's starts unverified.
- A receipt is confirmed once its checks were observed passing.
- An agent can confirm a record only with evidence of a recorded passing check
  or commit. Otherwise `assess` fails with `confirmation-needs-evidence`.
- The latest judgment wins, whether it is an assessment or another record that
  supersedes, reverts, invalidates, or disputes this one. A judgment also names
  the ones its writer had seen and replaces them whatever their dates say, so a
  computer whose clock was wrong cannot have the last word forever.
- A record that was itself reverted or invalidated no longer affects others.
  Reverting a replacement brings back what it replaced.

## Storage

`openLedger` takes a `LedgerStore`. Three are included:

- `openSqliteStore`: one SQLite file through Node's built-in driver, with
  full-text search. Use this one for real histories.
- `openFileStore`: a readable JSON Lines journal, for small histories and tools
  without SQLite. Each line has a checksum. It is loaded into memory.
- `MemoryLedgerStore`: for tests and previews.

A store applies one batch atomically and decides nothing about meaning, so an
application can write its own over a database it already has. Files are created
with owner-only permissions. Several processes can write to one store: each
change is worked out against the state it commits to, and starts over when
another process got there first.

The included stores answer on the calling thread. Reads and writes take
milliseconds, and long jobs such as rebuilding an index pause between batches so
a server stays responsive. Use a small `maxEvents` in `syncLedger` when a host
shares its thread with interactive work.

The index is derived. `rebuildIndex()` recomputes it from the events, and it is
rebuilt on open when its format changes.

`maintainLedger` applies retention: `activityDays`, `detailDays` for patches and
output, and `maxBytes`. When space runs out, the oldest detail goes first, then
the oldest activity. Pass the `acknowledged` value from the last sync and
nothing the host does not have is removed. `overBudget` is true when records
alone exceed the limit.

Patches and output are stored once per distinct content and compressed.

## What is recorded

`LedgerRecorder` applies the project's policy to everything a host reports:

- Files such as `.env`, keys, and credentials are recorded by name, never by
  content. So are binaries, lockfiles, and generated output.
- `exclude` patterns are not recorded at all. A file renamed out of one appears
  as a new file without its diff.
- Commands that only read, such as `ls` and `git status`, are skipped.
- Output is kept only for failed commands, and only the end of it.

Text is redacted for credentials before it is hashed and stored, whichever way
it arrives. Redaction looks for known token formats, private keys, URL
passwords, authorization headers, and values assigned to secret-looking names.
It cannot recognize every secret, so it reduces the risk rather than removing
it. Use `exclude` for files that must never be recorded.

## Gaps

A recorder that was not running cannot know everything. `resumeCapture`
compares a checkout with the state it saved last. Commits come back from Git,
and so do the newest version tags, as releases.
When uncommitted files changed, the branch was rewritten, or Git no longer has
the last commit it saw, it records a `gap` activity, and briefings mention it. Edits that were overwritten while nothing
was recording are gone, and Ledger says so instead of looking complete.

## Sync

Each replica writes its own log, numbered from 1 without holes. A replica
knows exactly what it is missing, and syncing is a matter of sending the rest.
An event's id and content never change. Its place in a log can.

```ts
import { createSyncHost, syncLedger } from "@kylebegeman/ledger/sync";

// On the host, behind the application's own sign-in:
const host = createSyncHost(hostLedger);
app.post("/pull", (request) => host.pull(request.body));
app.post("/push", (request) => host.push(request.body, permissionsOf(request.user)));
app.post("/links", (request) => host.links(request.body));

// On each computer:
const report = await syncLedger(ledger, { pull, push, links });
if (!report.complete) warn(report);
```

- **Interruption is safe.** Pages can be lost, repeated, or delayed. Applying
  one twice changes nothing.
- **Order does not matter.** Every view is a function of the set of events, so
  replicas with the same events show the same records, statuses, and labels.
- **Missing history is refused.** Events after a hole are not accepted, and the
  hole is reported in `gaps`. One replica that cannot continue does not hold up
  the others, and `complete` is false whenever something was left out.
- **Altered events are refused.** Each carries a hash of its content and a link
  to everything before it. Hashes catch damage and mix-ups. They do not prove
  who wrote something, so the host has to know its clients.
- **Copied replicas repair themselves.** When a disk is cloned or an old backup
  restored, two copies can put different events in the same places. The next
  sync finds where they part. The host's events keep the places, and the
  client's move to a log of their own and are sent as well, whoever wrote them.
  Every computer that holds the moved events gives that log the same id, so
  none are sent twice. A host restored from a backup gets its lost history back
  from its clients the same way. The report lists what moved in `moved`.
- **Clocks may disagree.** Events are ordered by a hybrid logical clock. One
  from more than five minutes ahead is kept but cannot move other clocks.

`push` takes what a client may do: the `replicas` it may write for, or `any`,
and whether it may send `erasures`. Decide both from who signed in, not from
the page. A computer whose events moved also needs `any`, because they go to a
new log. A client limited to its own replicas cannot pass on history it holds
for another computer, such as a bundle restored from one that was lost. A
refused erasure stops that client's later history too, so let a client erase
only when the host accepts it.

When two computers edit one record, fields that only one of them changed merge,
and lists such as areas and invariants combine. A field both changed shows the
later value and is listed in `conflicts` with every candidate. `revise` then
requires a choice for it, so an unrelated edit cannot settle it by accident.

Records have global ids. Labels such as `R12` are for people. If two computers
hand out one number while offline, the earlier claim keeps it and the other
gets a suffix.

`setSetting` stores a choice that every replica should follow, such as which
paths to leave out. The application gives it meaning. Erasing a conversation
does not undo settings made in it.

## Erasing

`erase` removes conversations, sessions, or records here and on every replica
that syncs. Later arrivals that match are dropped, so a computer that was
offline cannot bring them back, and new work in an erased conversation is
refused with `history-erased`.

Each revision of a record holds the whole record, so when one came from an
erased conversation, the revisions written after it go too. Earlier ones stay.
`activityPaths` erases recorded edits of matching files; receipts that list
such a file keep its name, and `records` erases those.

What remains is a place in the log, the event's id, and a short hash. Events
are salted, so the hash cannot be used to guess the content. Stores rewrite their file to clear
the text, and finish that on the next open if it was interrupted.

Erasure cannot reach a bundle or export that was already made.

## Asking questions

| Question | Function |
| --- | --- |
| What should I know before this task? | `buildBriefing` |
| Where does the project stand? | `buildHandoff` |
| What happened while I was away? | `reviewPeriod` |
| Why is this here, and what changed it? | `traceSubject` |
| What relies on this decision? | `dependentsOf` |
| When did this check last pass, and what changed since? | `investigateRegression` |
| What did we believe then? | `reconstructAt` |
| What landed between two releases? | `buildChangelog` |

A briefing fits a token budget, names the record behind every line, leaves out
records that no longer hold, and marks unverified ones. An unrelated task gets
an empty briefing.

## From the command line

`ledger memory` works on an embedded Ledger file, given with `--store` or
`LEDGER_STORE`:

```sh
export LEDGER_STORE=~/history/project.sqlite
ledger memory import --repository github.com/owner/name
ledger memory brief "Resume uploads" --file src/upload.ts
ledger memory sync --with /Volumes/Shared/project.sqlite
ledger memory export --markdown ./ledger-export
```

See [COMMANDS.md](COMMANDS.md) for every flag. These commands take file paths,
so the HTTP API does not offer them.
