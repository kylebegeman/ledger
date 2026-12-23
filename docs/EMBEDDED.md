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
| Embedded | a set of events in one file | an application on one computer |
| Connected | the same set, with a host that every computer syncs with | an application on several computers |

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
  test run, a commit, an explanation, a release, or a gap. It never changes, and it can expire.
- **Receipts** are meaningful units of completed or attempted work. They hold
  the request, the reasons, invariants, failed approaches, open work, and the
  checks that were seen to pass or fail.
- **Knowledge** is what should outlive the work: decisions, constraints,
  lessons, facts, and regressions.

Receipts and knowledge never expire. Neither do releases and gaps.

### One receipt for each change

`consolidateSession` turns activity into receipts without a model. Each commit
is one change, and what a conversation has not committed yet is one more. When a
commit takes most of that, its receipt becomes the commit's, and the rest gets a
new one. Running it again updates the same receipts.

A change keeps its receipt while Git moves it around:

- An amended or rebased commit is a new version of the same change. Git's author
  date says so, which `readCommits` records as `authoredAt`.
- It has landed once any version is seen on a landed branch, by anyone, or once a
  pull request took it there. Give `pullRequest` the `branch` it comes from, the
  `base` it goes into, and its `head`, the last commit that was pushed, which
  `pushedHead` finds. A commit that was made later or never pushed has not landed,
  and neither has one that went into another branch. Without a `branch` and a
  `base`, Ledger does not guess. Give the commit that merging made as
  `mergeCommit`, so it is not taken for more work.
- A commit that somebody else makes in the same checkout takes the conversation's
  changes too. Put the checkout into `origin.worktree` for that.
- A commit that somebody else wrote, and that was only pulled or rebased here, is
  nobody's work in this history. `readCommits` marks it as `foreign`.
- A file that was added and removed again is no longer part of it, and a renamed
  one goes on under its new name.
- `settleCheckout` compares what is still open with Git. It finds commits made on
  a branch that is not checked out any more, and records changes that were undone,
  so nobody waits for them to be finished.

### What Ledger saw and what people wrote

What consolidation observed is in fields of its own: the files, commits, checks,
and counts, with the activity they rest on in `evidence`. `observedStatements`
puts them into words, and `activityBehind` returns the activity.

The statements in a receipt are only ever what somebody wrote. During the work,
an agent explains it with `LedgerRecorder.explain`. Consolidation puts that into
the receipt of the change its run was busy with at that moment, once. Pass
`activeRun` while a run's work is not all recorded yet, and its explanations
wait. `annotateReceipt` adds to a particular receipt at any time.

An explanation is about what its run edited since it last explained or committed
something. When that work is committed in parts, the words go with most of its
files. Each statement names the explanation it came from in its own `evidence`,
so it can move, and what somebody changed or removed in between stays that way.
A run that edited nothing can still say something about the last change, unless
it gives it a `title`: that is then about something else, and gets a receipt of
its own. So do words that a receipt has no room for.

The `title` of the latest explanation names the receipt. An `outcome` holds until
the work goes on or lands, so a first try called attempted is completed once
somebody finishes it.

A title, outcome, request, or list of files or areas that somebody writes is
theirs from then on. The receipt names those fields in `authored`, and
consolidation leaves them alone. There is one exception: work that somebody
called finished can still land. Pass `authored: []` to `revise` to hand the
fields back. When somebody takes a commit out of a receipt, that commit gets one
of its own.

### When a check counts

A check counts for a receipt only when all of it ran after the last edit to its
files, so give commands their `durationMs`. A test that began before the final
change proves nothing about it. Once the work is committed, checks count until
the next edit to anything, since later ones test other work as well.

### How often it writes

Receipts are kept for good, and each revision holds the whole receipt. So
consolidation writes one only when the receipt would say something else, and
less and less often while the same work goes on. Counts and the time of a
repeated check can be up to a day old for work that is not committed yet. A
check that no longer counts is always taken back at once.

### Several computers

Whoever still has everything since a change began says what is in its receipt.
The others only add news, so they settle on the same receipts even when their
activity expired at different times.

When two receipts turn out to describe one change, one absorbs the other: it
takes over everything a person or agent wrote there, also when they write it
later, and an `absorbs` relation marks the other one as part of it for good.
Reverting the work does not bring the other one back.

## Observed, authored, or inferred

Every statement, and every activity, carries a `basis`:

- `observed`: a tool recorded it happening
- `authored`: a person, or an agent describing its own work, wrote it
- `inferred`: an interpretation nobody has checked

A record's `truth` says whether it still holds: `confirmed`, `unverified`,
`disputed`, `partially-superseded`, `superseded`, `reverted`, or
`invalidated`. The rules are the same on every replica:

- A person's knowledge starts confirmed, and an agent's starts unverified.
- A receipt is confirmed once its checks were observed passing, and no longer
  once its files are edited again.
- An agent can confirm a record only with evidence of a recorded passing check
  or commit. Otherwise `assess` fails with `confirmation-needs-evidence`.
- The latest judgment wins, whether it is an assessment or another record that
  supersedes, reverts, invalidates, or disputes this one. A judgment also names
  the ones its writer had seen and replaces them whatever their dates say, so a
  computer whose clock was wrong cannot have the last word forever.
- A record that was itself reverted or invalidated no longer affects others,
  except the ones it absorbed.
  Reverting a replacement brings back what it replaced. When records judge each
  other in a circle, none came first, so all of those judgments count and `truth`
  says `circular`.

## Storage

`openLedger` takes a `LedgerStore`. Three are included:

- `openSqliteStore`: one SQLite file through Node's built-in driver, with
  full-text search. Use this one for real histories. It needs Node 22.16 or
  newer, the first Node 22 release whose driver includes FTS5.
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
the oldest activity. Each computer decides for itself how long to keep activity,
and is not sent what it would drop again. After the first sync, nothing the host
would still take is removed; pass `keepUnsent` to wait for that first sync too.
`overBudget` is true when records alone exceed the limit.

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

A history is a set of events. An event's id is a hash of what it says, so two
computers that hold the same id hold the same event, wherever it came from, and
bringing two copies level means that each gets what it lacks.

```ts
import { createSyncHost, syncLedger } from "@kylebegeman/ledger/sync";

// On the host, behind the application's own sign-in:
const host = createSyncHost(hostLedger);
app.post("/pull", (request) => host.pull(request.body));
app.post("/push", (request) => host.push(request.body, permissionsOf(request.user)));
app.post("/compare", (request) => host.compare(request.body));

// On each computer:
const report = await syncLedger(ledger, { pull, push, compare });
if (report.rejected.length > 0) warn(report.rejected);
```

Each side first sends what is new since last time. Then both add up what they
hold. When the sums agree, the sync is done, which is almost always. When they
do not, the two list the parts that differ and send what is missing.

- **It checks the result, not the way there.** A lost message, a cloned disk, a
  host restored from a backup, and an old bundle all show as a different sum,
  and all are settled the same way. A computer never has to know what happened
  to it.
- **Interruption is safe.** Pages can be lost, repeated, or delayed. Applying
  one twice changes nothing.
- **Order does not matter.** Every view is a function of the set of events, so
  replicas with the same events show the same records, statuses, and labels.
- **One bad event holds up nothing else.** It is listed in `rejected` with the
  reason, `complete` is false until it goes through, and every sync tries again.
  `complete` is also false, with nothing in `rejected`, when other computers kept
  changing the host faster than this sync could follow. The next one goes on.
- **Clocks may disagree.** Events are ordered by a hybrid logical clock. One
  from more than five minutes ahead is kept but cannot move other clocks.
- **A host can have a host.** Any copy can serve others and sync with another.

`push` takes what a client may do: whether it may send `erasures`. Decide that
from who signed in, not from the page.

### What a client can and cannot do

Any client can add events. None can change or remove what is there: another
event under the same id does not match it and is refused. A client without
`erasures` cannot erase, claim that an event was erased elsewhere, or send
something late that would take the revisions written from it along. Work on one
page is bounded whatever it holds.

Hashes do not prove who wrote something. A client can add events that claim to
come from anyone, judge records wrongly, or claim a record's number with an
early date. So sign clients in and give access only to computers you trust with
the history. What a broken or hostile one wrote can be taken out again with
`erase({ events })`.

### Concurrent edits

When two computers edit one record, fields that only one of them changed merge,
and lists such as areas and invariants combine. A field both changed shows the
later value and is listed in `conflicts` with every candidate. `revise` then
requires a choice for it, so an unrelated edit cannot settle it by accident.
Values that consolidation wrote are not a disagreement: they give way to what
someone wrote. While people disagree about a title, the rest of the receipt is
still kept up to date. When two computers had already merged the same edits separately,
both count from that merge.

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

Erasing a receipt also erases the request and the explanations it was made from,
the receipts it absorbed, which hold the same words, and what was explained
during its work and is in no receipt yet. Whatever another receipt took over
from it, or from an erased conversation, goes from there as well. Its edits and
commands stay in the activity. Consolidation does not write it again. What is
explained or edited later is kept, and a commit made later from the same files
gets a receipt of its own.

`events` erases single events by id.

What remains is the event's id. It covers a random value that is erased with the
content, so it cannot be used to guess what the event said. Stores rewrite their
file to clear the text. If that was interrupted, or another process was using
the file, `status().uncleared` is true until the next erasure, `maintainLedger`,
or open finishes it.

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
