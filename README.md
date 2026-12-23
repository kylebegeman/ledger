<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/ledger-logo-dark.svg">
  <img src="./assets/ledger-logo.svg" alt="Ledger" width="320" height="96">
</picture>
</h1>

**Change memory that lives in your repository.**

Keep the why, the constraints, and the verification next to the code.<br>
Ledger turns Markdown receipts into context for coding agents and a browsable history for your team.

<a href="https://www.npmjs.com/package/@kylebegeman/ledger"><img alt="npm version" src="https://img.shields.io/npm/v/@kylebegeman/ledger?style=flat&color=385c80&label=npm"></a>
<a href="https://github.com/kylebegeman/ledger/actions/workflows/ci.yml?query=branch%3Amaster"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/kylebegeman/ledger/ci.yml?branch=master&style=flat&label=CI"></a>
<img alt="Node 22 or newer" src="https://img.shields.io/badge/node-%E2%89%A522-596579?style=flat">
<a href="./LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-596579?style=flat"></a>

### [Explore the live example](https://kylebegeman.github.io/ledger/)

[Quick start](#quick-start) · [How it works](#how-it-works) · [The reader](#the-reader) · [In CI](#in-ci) · [Agents and tools](#for-agents-and-tools) · [Embed it](#inside-your-own-application) · [Documentation](#documentation)

</div>

<br>

<a href="https://kylebegeman.github.io/ledger/">
<picture>
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="./assets/readme/overview.png">
  <source media="(prefers-reduced-motion: reduce)" srcset="./assets/readme/overview-light.png">
  <img src="./assets/readme/reader-tour.gif" alt="A recorded tour of Ledger reading its own repository: scroll the overview, filter records, inspect a receipt, and browse the timeline.">
</picture>
</a>

<p align="center">
  Real records. Real interactions. This is Ledger's own project history.<br>
  <a href="./assets/readme/reader-tour.mp4">Watch the full-quality recording</a> ·
  <a href="https://kylebegeman.github.io/ledger/?view=records">Browse the records</a> ·
  <a href="https://kylebegeman.github.io/ledger/changelog/">Read the public changelog</a>
</p>

## Why Ledger

A diff shows that the retry limit changed. A receipt explains why it is five,
which queue timeout depends on it, and the test that proves it still works.
The next person or agent can read that context before touching the file.

- **Carry context between sessions.** Hooks for Claude Code, Codex, and Cursor
  track edited files and draft receipts. The agent finishes the reasoning while
  the work is still fresh.
- **Ask about the code you are changing.** Retrieve history by file, symbol,
  or topic, with invariants and verification inside a token budget.
- **Review the evidence with the change.** Receipts live in the pull request.
  CI checks their structure, file coverage, and docs impact.
- **Own the history.** Plain Markdown under `.ledger/`, committed with your
  code. No account or hosted service required. Your durable guides stay in `docs/`.

Building an editor, an agent runner, or a build service? Ledger can also
[run inside your application](#inside-your-own-application), with its own
storage and sync between computers.

## Quick start

Requires **Node 22 or newer**. From the root of an existing Node project:

```bash
npm install --save-dev @kylebegeman/ledger
npx ledger adopt
npx ledger hooks install --host claude-code --command "npx ledger" --import-agents
npx ledger skills install
npx ledger agents --write
```

`adopt` creates `.ledger/`, infers source paths and checks from the tracked
repository, and leaves your hand-written docs in place. For a new project
with a docs scaffold, use `npx ledger init --with-docs` instead.

Review the inferred settings in `.ledger/config.yaml`, then commit `.ledger/`
with the hook settings, skill, and agent instructions these commands wrote.
`adopt` already added the derived files to `.gitignore`.

Start a new agent session and work as usual. Open the growing history with:

```bash
npx ledger serve --watch
```

If something looks off, `npx ledger doctor` checks the setup, including the
hooks. `npx ledger doctor --fix` rebuilds derived files and never edits records.

<details>
<summary><strong>Using Codex or Cursor</strong></summary>

Replace the Claude Code hook command above with the one for your host. You can
install more than one host in the same repository.

```bash
# Codex
npx ledger hooks install --host codex --command "npx ledger" --launcher

# Cursor
npx ledger hooks install --host cursor --command "npx ledger"
```

For Codex, trust the hooks through `/hooks` in the CLI or the Hooks page in
the app's settings, then start Codex at the project root. The generated
launcher keeps the hook command stable across Ledger upgrades.

Claude Code and Codex announce a drafted receipt at the next prompt; Cursor
announces it when the next session starts.

</details>

<details>
<summary><strong>Using Ledger in a Go, Rust, Python, Swift, or other repository</strong></summary>

Run a pinned package through npx. The project itself does not need a
`package.json`; the machine still needs Node.

```bash
npx --yes @kylebegeman/ledger@0.9.6 adopt
npx --yes @kylebegeman/ledger@0.9.6 hooks install --host claude-code --command "npx --yes @kylebegeman/ledger@0.9.6" --import-agents
npx --yes @kylebegeman/ledger@0.9.6 skills install
npx --yes @kylebegeman/ledger@0.9.6 agents --write
npx --yes @kylebegeman/ledger@0.9.6 serve --watch
```

For Codex, use `--host codex --launcher` instead of
`--host claude-code --import-agents`; for Cursor, use `--host cursor`.
Keep the pinned `--command` so every contributor runs the same package.

<img src="./assets/readme/adopt.svg" alt="Ledger adopting a Go service: inferred source roots, generated-code exclusions, and a proposed verification allowlist.">

</details>

<details>
<summary><strong>Bringing an existing changelog</strong></summary>

Copy a folder of Markdown changelogs into Ledger records. Preview it first:

```bash
npx ledger migrate changelog docs/changelog --dry-run
npx ledger migrate changelog docs/changelog
```

The original files stay where they are. To point `docs/changelog/...` paths in
your docs at the new records, add `--rewrite-docs` to the second command. Run
it once: a second run imports the same files again.

</details>

<details>
<summary><strong>Working without hooks</strong></summary>

Create a receipt from your diff:

```bash
npx ledger new "Add jitter to webhook retries" --from-diff --area billing
```

Open the generated Markdown and fill in the summary, why, changed files,
invariants, verification, and docs impact. `ledger update` can do the same
from a script or an agent, for example with `--section "Why=..."`. Then check
the receipt and mark it landed:

```bash
npx ledger ready
npx ledger update 0001 --status landed
npx ledger ci
```

</details>

## How it works

**Read the context. Make the change. Leave a receipt.** The next change starts
with what the previous one learned.

<img src="./assets/readme/loop.svg" alt="The capture loop: read context, track edits, draft a receipt, finish it, check the pull request, and carry the knowledge into the next change.">

A receipt connects a change to its files, symbols, decisions, and docs. It
records what must stay true and how the work was verified. Hooks draft the
structure from the diff; the agent or author supplies the explanation.

Drafts name the symbols a diff touched in TypeScript, JavaScript, Go, Rust,
Python, and Swift, plus Markdown headings. With the `typescript` package
installed, TypeScript and JavaScript use its parser instead of pattern matching.

Before editing a file, ask for its context:

```bash
npx ledger packet src/billing/webhooks.ts --budget 1200
```

<img src="./assets/readme/packet.svg" alt="A real packet for billing/webhooks.ts, with file-specific conflict rules, invariants, verification, and the related decision.">

<details>
<summary><strong>See what the agent receives at each step</strong></summary>

At session start, Ledger gives the agent bounded context for files already
changed in the working tree:

<img src="./assets/readme/agent-session-start.svg" alt="Session-start context with the Ledger commands and the rules for the files in play.">

After the turn, the hook drafts a receipt. The next notice names that draft
so the agent finishes it instead of creating a duplicate. Claude Code and
Codex show the notice at the next prompt; Cursor shows it next session.

<img src="./assets/readme/agent-draft-notice.svg" alt="The hook's draft path and the notice asking the agent to finish it.">

`ledger ready` catches unfinished titles, TODOs, placeholders, and missing
required content. Run it before marking a receipt landed; `ledger ci` does
not run this readiness check.

<img src="./assets/readme/ready.svg" alt="The readiness check failing on an unfinished draft, then passing after the missing content is written.">

The [architecture guide](./docs/ARCHITECTURE.md) covers hooks, compaction,
session expiry, and verification evidence.

</details>

<details>
<summary><strong>Record decisions, future work, and notes</strong></summary>

Receipts are one kind of record. The others use the same Markdown and show up
in the same packets, search, and reader.

| Record | Command |
| --- | --- |
| A choice that should guide later work | `ledger decision new "Cap webhook retries at five" --area billing` |
| Work to do later | `ledger backlog new "Add jitter to retries" --area billing` |
| A receipt that starts from that backlog item | `ledger promote B001 --from-diff` |
| Something learned while working | `ledger session note "The queue timeout is 90 seconds"` |
| A product finding | `ledger feedback "Retry docs are hard to find" --area docs` |

Hooks start a session for the agent. Without them, run `ledger session start`
before the first note.

</details>

<details>
<summary><strong>Read a receipt and its Markdown source</strong></summary>

This example comes from the billing demo used to generate the terminal output
above. The same source becomes a readable document with linked evidence:

<p align="center"><img src="./assets/readme/receipt.png" width="600" alt="The webhook retry receipt, with its summary, invariants, verification, files, and linked decision."></p>

```markdown
---
id: "0001"
kind: "change"
title: "Retry failed invoice webhooks with backoff"
date: "2026-08-14"
updated: "2026-08-14"
status: "landed"
areas:
  - "billing"
files:
  - "src/billing/webhooks.ts"
  - "test/webhooks.test.ts"
symbols:
  - "maxAttempts"
  - "retryDelayMs"
docs:
  - "docs/billing.md"
docsImpact:
  status: "updated"
  reason: "The billing doc explains webhook retries."
  docs:
    - "docs/billing.md"
decisions:
  - "D001"
---

# 0001: Retry Failed Invoice Webhooks With Backoff

## Summary

Failed invoice webhooks retry with exponential backoff, capped at one minute,
and stop after five attempts.

## Why

Customers missed invoice events when their endpoint restarted during a deploy.

## Changed Files

### src/billing/webhooks.ts

- What changed: `maxAttempts` and `retryDelayMs` schedule the retries.
- Anchor: `retryDelayMs`
- On conflict: Keep the one minute cap; the queue visibility timeout assumes it.

### test/webhooks.test.ts

- What changed: pins the attempt limit and the cap.
- Anchor: `caps retries`
- On conflict: Update the test only with a receipt that changes the limit.

## Behavior And UX Impact

Transient delivery failures retry automatically, up to five attempts.

## Invariants

- Retries stop after `maxAttempts` (5).
- A retry never waits longer than 60 seconds.

## Verification

- `npm test`

## Notes

The queue visibility timeout is 90 seconds.
```

</details>

## The reader

Move from the shape of a project to the evidence behind a single change.

| View | What you can do |
| --- | --- |
| **[Overview](https://kylebegeman.github.io/ledger/)** | Catch up on recent changes, activity, releases, open work, and health signals. Select a count or chart bar to explore its records. |
| **[Records](https://kylebegeman.github.io/ledger/?view=records)** | Search and filter by type, status, area, release, tag, or quality signal. Open a receipt beside the list and step through the results. |
| **[Timeline](https://kylebegeman.github.io/ledger/?view=timeline)** | Read the project's history in month groups, with the same search and filters. |

<a href="https://kylebegeman.github.io/ledger/?view=records&record=0133"><img src="./assets/readme/records.png" alt="The Records view with a receipt open beside the history, showing its rationale and verification."></a>

Follow a file or symbol to every record that names it. Open linked decisions
and backlinks, expand the relationship map, or copy a record's link, path, and
`ledger packet` command. The command palette finds records, files, symbols,
and areas without leaving the keyboard. When you return, records that changed
since your last visit are marked.

**Keyboard:** `/` search · `⌘K` / `Ctrl+K` palette · `j` / `k` move ·
`o` open · `[` / `]` previous / next · `g` then `o` / `r` / `t` switch views ·
`?` all shortcuts.

<details>
<summary><strong>Still views: overview, timeline, and command palette</strong></summary>

The theme follows your system until you choose Light or Dark. Your choice
persists across visits.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/overview.png">
  <img src="./assets/readme/overview-light.png" alt="Ledger's overview with recent changes, activity, releases, open work, health, and areas.">
</picture>

<img src="./assets/readme/timeline.png" alt="The timeline groups records under month headings and keeps their dates easy to scan.">

<p align="center"><img src="./assets/readme/palette.png" width="720" alt="The command palette searching this repository for drafted receipts."></p>

</details>

### Share the history

```bash
npx ledger render                    # static reader in .ledger/dist/
npx ledger serve --watch              # local reader, rebuilt as records change
npx ledger render --profile public    # released versions and their Public Notes
```

The reader loads no external fonts or scripts. Host the generated directory
on any static server. Small catalogs also work directly from disk; HTTP
enables ranked search and loads detail chunks for larger catalogs.

The **[public changelog](https://kylebegeman.github.io/ledger/changelog/)**
includes release permalinks and an Atom feed. It contains only released
versions and their Public Notes, with internal paths, symbols, and invariants
removed. The full reader includes the repository's internal records.

<a href="https://kylebegeman.github.io/ledger/changelog/"><img src="./assets/readme/changelog.png" alt="The public changelog, with a version index beside the release notes."></a>

Released versions come from release records. Collect the receipts that landed
since the last one:

```bash
npx ledger unreleased
npx ledger release v1.2.0 --include-unreleased --assign --status released --write
```

`--assign` writes the version back to those receipts. Edit the Public Notes in
`.ledger/releases/v1.2.0.md` for your readers, then render the public profile.
`npx ledger release notes v1.2.0` prints the same notes for a GitHub Release.
Tagging and publishing your package stay in your own release process.

The [publishing guide](./docs/PUBLISHING.md) includes GitHub Pages workflows
and explains `--site-url`. This repository's example is rebuilt from `master`.

## In CI

Check the history alongside the code. The action validates records, audits
docs, and checks receipt coverage and docs impact for the pull request.

```yaml
name: ledger
on: pull_request
jobs:
  ledger:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: kylebegeman/ledger@v0.9.6
        with:
          command: npx --yes @kylebegeman/ledger@0.9.6
```

Coverage checks configured paths. With `git.coverage: current`, a changed
source file needs a receipt in the same change set. `adopt` starts with `any`,
which accepts an earlier receipt naming that file, so you can adopt Ledger
incrementally. Review the inferred paths and verification allowlist in
`.ledger/config.yaml`.

<details>
<summary><strong>See a failing check and enable a PR summary comment</strong></summary>

<img src="./assets/readme/ci.svg" alt="Ledger CI reporting that a changed source file has no receipt, with a GitHub annotation.">

Add `comment: "true"` to the action's inputs and `pull-requests: write` to
the job's permissions for one summary comment updated on each run. Fork
pull requests whose tokens cannot write get a notice instead.

</details>

## For agents and tools

The CLI, the TypeScript library, the local HTTP API, and the MCP server work
from the same records and the same operations. Start with a focused query
instead of loading the whole catalog:

| Task | Command |
| --- | --- |
| Understand a file | `ledger packet src/billing/webhooks.ts --budget 1200` |
| Find context by topic | `ledger search-packet "webhook retries" --budget 1600` |
| List matching records | `ledger query --symbol retryDelayMs` |
| Review a change set | `ledger context --base origin/master --head HEAD` |
| Resolve a conflict | `ledger conflict src/billing/webhooks.ts` |
| Find stale references | `ledger stale --check` |
| Record verification evidence | `ledger verify --run` |
| Finish or correct a record | `ledger update 0001 --section "Why=..."` |

Use your configured Ledger command, such as `npx ledger`, for the examples
above. Retrieval and check commands accept `--json` for structured results.
`verify --run` executes only commands on the allowlist in `.ledger/config.yaml`.

- **MCP:** `ledger mcp` over stdio, or `/mcp` on `ledger serve --api`. It offers
  packets, search, and checks, and tools that create or update records. Those
  ask the user to confirm, and write nothing otherwise.
- **Local server:** `ledger serve --api` adds a JSON API and live events. Open
  readers reload when records change and catch up after the server restarts.
  CLI commands use its warm cache while it runs.
- **TypeScript:** import library operations or `connectLedgerClient` from
  `@kylebegeman/ledger`. The [API guide](./docs/API.md) covers the typed client
  and stability rules.

## Inside your own application

An application that hosts projects can embed Ledger instead of installing it in
each repository. It records activity as it happens, turns it into receipts
without calling a model, and briefs an agent before the next change. History
lives in storage you choose, and nothing is written into the project.

```ts
import { openLedger, openSqliteStore } from "@kylebegeman/ledger/engine";
import { consolidateSession, LedgerRecorder } from "@kylebegeman/ledger/capture";
import { buildBriefing } from "@kylebegeman/ledger/context";

const ledger = await openLedger({ store: openSqliteStore({ path: "history.sqlite" }) });
const recorder = new LedgerRecorder(ledger, {
  origin: { actor: { kind: "agent", provider: "claude" }, session: "session-1", run: "run-1" },
});

// Record the work as it happens, then turn it into a receipt.
await recorder.request("Retry failed uploads");
await recorder.edit({ files: [{ path: "src/upload.ts", kind: "modified" }] });
await recorder.explain({
  invariants: ["A retry never waits longer than 60 seconds"],
  failedApproaches: ["Retrying inside the request timed out behind the proxy"],
});
await recorder.command({ text: "npm test", exitCode: 0 });
await consolidateSession(ledger, { session: "session-1" });

// Later, brief whoever touches the file next.
const { text } = await buildBriefing(ledger, { task: "Resume uploads", files: ["src/upload.ts"] });
```

The briefing names the record behind every line:

```text
Must stay true:
- A retry never waits longer than 60 seconds [R1]

Tried before, did not work:
- Retrying inside the request timed out behind the proxy [R1]

How this was checked:
- `npm test` passed [R1]

Related changes:
- Retry failed uploads [R1]
```

| Import from `@kylebegeman/ledger` | Use it to |
| --- | --- |
| `/engine` | Open a history in SQLite, a plain-text file, or memory, and set how long activity is kept |
| `/capture` | Record requests, edits, commands, and commits, redact credentials it recognizes, and write receipts |
| `/sync` | Share one history between computers over your own transport, with offline edits merged by field |
| `/context` | Build briefings, handoffs, reviews, and changelogs from sourced records |
| `/repository` | Import a repository's Markdown records and export them again |

The SQLite store needs Node 22.16 or newer; the file store works on any
supported version. Your application supplies the network, sign-in, and
permissions.

<details>
<summary><strong>Inspect, move, and sync a history from the command line</strong></summary>

`ledger memory` works on the same files, without the application that wrote them:

```bash
export LEDGER_STORE=history.sqlite
npx ledger memory status
npx ledger memory brief "Resume uploads" --file src/upload.ts
npx ledger memory search uploads
npx ledger memory handoff
npx ledger memory sync --with /Volumes/Shared/history.sqlite
npx ledger memory import             # this repository's Markdown records
npx ledger memory export --markdown ./ledger-export
```

</details>

The [embedding guide](./docs/EMBEDDED.md) covers sync hosts, erasing, retention,
and the limits: redaction cannot recognize every secret, and edits overwritten
while nothing was recording cannot be recovered.

## Documentation

| Start here | Go deeper |
| --- | --- |
| [Product](./docs/PRODUCT.md): purpose and workflows | [Architecture](./docs/ARCHITECTURE.md): hooks, engine, cache, and reader |
| [Command reference](./docs/COMMANDS.md): usage and flags | [API](./docs/API.md): library and typed engine client |
| [Schema](./docs/SCHEMA.md): records and configuration | [Embedded Ledger](./docs/EMBEDDED.md): history inside your application |
| [Publishing](./docs/PUBLISHING.md): reader, changelog, and feed | [Docs relationship](./docs/DOCS_RELATIONSHIP.md): what stays in `docs/` |
| [Contributing](./CONTRIBUTING.md): development and visual assets | [Security](./SECURITY.md): reporting issues and server exposure |
| [Roadmap](./docs/ROADMAP.md): planned work | [Release process](./docs/RELEASE_PREP.md): how Ledger itself ships |

Change entries, decisions, backlog items, product notes, releases, and session
records all live in `.ledger/`. Commit those sources with your code;
indexes, caches, reports, and the reader are derived. Verification evidence
in `.ledger/reports/evidence.json` is committed too.

To work on Ledger itself:

```bash
npm ci
npm run ci
```

This repository uses Ledger to document its own development. Browse the
[receipts](./.ledger/entries) or open the
[live example](https://kylebegeman.github.io/ledger/).

<p align="center"><a href="./LICENSE">MIT licensed</a> · Markdown in your repository. Context for the next change.</p>
