import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildHandoff } from "../../src/embedded/briefing.js";
import { annotateReceipt, consolidateSession } from "../../src/embedded/consolidate.js";
import { applyPage, readPage } from "../../src/embedded/exchange.js";
import { checkpointCapture, pushedHead, readCommits, resumeCapture, settleCheckout } from "../../src/embedded/gitHistory.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import type { LedgerExplanation, LedgerFileChange } from "../../src/embedded/model.js";
import { classifyCommand, classifyPath } from "../../src/embedded/policy.js";
import type { LedgerReceipt } from "../../src/embedded/project.js";
import { observedStatements } from "../../src/embedded/receipt.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { areaOf, LedgerRecorder, symbolsFromPatch } from "../../src/embedded/recorder.js";
import { redactSecrets } from "../../src/embedded/redact.js";
import { localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import { agent, eventsOf, human, openTestLedger, temporaryDirectory, TestTime } from "./support.js";

const modified = (...paths: readonly string[]): readonly LedgerFileChange[] =>
  paths.map((file) => ({ path: file, kind: "modified", additions: 2, deletions: 1 }));

/** A recorder for one run, with time that moves between observations. */
function session(ledger: Ledger, time: TestTime, run: string, branch = "feature") {
  const recorder = new LedgerRecorder(ledger, { origin: { ...agent, run, branch } });
  const step = async <T>(action: Promise<T>): Promise<T> => {
    const result = await action;
    time.advance(1_000);
    return result;
  };
  return {
    ask: (text: string) => step(recorder.request(text)),
    edit: (...paths: readonly string[]) => step(recorder.edit({ files: modified(...paths) })),
    run: (text: string, exitCode = 0) => step(recorder.command({ text, exitCode, output: "output" })),
    explain: (explanation: LedgerExplanation) => step(recorder.explain(explanation)),
    commit: (sha: string, subject: string, paths: readonly string[], reverts?: readonly string[]) =>
      step(recorder.commits([{ sha, subject, files: modified(...paths), ...(reverts ? { reverts } : {}) }])),
    recorder,
  };
}

/** What was observed about a receipt, in words. */
const texts = (record: LedgerReceipt | undefined): readonly string[] => (record ? observedStatements(record.fields).map((item) => item.text) : []);

/** Two computers that share one history through a host. */
async function twoComputers(time: TestTime) {
  const host = await openTestLedger({ now: time.now });
  const one = await openTestLedger({ now: time.now, numbering: false });
  const two = await openTestLedger({ now: time.now, numbering: false });
  const everyone = async (): Promise<void> => {
    for (const ledger of [one, two, one]) await syncLedger(ledger, localTransport(host));
  };
  return { host, one, two, everyone };
}

describe("secret redaction", () => {
  // Assembled here so no credential-shaped text sits in the repository.
  const token = (prefix: string, length: number): string => prefix + "a1B2c3D4e5".repeat(10).slice(0, length);

  it.each([
    [`export GITHUB_TOKEN=${token("ghp_", 36)}`, "export GITHUB_TOKEN=[redacted]"],
    [`curl -H "Authorization: Bearer ${token("", 40)}" https://api.example.com`, 'curl -H "Authorization: Bearer [redacted]" https://api.example.com'],
    ["git clone https://sam:hunter22@example.com/a.git", "git clone https://sam:[redacted]@example.com/a.git"],
    ["mysql --password hunter2222 --host db", "mysql --password [redacted] --host db"],
    ['+  "apiKey": "9f8e7d6c5b4a"', '+  "apiKey": [redacted]'],
    [`key ${token("sk-ant-", 40)} end`, "key [redacted] end"],
    ["DB_PASSWORD=correct-horse-battery npm start", "DB_PASSWORD=[redacted] npm start"],
    [`-----BEGIN ${"RSA PRIVATE"} KEY-----\nabc\ndef\n-----END ${"RSA PRIVATE"} KEY-----\nafter`, "[redacted]\nafter"],
  ])("removes the credential from %j", (text, expected) => {
    expect(redactSecrets(text)).toBe(expected);
  });

  it.each([
    "const token: string = readToken(request);",
    "function setPassword(password: string, next: Callback) {",
    "headers.authorization = `Bearer ${token}`;",
    "env: { API_KEY: process.env.API_KEY }",
    "GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "tokenCount = usage.inputTokens + usage.outputTokens",
    "Commit 57ab88df1becef0df1fc75b8a5ff6f4bef77d615 fixed it",
    "https://github.com/kylebegeman/ledger/releases/tag/v0.9.5",
    "--token $TOKEN",
    "Only literal anchors, or single-token identifiers, are checked.",
    "loginctl enable-linger --no-ask-password someone",
    'const reply = { token_type: "Bearer-example-1" };',
  ])("leaves %j alone", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  it("runs before anything is written, whichever way the text arrives", async () => {
    const ledger = await openTestLedger();
    const secret = token("ghp_", 36);
    const recorder = new LedgerRecorder(ledger, { origin: agent });
    await recorder.edit({ files: modified("src/a.ts"), patches: { "src/a.ts": `+const t = "${secret}";\n` } });
    await recorder.command({ text: `deploy --token ${secret}`, exitCode: 1, output: `bad token ${secret}` });
    await recorder.request(`Use ${secret}`);
    const deployed = await ledger.addReceipt({ title: "Deploy", outcome: "completed", origin: agent });
    await annotateReceipt(ledger, deployed.id, { why: [`Because ${secret}`] }, { origin: agent });
    await new LedgerRecorder(ledger, { origin: agent }).explain({ title: `Explain ${secret}`, why: [`Because ${secret}`] });
    const events = await eventsOf(ledger);
    expect(events).toHaveLength(7);
    expect(JSON.stringify(events)).not.toContain(secret);
    for (const { hash } of await ledger.store.blobs()) expect(await ledger.blobText(hash)).not.toContain(secret);
  });
});

describe("capture policy", () => {
  it.each([
    [".env", "secret"], ["apps/web/.env.local", "secret"], [".env.example", "source"], ["certs/server.pem", "secret"], ["config/secrets.yml", "secret"],
    ["src/secrets/store.ts", "source"], ["dist/index.js", "generated"], ["pnpm-lock.yaml", "generated"], ["assets/logo.png", "binary"], ["node_modules/a/index.js", "ignored"],
    ["src/index.ts", "source"], ["src/environment.ts", "source"],
  ])("classifies %s as %s", (file, expected) => {
    expect(classifyPath(file)).toBe(expected);
  });

  it("keeps the name but not the content of a secret file, and nothing of an excluded one", async () => {
    const ledger = await openTestLedger();
    const recorder = new LedgerRecorder(ledger, { origin: agent, policy: { exclude: ["private/**"] } });
    const patches = { ".env": "+A=1\n", "private/plan.md": "+plan\n", "src/a.ts": "+export function start() {}\n" };
    const id = await recorder.edit({ files: modified(".env", "private/plan.md", "src/a.ts"), patches });
    const files = (await ledger.activityById(id as string))?.activity.files;
    expect(files).toEqual([
      expect.objectContaining({ path: ".env", omitted: "secret" }),
      expect.objectContaining({ path: "src/a.ts", patch: expect.any(String), symbols: ["start"] }),
    ]);
    expect(await ledger.store.blobs()).toHaveLength(1);
    expect(await recorder.edit({ files: modified("private/plan.md"), patches })).toBeUndefined();
  });

  it.each([
    ["npm test", "test"], ["pnpm vitest run src/a.test.ts", "test"], ["cd app && npm run test:unit -- --watch=false", "test"], ["CI=1 npx vitest run", "test"], ["vp test run a.test.ts", "test"],
    ["go test ./...", "test"], ["python -m pytest -q", "test"], ["swift test", "test"], ["xcodebuild -scheme App test", "test"], ["npm run build", "build"], ["npx tsc --noEmit", "check"],
    ["pnpm lint", "check"], ["git status && git diff", "read"], ["rg 'npm test' docs", "read"], ["cat package.json | jq .scripts.test", "read"], ["git commit -m 'Add test'", "write"], ["./deploy.sh", "other"],
  ])("sorts %j as %s", (text, expected) => {
    expect(classifyCommand(text)).toBe(expected);
  });

  it("finds changed declarations in a patch", () => {
    const patch = [
      "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -10,3 +10,4 @@ export class Queue {", "   push(item) {", "+    const local = 1;", "@@ -40,2 +41,3 @@",
      "+export async function drain(): Promise<void> {", "-const limit = 3;", "+func (s *Server) Start() error {",
    ].join("\n");
    expect(symbolsFromPatch(patch)).toEqual(["Queue", "drain", "limit", "Start"]);
  });

  it.each([["apps/server/src/index.ts", "server"], ["src/reader/runtime.ts", "reader"], ["docs/API.md", "docs"], ["README.md", "docs"], ["packages/contracts/src/a.ts", "contracts"], ["test/a.test.ts", "tests"]])(
    "names the area of %s",
    (file, expected) => expect(areaOf(file)).toBe(expected),
  );
});

describe("consolidation", () => {
  it("turns many edits into a few receipts and keeps updating the same ones", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const first = session(ledger, time, "run-1");
    await first.ask("Make uploads retry");
    for (let index = 0; index < 60; index += 1) await first.edit(`src/upload/part${index % 6}.ts`);
    await first.edit("test/upload.test.ts");
    await first.run("npm test", 1);
    await first.edit("src/upload/part0.ts");
    await first.run("npm test");

    const [open, ...others] = await consolidateSession(ledger, { session: "session-1" });
    expect(others).toEqual([]);
    expect(open?.fields).toMatchObject({
      title: "Make uploads retry", outcome: "completed", request: "Make uploads retry", areas: expect.arrayContaining(["upload", "tests"]),
      activity: { edits: 62, commands: 2, files: 7 }, verification: [{ command: "npm test", outcome: "passed", activity: expect.any(String) }],
    });
    expect(open?.fields.summary).toBeUndefined();
    expect(texts(open)).toEqual(["Changed 7 files (+124 -62) in 62 edits.", "`npm test` failed once during this work, then passed."]);
    expect(open?.truth).toMatchObject({ status: "confirmed" });
    expect(await consolidateSession(ledger, { session: "session-1" })).toEqual([open]);

    // Committing part of it keeps the receipt, and later work gets its own.
    await first.commit("a".repeat(40), "Retry failed uploads", [...Array.from({ length: 6 }, (_, index) => `src/upload/part${index}.ts`), "test/upload.test.ts"]);
    const second = session(ledger, time, "run-2");
    await second.ask("Now speed up the cache");
    await second.edit("src/cache/index.ts", "src/cache/disk.ts");
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map((record) => [record.id === open?.id, record.fields.title, record.fields.outcome])).toEqual([
      [true, "Retry failed uploads", "completed"],
      [false, "Now speed up the cache", "attempted"],
    ]);
    expect((await ledger.records()).items).toHaveLength(2);
  });

  it("writes no receipt for leftovers it may not describe", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a.ts", ".env", "pnpm-lock.yaml");
    await work.commit("4".repeat(40), "Change a", ["src/a.ts"]);
    expect((await consolidateSession(ledger, { session: "session-1" })).map((item) => item.fields.title)).toEqual(["Change a"]);
    await work.edit("src/b.ts");
    const [, open] = await consolidateSession(ledger, { session: "session-1" });
    expect(open?.fields.files).toContain("src/b.ts");
  });

  it("points to the commit it describes, even when nobody saw the edits", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").commit("6".repeat(40), "Change a", ["src/a.ts"]);
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.activityBehind(receipt!.id)).map((item) => item.activity.commit?.sha)).toEqual(["6".repeat(40)]);
  });

  it("gives a commit the edits of its own second, since Git drops the rest of the time", async () => {
    const ledger = await openTestLedger();
    const recorder = new LedgerRecorder(ledger, { origin: { ...agent, branch: "main" } });
    await recorder.edit({ files: modified("src/a.ts"), at: "2026-12-01T10:00:05.300Z" });
    await recorder.command({ text: "npm test", exitCode: 0, at: "2026-12-01T10:00:05.700Z" });
    await recorder.commits([{ sha: "5".repeat(40), subject: "Change a", files: modified("src/a.ts"), at: "2026-12-01T10:00:05+00:00" }]);
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([
      { fields: { title: "Change a", outcome: "landed", verification: [{ outcome: "passed" }] }, truth: { status: "confirmed" } },
    ]);
  });

  it("does not count a check that ran before the last edit", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts");
    await work.run("npm test");
    await work.edit("src/a/one.ts");
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt?.fields).toMatchObject({ outcome: "attempted" });
    expect(receipt?.fields.verification).toBeUndefined();
    expect(receipt?.truth.status).toBe("unverified");
  });

  it("does not count a check that was already running when the last edit was made", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts");
    time.advance(30_000);
    await work.edit("src/a/one.ts");
    time.advance(30_000);
    await work.recorder.command({ text: "npm test", exitCode: 0, durationMs: 60_000 });
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]).toMatchObject({ truth: { status: "unverified" } });
    await work.recorder.command({ text: "npm test", exitCode: 0, durationMs: 20_000 });
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.truth.status).toBe("confirmed");
  });

  it("counts edits as committed by a merge, and by a commit too large to list", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/conflict.ts");
    // A merge names everything it brings in. Only the file someone edited for it is their work.
    await work.recorder.commits([{ sha: "b".repeat(40), subject: "Merge main", parents: ["1".repeat(40), "2".repeat(40)], files: modified("src/a/conflict.ts", "src/b/theirs.ts"), at: new Date(time.now()).toISOString() }]);
    time.advance(1_000);
    const files = Array.from({ length: 1_200 }, (_, index) => `src/big/f${index}.ts`);
    await work.edit(...files.slice(0, 700));
    await work.edit(...files.slice(700));
    await work.commit("c".repeat(40), "Rename everything", files);
    await work.recorder.commits([{ sha: "d".repeat(40), subject: "Merge again", parents: ["3".repeat(40), "4".repeat(40)], files: modified("src/b/other.ts"), at: new Date(time.now()).toISOString() }]);
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map((item) => [item.fields.title, item.fields.outcome, item.fields.activity?.files])).toEqual([
      ["Merge main", "completed", 1],
      ["Rename everything", "completed", 1_200],
    ]);
  });

  it("leaves one receipt in force for a commit another computer recorded as well", async () => {
    for (const order of ["pulled after", "recorded first"]) {
      const time = new TestTime();
      const [host, mine, theirs] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false }), await openTestLedger({ now: time.now, numbering: false })];
      const work = new LedgerRecorder(mine, { origin: { ...agent, session: "mine", thread: "mine" } });
      const other = new LedgerRecorder(theirs, { origin: { ...agent, session: "theirs", thread: "theirs", computer: "desktop" } });
      const everyone = async (): Promise<void> => {
        for (const ledger of [mine, theirs, mine]) await syncLedger(ledger, localTransport(host));
      };
      await work.request("Speed up uploads");
      time.advance(1_000);
      await work.edit({ files: modified("src/up/x.ts") });
      time.advance(1_000);
      if (order === "pulled after") await consolidateSession(mine, { session: "mine" });
      const commit = { sha: "c".repeat(40), subject: "Faster uploads", files: modified("src/up/x.ts"), at: new Date(time.now()).toISOString() };
      time.advance(1_000);
      if (order === "recorded first") {
        await other.commits([commit]);
        await consolidateSession(theirs, { session: "theirs" });
        await everyone();
      }
      await work.commits([commit]);
      await consolidateSession(mine, { session: "mine" });
      if (order === "pulled after") {
        await other.commits([commit]);
        await consolidateSession(theirs, { session: "theirs" });
      }
      for (let round = 0; round < 2; round += 1) {
        await everyone();
        await consolidateSession(theirs, { session: "theirs" });
        await consolidateSession(mine, { session: "mine" });
      }
      await everyone();
      const inForce = (await host.records({ inForce: true })).items;
      expect(inForce).toMatchObject([{ conflicts: [], fields: { title: "Faster uploads", outcome: "completed", commits: [commit.sha], request: "Speed up uploads" } }]);
      expect((await host.records({ conflicted: true })).items).toEqual([]);
      // It settles: more rounds write nothing.
      const last = await host.store.last();
      for (let round = 0; round < 2; round += 1) {
        await consolidateSession(theirs, { session: "theirs" });
        await consolidateSession(mine, { session: "mine" });
        await everyone();
      }
      expect(await host.store.last()).toBe(last);
    }
  });

  it("asks nobody to choose between two values it wrote itself", async () => {
    const time = new TestTime();
    const [host, one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false }), await openTestLedger({ now: time.now, numbering: false })];
    const work = session(one, time, "run-1");
    const everyone = async (): Promise<void> => {
      for (const ledger of [one, two, one]) await syncLedger(ledger, localTransport(host));
    };
    await work.edit("src/net/a.ts");
    await everyone();
    // The conversation moves between computers, and both sum it up before they sync again.
    await consolidateSession(two, { session: "session-1" });
    time.advance(1_000);
    await work.ask("Retry uploads");
    await work.edit("src/net/a.ts");
    await work.run("npm test");
    await consolidateSession(one, { session: "session-1" });
    await everyone();
    const [merged] = (await one.records()).items;
    expect(merged).toMatchObject({ conflicts: [], fields: { title: "Retry uploads", outcome: "completed" } });
    await work.edit("src/net/b.ts");
    expect((await consolidateSession(one, { session: "session-1" }))[0]?.fields.files).toEqual(["src/net/a.ts", "src/net/b.ts"]);
    // A person's title still wins over both.
    await two.revise(merged!.id, { title: "Uploads survive a bad network" }, { origin: human });
    await work.commit("e".repeat(40), "wip", ["src/net/a.ts", "src/net/b.ts"]);
    await consolidateSession(one, { session: "session-1" });
    await everyone();
    expect((await host.records()).items).toMatchObject([{ conflicts: [], fields: { title: "Uploads survive a bad network", commits: ["e".repeat(40)] } }]);
  });

  it("never overwrites what someone wrote", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.ask("Fix it");
    await work.explain({ why: ["Retries hid the real error"], failedApproaches: ["A longer timeout only delayed it"] });
    await work.edit("src/net/client.ts");
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt?.fields).toMatchObject({
      title: "Fix it", files: ["src/net/client.ts"], why: [{ text: "Retries hid the real error", basis: "authored" }],
      failedApproaches: [{ text: "A longer timeout only delayed it", basis: "authored" }],
    });
    await ledger.revise(receipt!.id, { title: "Surface the real network error", summary: [{ text: "The client reports it.", basis: "authored" }] }, { origin: human });
    await work.edit("src/net/client.ts");
    await work.run("npm test");
    const [updated] = await consolidateSession(ledger, { session: "session-1" });
    expect(updated?.fields).toMatchObject({ title: "Surface the real network error", outcome: "completed", why: receipt?.fields.why });
    expect(updated?.fields.summary?.map((item) => item.text)).toEqual(["The client reports it."]);
    expect(texts(updated)).toEqual(["Changed 1 file (+4 -2) in 2 edits."]);
  });

  it("lets only the checks of a unit of work speak for it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts");
    await work.run("npm test a");
    await work.commit("1".repeat(40), "First", ["src/a/one.ts"]);
    await work.run("npm run build");
    await work.edit("src/b/two.ts");
    await work.run("npm test b", 1);
    await consolidateSession(ledger, { session: "session-1" });
    const [first] = await ledger.recordsForCommit("1".repeat(40));
    expect(first?.fields.verification?.map((item) => [item.command, item.outcome])).toEqual([["npm test a", "passed"], ["npm run build", "passed"]]);
    expect(first?.truth.status).toBe("confirmed");
    const last = await ledger.store.last();
    await work.run("npm test everything", 1);
    await work.recorder.pullRequest({ url: "https://example.com/pull/9", state: "open", branch: "feature" });
    const [again] = await consolidateSession(ledger, { session: "session-1" });
    expect(again?.fields.pullRequests).toEqual(["https://example.com/pull/9"]);
    // One revision for the pull request it went into, and one for the open work the failure is about.
    expect((await ledger.store.last()) - last).toBe(4);
  });

  it("follows a commit into the pull request that was open for it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const pull = (number: number, state: "open" | "merged" | "closed", branch: string | null = "feature") =>
      new LedgerRecorder(ledger, { origin: { ...agent, run: "run-1", branch: "feature" } }).pullRequest({ url: `https://example.com/pull/${number}`, state, base: "main", ...(branch ? { branch } : {}) }).then(() => time.advance(1_000));
    const commit = async (digit: string): Promise<void> => {
      await work.edit(`src/${digit}.ts`);
      await work.commit(digit.repeat(40), `Commit ${digit}`, [`src/${digit}.ts`]);
    };
    await commit("1");
    // Somebody else's, and one that nobody knows the branch of, say nothing about this work.
    await pull(7, "merged", "elsewhere");
    await pull(8, "merged", null);
    await pull(1, "open");
    await commit("2");
    await pull(1, "merged");
    await commit("3");
    await pull(2, "open");
    await pull(2, "closed");
    await commit("4");
    const summary = async () => {
      await consolidateSession(ledger, { session: "session-1" });
      const items = (await ledger.records({ order: "oldest" })).items as readonly LedgerReceipt[];
      return items.map(({ fields }) => [fields.title, fields.pullRequests?.map((url) => url.at(-1)).join() ?? "", fields.outcome]).sort();
    };
    expect(await summary()).toEqual([["Commit 1", "1", "landed"], ["Commit 2", "1", "landed"], ["Commit 3", "2", "completed"], ["Commit 4", "", "completed"]]);
    // Opened again, it takes what was committed in between as well.
    await pull(2, "open");
    await commit("5");
    await pull(2, "merged");
    expect(await summary()).toEqual([["Commit 1", "1", "landed"], ["Commit 2", "1", "landed"], ["Commit 3", "2", "landed"], ["Commit 4", "2", "landed"], ["Commit 5", "2", "landed"]]);
  });

  it("writes less and less about work that goes on for long", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const paths: string[] = [];
    for (let turn = 0; turn < 150; turn += 1) {
      paths.push(`src/part/file-with-a-long-enough-name-${turn}.ts`);
      await work.edit(paths.at(-1)!);
      await work.run("npm test", turn % 3 === 0 ? 1 : 0);
      await consolidateSession(ledger, { session: "session-1" });
    }
    const written = async (): Promise<{ readonly bytes: number; readonly count: number }> => {
      const events = (await eventsOf(ledger)).filter((event) => event.body.kind === "receipt");
      return { bytes: JSON.stringify(events).length, count: events.length };
    };
    const { bytes, count } = await written();
    const size = JSON.stringify((await ledger.records()).items[0]?.fields).length;
    expect(bytes).toBeLessThan(40_000 + 8 * size);
    expect(count).toBeLessThan(60);
    // Whatever it left out, it never says that failing work passes, and a commit brings it up to date.
    await work.edit(paths[0]!);
    await work.run("npm test", 1);
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.truth.status).toBe("unverified");
    await work.run("npm test");
    await work.commit("1".repeat(40), "All of it", paths);
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt).toMatchObject({ truth: { status: "confirmed" }, fields: { title: "All of it", activity: { edits: 151, files: 150 } } });
    expect(receipt?.fields.files).toHaveLength(150);
    // Nothing changes for finished work, however often it is looked at.
    const last = await ledger.store.last();
    for (let round = 0; round < 3; round += 1) await consolidateSession(ledger, { session: "session-1" });
    expect(await ledger.store.last()).toBe(last);
  });

  it("does not write the same thing again because a secret was taken out of it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const command = "npm run build -- --token=abcd1234efgh";
    await work.ask(`Use --password=${"hunter".repeat(2)} to sign in`);
    await work.edit("src/a.ts");
    await work.run(command, 1);
    await work.edit("src/a.ts");
    await work.run(command);
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(texts(receipt)[1]).toBe("`npm run build -- --token=[redacted]` failed once during this work, then passed.");
    const last = await ledger.store.last();
    for (let round = 0; round < 3; round += 1) await consolidateSession(ledger, { session: "session-1" });
    await ledger.revise(receipt!.id, { why: [{ text: "Run --token=abcd1234efgh", basis: "authored" }] }, { origin: human });
    await ledger.revise(receipt!.id, { why: [{ text: "Run --token=abcd1234efgh", basis: "authored" }] }, { origin: human });
    expect(await ledger.store.last()).toBe(last + 1);
  });

  it("keeps writing the other receipts when one cannot be written", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/one/a.ts");
    await work.commit("1".repeat(40), "First", ["src/one/a.ts"]);
    await work.edit("src/two/a.ts");
    await work.commit("2".repeat(40), "Second", ["src/two/a.ts"]);
    const add = ledger.addReceipt.bind(ledger);
    ledger.addReceipt = async (fields, options) => {
      if (fields.title === "First") throw new Error("No room");
      return add(fields, options);
    };
    await expect(consolidateSession(ledger, { session: "session-1" })).rejects.toThrow("No room");
    expect((await ledger.records()).items.map((record) => record.fields.title)).toEqual(["Second"]);
  });

  it("lists the checks that matter when there are too many", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a.ts");
    await work.run("npm test failing", 1);
    for (let index = 0; index < 120; index += 1) await work.run(`npm test part-${index}`);
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt?.fields.verification).toHaveLength(50);
    expect(receipt?.fields.verification?.map((item) => item.command)).toEqual(expect.arrayContaining(["npm test failing", "npm test part-119"]));
    expect(receipt?.truth).toMatchObject({ status: "unverified", reason: "No passing check was observed for this work." });
  });

  it("does not let an old check confirm a newer edit once part of the conversation expired", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/old/a.ts", "src/old/b.ts");
    await consolidateSession(ledger, { session: "session-1" });
    time.advance(100 * 86_400_000);
    await maintainLedger(ledger, { activityDays: 90 });
    await work.edit("src/new/a.ts", "src/new/b.ts");
    await work.run("npm test");
    await consolidateSession(ledger, { session: "session-1" });
    const shown = async () => (await ledger.records({ path: "src/new/a.ts" })).items.map((record) => [record.truth.status, (record as LedgerReceipt).fields.outcome]);
    expect(await shown()).toEqual([["confirmed", "completed"]]);
    await work.edit("src/new/a.ts");
    await consolidateSession(ledger, { session: "session-1" });
    expect(await shown()).toEqual([["unverified", "attempted"]]);
  });

  it("keeps a title someone chose when two computers wrote the receipt separately", async () => {
    const time = new TestTime();
    const [host, one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false }), await openTestLedger({ now: time.now, numbering: false })];
    const commit = { sha: "c".repeat(40), subject: "wip", files: modified("src/a.ts"), at: new Date(time.now()).toISOString() };
    for (const [ledger, name] of [[one, "one"], [two, "two"]] as const) {
      const recorder = new LedgerRecorder(ledger, { origin: { ...agent, session: name, thread: name } });
      if (ledger === one) await recorder.edit({ files: commit.files, at: "2026-12-01T08:00:00Z" });
      await recorder.commits([commit]);
      await consolidateSession(ledger, { session: name });
    }
    const [receipt] = await one.recordsForCommit(commit.sha);
    time.advance(1_000);
    await one.revise(receipt!.id, { title: "Retry uploads that time out" }, { origin: human });
    for (let round = 0; round < 2; round += 1) {
      for (const ledger of [one, two, one]) await syncLedger(ledger, localTransport(host));
      await consolidateSession(two, { session: "two" });
      await consolidateSession(one, { session: "one" });
    }
    for (const ledger of [one, two]) {
      expect((await ledger.records({ inForce: true })).items).toMatchObject([{ id: receipt!.id, conflicts: [], fields: { title: "Retry uploads that time out" } }]);
    }
  });

  it.each(["invalidated", "reverted", "superseded"] as const)("says once that a receipt took another's place, even when it is %s later", async (status) => {
    const time = new TestTime();
    const [host, one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false }), await openTestLedger({ now: time.now, numbering: false })];
    const recorder = (ledger: Ledger, name: string): LedgerRecorder => new LedgerRecorder(ledger, { origin: { ...agent, session: name, thread: name } });
    await recorder(one, "one").edit({ files: modified("src/a.ts") });
    await consolidateSession(one, { session: "one" });
    time.advance(1_000);
    const commit = { sha: "c".repeat(40), subject: "Change it", files: modified("src/a.ts"), at: new Date(time.now()).toISOString() };
    await recorder(one, "one").commits([commit]);
    const [own] = await consolidateSession(one, { session: "one" });
    await recorder(two, "two").commits([commit]);
    await consolidateSession(two, { session: "two" });
    for (const ledger of [one, two, one]) await syncLedger(ledger, localTransport(host));
    await one.assess(own!.id, { status, reason: "It was wrong", origin: human });
    await consolidateSession(one, { session: "one" });
    expect((await one.records({ status: ["superseded"], kind: "receipt" })).items.filter((record) => record.id !== own!.id)).toHaveLength(1);
    const last = await one.store.last();
    for (let round = 0; round < 5; round += 1) await consolidateSession(one, { session: "one" });
    expect(await one.store.last()).toBe(last);
  });

  it("still learns that work landed after the edits behind it expired", async () => {
    const day = 86_400_000;
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts", "src/a/two.ts");
    time.advance(day);
    await work.edit("src/a/three.ts");
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "open", branch: "feature" });
    await work.commit("1".repeat(40), "First", ["src/a/one.ts"]);
    await consolidateSession(ledger, { session: "session-1" });
    time.advance(89.5 * day);
    expect(await maintainLedger(ledger, { activityDays: 90 })).toMatchObject({ expiredActivity: 1 });
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged", branch: "feature", base: "main" });
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.recordsForCommit("1".repeat(40)))[0]?.fields).toMatchObject({ outcome: "landed", files: ["src/a/one.ts"], activity: { edits: 1, files: 1 } });
    // A commit says which files are its own, however much of the work is gone.
    await work.commit("2".repeat(40), "Second", ["src/a/three.ts"]);
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.recordsForCommit("2".repeat(40)))[0]?.fields.files).toEqual(["src/a/three.ts"]);
  });

  it("knows that the first thing it recorded is gone, even when that happened later", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/recorded-first.ts");
    time.advance(86_400_000);
    for (let index = 0; index < 12; index += 1) await work.edit(`src/a/${index}.ts`);
    await work.recorder.edit({ files: modified("src/a/reported-late.ts"), at: "2026-11-30T00:00:00Z" });
    const files = async (): Promise<readonly string[] | undefined> => (await consolidateSession(ledger, { session: "session-1" }))[0]?.fields.files;
    expect(await files()).toHaveLength(14);
    time.advance(89.5 * 86_400_000);
    expect(await maintainLedger(ledger, { activityDays: 90 })).toMatchObject({ expiredActivity: 1 });
    await work.edit("src/a/new.ts");
    expect(await files()).toHaveLength(15);
  });

  it("goes by when a check began, also when two runs of it overlap", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    time.advance(60_000);
    await work.edit("src/a.ts");
    await work.recorder.command({ text: "npm test", exitCode: 0, durationMs: 500 });
    time.advance(1_000);
    await work.recorder.command({ text: "npm test", exitCode: 1, durationMs: 50_000 });
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.truth.status).toBe("confirmed");
  });

  it("does not take a later pull request for one that a commit on the main branch went into", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1", "main");
    await work.edit("src/a.ts");
    await work.commit("1".repeat(40), "Straight to main", ["src/a.ts"]);
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "open", branch: "main" });
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.fields).toMatchObject({ outcome: "landed" });
    expect((await ledger.recordsForCommit("1".repeat(40)))[0]?.fields.pullRequests).toBeUndefined();
  });

  it("completes a receipt that another computer wrote from its own record of the commit", async () => {
    const time = new TestTime();
    const [host, one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false }), await openTestLedger({ now: time.now, numbering: false })];
    const work = session(one, time, "run-1");
    await work.ask("Do it");
    await work.edit("src/a.ts");
    await work.run("npm test");
    const commit = { sha: "1".repeat(40), subject: "Do it", files: modified("src/a.ts"), at: new Date(time.now()).toISOString() };
    await work.recorder.commits([commit]);
    time.advance(1_000);
    await session(two, time, "run-1").recorder.commits([commit]);
    await consolidateSession(two, { session: "session-1" });
    for (const ledger of [two, one]) await syncLedger(ledger, localTransport(host));
    await consolidateSession(one, { session: "session-1" });
    expect(await one.recordsForCommit(commit.sha)).toMatchObject([{ fields: { request: "Do it", activity: { edits: 1 }, verification: [{ outcome: "passed" }] }, truth: { status: "confirmed" } }]);
  });

  it("checks the files that someone said the work is about", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts", "src/a/unrelated.ts");
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    await ledger.revise(receipt!.id, { files: ["src/a/one.ts"] }, { origin: human });
    await work.run("npm test");
    await work.edit("src/a/unrelated.ts");
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.truth.status).toBe("confirmed");
    await work.edit("src/a/one.ts");
    const [edited] = await consolidateSession(ledger, { session: "session-1" });
    expect(edited?.truth.status).toBe("unverified");
    expect(edited?.fields.verification).toBeUndefined();
  });

  it("shows the latest run when two computers saw different ones", async () => {
    const time = new TestTime();
    const [one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now })];
    const runs: string[] = [];
    for (const exitCode of [1, 0]) {
      runs.push((await new LedgerRecorder(one, { origin: agent }).command({ text: "npm test", exitCode }))!);
      time.advance(60_000);
    }
    const receipt = await one.addReceipt({ title: "Work", outcome: "completed", origin: agent });
    await applyPage(two, await readPage(one));
    const at = (minutes: number): string => new Date(Date.parse("2026-12-01T09:00:00Z") + minutes * 60_000).toISOString();
    await one.revise(receipt.id, { editedAt: at(-1), verification: [{ command: "npm test", outcome: "failed", at: at(0), activity: runs[0]! }] }, { origin: agent });
    await two.revise(receipt.id, { editedAt: at(-1), verification: [{ command: "npm test", outcome: "passed", at: at(1), activity: runs[1]! }] }, { origin: agent });
    await applyPage(one, await readPage(two));
    expect(await one.record(receipt.id)).toMatchObject({ conflicts: [], fields: { verification: [{ outcome: "passed" }] }, truth: { status: "confirmed" } });
    // Whoever writes that an edit came later takes the check back with it.
    expect((await one.revise(receipt.id, { editedAt: at(2) }, { origin: agent })).truth.status).toBe("unverified");
  });

  it("leaves the receipt of a commit it only saw to the conversation that made it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const commit = { sha: "1".repeat(40), subject: "Do it", files: modified("src/a.ts"), at: new Date(time.now()).toISOString() };
    const mine = new LedgerRecorder(ledger, { origin: { ...agent, session: "mine" } });
    const theirs = new LedgerRecorder(ledger, { origin: { ...agent, session: "theirs" } });
    await mine.edit({ files: commit.files });
    await mine.command({ text: "npm test", exitCode: 0 });
    time.advance(1_000);
    await mine.commits([{ ...commit, at: new Date(time.now()).toISOString() }]);
    const [receipt] = await consolidateSession(ledger, { session: "mine" });
    await theirs.commits([commit]);
    time.advance(5_000);
    await theirs.command({ text: "npm run build", exitCode: 1 });
    expect(await consolidateSession(ledger, { session: "theirs" })).toEqual([]);
    expect((await ledger.records()).items).toEqual([receipt]);
  });

  it("takes back a check when an edit turns up that was made while it ran", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts");
    time.advance(86_400_000);
    await work.edit("src/a/two.ts");
    const during = new Date(time.now() + 30_000).toISOString();
    time.advance(60_000);
    await work.recorder.command({ text: "npm test", exitCode: 0, durationMs: 59_000 });
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.truth.status).toBe("confirmed");
    // Part of the conversation is gone here, so this computer cannot say anything else about it.
    time.advance(89.5 * 86_400_000);
    expect(await maintainLedger(ledger, { activityDays: 90 })).toMatchObject({ expiredActivity: 1 });
    await work.recorder.edit({ files: modified("src/a/two.ts"), at: during });
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt).toMatchObject({ truth: { status: "unverified" }, fields: { outcome: "attempted", files: ["src/a/one.ts", "src/a/two.ts"], editedAt: during } });
    expect(receipt?.fields.verification).toBeUndefined();
  });

  it("keeps the request a receipt is named after once it expired", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.ask("Make uploads retry");
    time.advance(86_400_000);
    await work.edit("src/a.ts");
    await consolidateSession(ledger, { session: "session-1" });
    time.advance(89.5 * 86_400_000);
    expect(await maintainLedger(ledger, { activityDays: 90 })).toMatchObject({ expiredActivity: 1 });
    await work.ask("And something else");
    await work.edit("src/a.ts", "src/b.ts");
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.fields).toMatchObject({ title: "Make uploads retry", request: "Make uploads retry", files: ["src/a.ts", "src/b.ts"] });
  });

  it("believes whoever says that work is not done, even if they only repeat what was there", async () => {
    for (const outcome of ["attempted", "abandoned"] as const) {
      const time = new TestTime();
      const [one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false })];
      const everyone = async (): Promise<void> => {
        for (let round = 0; round < 2; round += 1) await syncLedger(two, localTransport(one));
      };
      await session(one, time, "run-1").edit("src/a.ts");
      const [receipt] = await consolidateSession(one, { session: "session-1" });
      await everyone();
      await one.revise(receipt!.id, { outcome }, { origin: human });
      await session(two, time, "run-1").commit("1".repeat(40), "Commit", ["src/a.ts"]);
      await consolidateSession(two, { session: "session-1" });
      await everyone();
      await consolidateSession(two, { session: "session-1" });
      expect(await two.record(receipt!.id)).toMatchObject({ conflicts: [], fields: { outcome, commits: ["1".repeat(40)] } });
      await session(two, time, "run-1").recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged", branch: "feature", base: "main" });
      await consolidateSession(two, { session: "session-1" });
      expect(((await two.record(receipt!.id)) as LedgerReceipt).fields.outcome).toBe(outcome);
    }
  });

  it("has one receipt for what is not committed, and one for each commit", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/auth/a.ts", "src/auth/b.ts", "test/t1.ts");
    const [open, ...more] = await consolidateSession(ledger, { session: "session-1" });
    expect(more).toEqual([]);
    await session(ledger, time, "run-2").edit("src/cache/x.ts", "src/cache/y.ts");
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([{ id: open!.id, fields: { files: ["src/auth/a.ts", "src/auth/b.ts", "src/cache/x.ts", "src/cache/y.ts", "test/t1.ts"] } }]);
    // Part of it is committed. The rest keeps the receipt.
    await work.commit("1".repeat(40), "Cache", ["src/cache/x.ts", "src/cache/y.ts"]);
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map((item) => [item.id === open!.id, item.fields.title, item.fields.files])).toEqual([
      [false, "Cache", ["src/cache/x.ts", "src/cache/y.ts"]],
      [true, "Changes to auth, tests", ["src/auth/a.ts", "src/auth/b.ts", "test/t1.ts"]],
    ]);
    // Then all of it is, and the receipt goes with the commit that took it.
    await work.commit("2".repeat(40), "Auth", ["src/auth/a.ts", "src/auth/b.ts", "test/t1.ts"]);
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.record(open!.id))?.fields).toMatchObject({ title: "Auth", commits: ["2".repeat(40)] });
    await work.edit("src/auth/a.ts");
    const last = await consolidateSession(ledger, { session: "session-1" });
    expect(last).toHaveLength(3);
    expect(last[2]?.id).not.toBe(open!.id);
    const events = await ledger.store.last();
    for (let round = 0; round < 3; round += 1) await consolidateSession(ledger, { session: "session-1" });
    expect(await ledger.store.last()).toBe(events);
  });

  it("puts what someone explains into the work it is about", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const first = session(ledger, time, "run-1");
    await first.ask("Fix the login, then add a cache");
    // Before the work, between the edit and its commit, and right after a commit.
    await first.explain({ why: ["Sessions expired early"] });
    await first.edit("src/login.ts");
    await first.explain({ title: "Fix the login crash", decisions: ["Keep sessions for a day"] });
    await first.commit("1".repeat(40), "wip", ["src/login.ts"]);
    await first.explain({ failedApproaches: ["A longer cookie"] });
    await first.edit("src/avatars.ts");
    await first.explain({ title: "Cache avatars", why: ["They load slowly"] });
    await first.commit("2".repeat(40), "wip", ["src/avatars.ts"]);
    // Asked about in a later run that changes nothing.
    await session(ledger, time, "run-2").explain({ invariants: ["Avatars are never older than an hour"] });
    const shown = async () =>
      (await consolidateSession(ledger, { session: "session-1" })).map(({ fields }) => [fields.title, ...[fields.why, fields.decisions, fields.failedApproaches, fields.invariants].flatMap((items) => (items ?? []).map((item) => item.text))]);
    const expected = [
      ["Fix the login crash", "Sessions expired early", "Keep sessions for a day", "A longer cookie"],
      ["Cache avatars", "They load slowly", "Avatars are never older than an hour"],
    ];
    expect(await shown()).toEqual(expected);
    const last = await ledger.store.last();
    expect(await shown()).toEqual(expected);
    expect(await ledger.store.last()).toBe(last);
    // What someone takes out stays out, and a title they choose is not replaced by a later explanation.
    const [login] = await ledger.recordsForCommit("1".repeat(40));
    await ledger.revise(login!.id, { title: "Sessions last a day", why: undefined }, { origin: human });
    await session(ledger, time, "run-3").edit("src/other.ts");
    expect((await shown())[0]).toEqual(["Sessions last a day", "Keep sessions for a day", "A longer cookie"]);
  });

  it("waits for the work of a run before it decides what an explanation is about", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const earlier = session(ledger, time, "run-1");
    await earlier.edit("src/a.ts");
    await earlier.commit("1".repeat(40), "Earlier", ["src/a.ts"]);
    const now = session(ledger, time, "run-2");
    await now.explain({ title: "New work", why: ["It is new"] });
    expect(await consolidateSession(ledger, { session: "session-1", activeRun: "run-2" })).toMatchObject([{ fields: { title: "Earlier" } }]);
    await now.recorder.edit({ files: modified("src/b.ts"), at: new Date(time.now() - 1_500).toISOString() });
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map(({ fields }) => [fields.title, fields.why?.length ?? 0])).toEqual([["Earlier", 0], ["New work", 1]]);
  });

  it("writes explanations without any work down once, as nothing to finish", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const talk = session(ledger, time, "run-1");
    await talk.ask("Which database should we use?");
    await talk.explain({ decisions: ["Use SQLite"] });
    const [first] = await consolidateSession(ledger, { session: "session-1" });
    await talk.explain({ invariants: ["One file per project"] });
    const [receipt, ...more] = await consolidateSession(ledger, { session: "session-1" });
    expect(more).toEqual([]);
    expect(receipt).toMatchObject({ id: first!.id, fields: { title: "Which database should we use?", outcome: "completed", decisions: [{ text: "Use SQLite" }], invariants: [{ text: "One file per project" }] } });
    expect((await buildHandoff(ledger)).text).not.toContain("not finished");
    // Work that comes later has a receipt of its own.
    await session(ledger, time, "run-2").edit("src/store.ts");
    expect(await consolidateSession(ledger, { session: "session-1" })).toHaveLength(2);
  });

  it("knows a change by its date when a commit is amended or rebased", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const written = ["2026-12-01T09:00:00Z", "2026-12-01T09:00:00Z"] as const;
    const commit = (sha: string, subject: string, paths: readonly string[], parents: readonly string[], authoredAt: string = written[0]) =>
      work.recorder.commits([{ sha: sha.repeat(40), subject, files: modified(...paths), parents: parents.map((parent) => parent.repeat(40)), authoredAt, at: new Date(time.now()).toISOString() }]).then(() => time.advance(1_000));
    // Two commits written in one second, on one file, are still two changes.
    await work.edit("src/a.ts");
    await commit("1", "First part", ["src/a.ts"], ["0"]);
    await work.edit("src/a.ts");
    await commit("2", "Second part", ["src/a.ts"], ["1"], written[1]);
    // The second one is amended with a new message, then both are rebased.
    await work.edit("src/a.ts", "src/b.ts");
    await commit("3", "Second part, with b", ["src/a.ts", "src/b.ts"], ["1"], written[1]);
    await commit("4", "First part", ["src/a.ts"], ["9"]);
    await commit("5", "Second part, with b", ["src/a.ts", "src/b.ts"], ["4"], written[1]);
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map(({ fields }) => [fields.title, fields.commits?.map((sha) => sha[0]).join(""), fields.files, fields.activity?.edits])).toEqual([
      ["First part", "14", ["src/a.ts"], 1],
      ["Second part, with b", "235", ["src/a.ts", "src/b.ts"], 2],
    ]);
    // Rebased again, the other way around.
    await commit("6", "Second part, with b", ["src/a.ts", "src/b.ts"], ["8"], written[1]);
    await commit("7", "First part", ["src/a.ts"], ["6"]);
    expect((await consolidateSession(ledger, { session: "session-1" })).map(({ fields }) => fields.commits?.map((sha) => sha[0]).join(""))).toEqual(["147", "2356"]);
    // Any version that reaches the main branch means that the change did.
    await new LedgerRecorder(ledger, { origin: { ...human, branch: "main" } }).commits([{ sha: "5".repeat(40), subject: "Second part, with b", at: new Date(time.now()).toISOString() }]);
    expect((await consolidateSession(ledger, { session: "session-1" })).map(({ fields }) => fields.outcome)).toEqual(["completed", "landed"]);
  });

  it("closes work that somebody else committed from the same checkout", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const here = { ...agent, worktree: "main checkout" };
    const work = new LedgerRecorder(ledger, { origin: here });
    const person = (worktree: string, branch = "main") => new LedgerRecorder(ledger, { origin: { ...human, computer: agent.computer!, worktree, branch } });
    const commit = async (recorder: LedgerRecorder, digit: string, ...paths: readonly string[]): Promise<void> => {
      time.advance(2_000);
      await recorder.commits([{ sha: digit.repeat(40), subject: `Commit ${digit}`, files: modified(...paths), at: new Date(time.now()).toISOString() }]);
      time.advance(2_000);
    };
    await work.request("Speed it up");
    await work.edit({ files: modified("src/a.ts", "src/b.ts") });
    await commit(person("another checkout"), "1", "src/a.ts");
    await commit(person("main checkout"), "2", "src/unrelated.ts");
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([{ fields: { outcome: "attempted", files: ["src/a.ts", "src/b.ts"] } }]);
    await commit(person("main checkout"), "3", "src/a.ts", "src/b.ts", "src/mine.ts");
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    // Only what this conversation did is its own.
    expect(receipts).toMatchObject([{ fields: { title: "Commit 3", request: "Speed it up", outcome: "landed", files: ["src/a.ts", "src/b.ts"], commits: ["3".repeat(40)] } }]);
  });

  it("follows files that are renamed, and forgets those that never got into a commit", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const change = (file: LedgerFileChange) => work.recorder.edit({ files: [file] }).then(() => time.advance(1_000));
    const open = async () => (await consolidateSession(ledger, { session: "session-1" })).at(-1)?.fields;
    await change({ path: "src/keep.ts", kind: "modified" });
    // A host can call a new file modified until it knows better.
    await change({ path: "scratch.ts", kind: "modified" });
    await change({ path: "scratch.ts", kind: "added" });
    await change({ path: "src/draft.ts", kind: "added" });
    expect((await open())?.files).toEqual(["scratch.ts", "src/draft.ts", "src/keep.ts"]);
    await change({ path: "scratch.ts", kind: "deleted" });
    await change({ path: "src/final.ts", previousPath: "src/draft.ts", kind: "renamed" });
    await change({ path: "src/new-name.ts", previousPath: "src/old-name.ts", kind: "renamed" });
    expect((await open())?.files).toEqual(["src/final.ts", "src/keep.ts", "src/new-name.ts", "src/old-name.ts"]);
    // Git lists both names of a renamed file.
    await work.commit("1".repeat(40), "Rename", ["src/final.ts", "src/new-name.ts", "src/old-name.ts"]);
    expect(await open()).toMatchObject({ outcome: "attempted", files: ["src/keep.ts"] });
    await session(ledger, time, "run-2").explain({ why: ["It was in the way"] });
    // The rest was undone, so nobody has to finish it.
    await work.recorder.discard(["src/keep.ts"]);
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map(({ fields }) => fields.title)).toEqual(["Rename"]);
    expect((await ledger.records({ order: "oldest" })).items.map((record) => (record as LedgerReceipt).fields.outcome).sort()).toEqual(["abandoned", "completed"]);
    expect((await buildHandoff(ledger)).text).not.toContain("not finished");
  });

  it("does not take an empty commit for work, and counts files that are not listed", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a.ts");
    await work.commit("1".repeat(40), "Trigger CI", []);
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([{ fields: { outcome: "attempted", files: ["src/a.ts"] } }]);
    await work.commit("2".repeat(40), "Generate", Array.from({ length: 1_500 }, (_, index) => `src/part/${index}.ts`));
    const receipt = (await consolidateSession(ledger, { session: "session-1" })).find(({ fields }) => fields.commits);
    expect(receipt?.fields).toMatchObject({ title: "Generate", moreFiles: 500 });
    expect(receipt?.fields.files).toHaveLength(1_000);
    expect(texts(receipt)[0]).toMatch(/^Changed 1500 files/);
  });

  it("takes one file for one file, however its path is written", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("./src/a.ts", "/elsewhere/b.ts", "src//c.ts", "src/./d.ts");
    await work.commit("1".repeat(40), "Change", ["src/a.ts", "src/c.ts", "src/d.ts"]);
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map(({ fields }) => [fields.files, fields.areas])).toEqual([[["src/a.ts", "src/c.ts", "src/d.ts"], ["src"]], [["/elsewhere/b.ts"], ["elsewhere"]]]);
  });

  it("keeps two repositories in one conversation apart", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const [one, two] = ["example/one", "example/two"].map((repository) => new LedgerRecorder(ledger, { origin: { ...agent, repository } })) as [LedgerRecorder, LedgerRecorder];
    await one.edit({ files: modified("src/index.ts") });
    await two.edit({ files: modified("src/index.ts") });
    time.advance(2_000);
    await one.commits([{ sha: "1".repeat(40), subject: "One", files: modified("src/index.ts"), at: new Date(time.now()).toISOString() }]);
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([
      { fields: { title: "One", activity: { edits: 1 } } },
      { fields: { outcome: "attempted", files: ["src/index.ts"], activity: { edits: 1 } } },
    ]);
  });

  it("does not bring an erased receipt back, and records what comes after it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const titles = async (): Promise<readonly string[]> => {
      await consolidateSession(ledger, { session: "session-1" });
      return (await ledger.records()).items.map((record) => record.fields.title).sort();
    };
    await work.ask("Refund Jane Doe");
    await work.explain({ why: ["Jane Doe was charged twice"] });
    await work.edit("src/one.ts", "src/two.ts", "src/three.ts");
    await consolidateSession(ledger, { session: "session-1" });
    await work.commit("1".repeat(40), "First half", ["src/one.ts"]);
    await work.commit("2".repeat(40), "Second half", ["src/two.ts"]);
    expect(await titles()).toEqual(["First half", "Refund Jane Doe", "Second half"]);
    for (const { id, fields } of (await ledger.records()).items) if (fields.title !== "Second half") await ledger.erase({ records: [id], reason: "Remove this one" });
    expect(await titles()).toEqual(["Second half"]);
    await ledger.erase({ records: (await ledger.records()).items.map((record) => record.id), reason: "Remove this one" });
    expect(await titles()).toEqual([]);
    expect(JSON.stringify([await eventsOf(ledger)])).not.toContain("Jane Doe");
    // New work is recorded, also when it is committed together with what was erased.
    await session(ledger, time, "run-2").edit("src/four.ts");
    await work.commit("3".repeat(40), "The rest", ["src/three.ts", "src/four.ts"]);
    expect(await titles()).toEqual(["The rest"]);
    await work.edit("src/five.ts");
    expect(await titles()).toEqual(["Changes to src", "The rest"]);
  });

  it("leaves what a person or an agent corrected, and only adds the news that it landed", async () => {
    for (const outcome of ["completed", "attempted", "abandoned"] as const) {
      const time = new TestTime();
      const ledger = await openTestLedger({ now: time.now });
      const work = session(ledger, time, "run-1");
      await work.ask("Try it");
      await work.edit("src/a/one.ts", "src/a/wrong.ts");
      await work.commit("1".repeat(40), "Try it", ["src/a/one.ts", "src/a/wrong.ts"]);
      const [receipt] = await consolidateSession(ledger, { session: "session-1" });
      const shown = async () => {
        await consolidateSession(ledger, { session: "session-1" });
        const { fields } = (await ledger.record(receipt!.id)) as LedgerReceipt;
        return { outcome: fields.outcome, files: fields.files, areas: fields.areas, request: fields.request };
      };
      await annotateReceipt(ledger, receipt!.id, { outcome, why: ["I tried it"] }, { origin: agent });
      await ledger.revise(receipt!.id, { files: ["src/a/one.ts"], areas: ["core"], request: "Make it work" }, { origin: human });
      const corrected = { outcome, files: ["src/a/one.ts"], areas: ["core"], request: "Make it work" };
      expect(await shown()).toEqual(corrected);
      await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged", branch: "feature", base: "main" });
      // Done and on the main branch is no contradiction. Not done is what they said.
      expect(await shown()).toEqual({ ...corrected, outcome: outcome === "completed" ? "landed" : outcome });
      // Handing the fields back lets consolidation fill them in again.
      await ledger.revise(receipt!.id, { authored: [] }, { origin: human });
      expect(await shown()).toEqual({ outcome: "landed", files: ["src/a/one.ts", "src/a/wrong.ts"], areas: ["a"], request: "Try it" });
    }
  });

  it("gives each commit its own receipt again when two computers put two into one", async () => {
    const time = new TestTime();
    const { one, two, host, everyone } = await twoComputers(time);
    await session(one, time, "run-1").edit("src/a/one.ts");
    await session(one, time, "run-1").edit("src/a/two.ts");
    await consolidateSession(one, { session: "session-1" });
    await everyone();
    await session(one, time, "run-1").commit("1".repeat(40), "First", ["src/a/one.ts", "src/a/two.ts"]);
    await session(two, time, "run-1").commit("2".repeat(40), "Second", ["src/a/one.ts", "src/a/two.ts"]);
    const settle = async (): Promise<number> => {
      for (let round = 0; round < 3; round += 1) {
        for (const ledger of [one, two]) await consolidateSession(ledger, { session: "session-1" });
        await everyone();
      }
      return host.store.last();
    };
    const last = await settle();
    const { items } = await host.records({ inForce: true });
    expect(items.map((record) => [record.conflicts.length, (record as LedgerReceipt).fields.commits]).sort()).toEqual([[0, ["1".repeat(40)]], [0, ["2".repeat(40)]]]);
    expect(await settle()).toBe(last);
  });

  it("puts two receipts of one change together, with everything that was written in either", async () => {
    const time = new TestTime();
    const { one, two, host, everyone } = await twoComputers(time);
    // The conversation goes on at two computers before they hear of each other.
    for (const [ledger, name] of [[one, "one"], [two, "two"]] as const) {
      const work = session(ledger, time, name);
      await work.edit(`src/${name}.ts`);
      await work.run(`npm test ${name}`);
      await work.explain({ decisions: [`Decided on ${name}`], failedApproaches: [`Tried on ${name}`] });
      await consolidateSession(ledger, { session: "session-1" });
    }
    await everyone();
    const both = (await one.records({ order: "oldest" })).items;
    const target = await host.addKnowledge({ type: "regression", title: "It broke", body: [], origin: human });
    await everyone();
    for (const [index, record] of both.entries()) {
      const own = { relations: [{ type: "fixes" as const, target: target.id }, { type: "related" as const, target: both[1 - index]!.id }], tags: [`tag-${index}`], followUps: [{ text: `Later ${index}` }] };
      await [one, two][index]!.revise(record.id, own, { origin: human });
    }
    const settle = async (): Promise<number> => {
      for (let round = 0; round < 3; round += 1) {
        await everyone();
        for (const ledger of [one, two]) await consolidateSession(ledger, { session: "session-1" });
      }
      await everyone();
      return host.store.last();
    };
    const last = await settle();
    const kept = ((await host.records({ kind: "receipt", inForce: true })).items as readonly LedgerReceipt[])[0]!;
    const words = (record: LedgerReceipt) => ({ decisions: record.fields.decisions?.map((item) => item.text).sort(), tags: [...(record.fields.tags ?? [])].sort(), later: record.fields.followUps?.map((item) => item.text).sort(), fixes: record.fields.relations?.filter((item) => item.type === "fixes").length });
    expect((await host.records({ kind: "receipt", inForce: true })).items).toHaveLength(1);
    expect(kept.fields.files).toEqual(["src/one.ts", "src/two.ts"]);
    expect(words(kept)).toEqual({ decisions: ["Decided on one", "Decided on two"], tags: ["tag-0", "tag-1"], later: ["Later 0", "Later 1"], fixes: 1 });
    expect(await settle()).toBe(last);
    // Someone who still has the other one open writes there. That is not lost, and what is removed here stays removed.
    const other = (await host.records({ kind: "receipt", status: ["superseded"] })).items[0]!;
    expect(other.truth.reason).toContain("is part of");
    const [ownTag, copiedTag] = both[0]!.id === kept.id ? ["tag-0", "tag-1"] : ["tag-1", "tag-0"];
    expect(kept.fields.relations?.filter((item) => item.target === kept.id)).toEqual([]);
    await one.revise(kept.id, { tags: kept.fields.tags!.filter((tag) => tag !== copiedTag) }, { origin: human });
    await two.revise(other.id, { decisions: [...((other as LedgerReceipt).fields.decisions ?? []), { text: "Written late", basis: "authored" }] }, { origin: human });
    await settle();
    expect(words((await host.record(kept.id)) as LedgerReceipt)).toMatchObject({ decisions: ["Decided on one", "Decided on two", "Written late"], tags: [ownTag] });
    // Reverting the work does not bring the other receipt back.
    await session(one, time, "one").commit("1".repeat(40), "Both", ["src/one.ts", "src/two.ts"]);
    await session(one, time, "one").commit("2".repeat(40), 'Revert "Both"', ["src/one.ts", "src/two.ts"], ["1".repeat(40)]);
    await settle();
    expect((await host.record(kept.id))?.truth.status).toBe("reverted");
    expect((await host.record(other.id))?.truth.status).toBe("superseded");
    // Erasing one erases both, because each has the other's words.
    await host.erase({ records: [kept.id], reason: "Requested" });
    expect(JSON.stringify(await eventsOf(host))).not.toMatch(/Decided on|Written late/);
  });

  it("takes evidence out of a receipt together with what it is for", async () => {
    const time = new TestTime();
    const { one, two, host, everyone } = await twoComputers(time);
    await session(one, time, "run-1").explain({ why: ["Because"] });
    const [note] = (await one.activity({ types: ["note"] })).items;
    const mark = (text: string) => [{ kind: "activity" as const, ref: note!.id, note: text }];
    const { id } = await one.addReceipt({ title: "Work", outcome: "completed", origin: agent, why: [{ text: "Because", basis: "authored", evidence: [note!.id] }], evidence: mark("explanation, title") });
    await everyone();
    // One computer takes the words out while another only notes that something else is the name now.
    await one.revise(id, { why: undefined, evidence: undefined }, { origin: human });
    await two.revise(id, { evidence: mark("explanation") }, { origin: human });
    await everyone();
    const { fields } = (await host.record(id)) as LedgerReceipt;
    expect([fields.why ?? [], fields.evidence ?? []]).toEqual([[], []]);
  });

  it("goes on with a receipt while someone has to choose between two titles", async () => {
    const time = new TestTime();
    const { one, two, everyone } = await twoComputers(time);
    const work = session(one, time, "run-1");
    await work.edit("src/a.ts");
    await work.run("npm test");
    const [receipt] = await consolidateSession(one, { session: "session-1" });
    await everyone();
    for (const [ledger, title] of [[one, "One title"], [two, "Another title"]] as const) await ledger.revise(receipt!.id, { title }, { origin: human });
    await everyone();
    expect(await one.record(receipt!.id)).toMatchObject({ truth: { status: "confirmed" }, conflicts: [{ field: "title" }] });
    await work.edit("src/a.ts");
    expect(await consolidateSession(one, { session: "session-1" })).toMatchObject([{ truth: { status: "unverified" }, conflicts: [{ field: "title", values: [{}, {}] }] }]);
    // Nor does an explanation choose for them.
    await work.explain({ title: "A third title", why: ["Because"] });
    await work.commit("1".repeat(40), "Commit", ["src/a.ts"]);
    expect(await consolidateSession(one, { session: "session-1" })).toMatchObject([{ fields: { outcome: "completed", why: [{ text: "Because" }], commits: ["1".repeat(40)] }, conflicts: [{ field: "title" }] }]);
    const last = await one.store.last();
    for (let round = 0; round < 3; round += 1) await consolidateSession(one, { session: "session-1" });
    expect(await one.store.last()).toBe(last);
    const settled = await one.revise(receipt!.id, { title: "One title" }, { origin: human });
    expect(settled).toMatchObject({ conflicts: [], fields: { title: "One title", outcome: "completed" } });
  });

  it("counts a commit as landed once it is seen on the main branch", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a.ts");
    const commit = { sha: "1".repeat(40), subject: "Topic", files: modified("src/a.ts"), at: new Date(time.now()).toISOString() };
    await work.recorder.commits([commit]);
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([{ fields: { outcome: "completed" } }]);
    const main = new LedgerRecorder(ledger, { origin: { ...human, branch: "main" } });
    const ids = [...(await main.commits([commit, commit])), ...(await main.commits([commit]))];
    expect(new Set(ids).size).toBe(1);
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([{ fields: { outcome: "landed" } }]);
    expect((await ledger.activity({ types: ["commit"] })).items).toHaveLength(1);
  });

  it("settles when an edit is reported after its commit and one computer has forgotten that time", async () => {
    const day = 86_400_000;
    const time = new TestTime();
    const { one, two, host, everyone } = await twoComputers(time);
    const work = session(one, time, "run-1");
    await work.edit("src/a.ts");
    const during = new Date(time.now() - 500).toISOString();
    await work.commit("1".repeat(40), "First", ["src/a.ts"]);
    time.advance(day);
    await work.recorder.edit({ files: modified("src/a.ts", "src/b.ts"), at: during });
    await everyone();
    time.advance(89.5 * day);
    expect(await maintainLedger(two, { activityDays: 90 })).toMatchObject({ expiredActivity: 2 });
    let last = 0;
    for (let round = 0; round < 8; round += 1) {
      for (const ledger of [one, two]) await consolidateSession(ledger, { session: "session-1" });
      await everyone();
      if (round === 5) last = await host.store.last();
    }
    expect(await host.store.last()).toBe(last);
    expect((await host.records({ limit: 500 })).items).toHaveLength(2);
  });

  it("gives a conversation its receipt back when it turns out to have made some of the edits", async () => {
    const time = new TestTime();
    const { one, two, host, everyone } = await twoComputers(time);
    const commit = { sha: "1".repeat(40), subject: "Together", files: modified("src/a.ts", "src/b.ts"), at: new Date(time.now() + 5_000).toISOString() };
    const [mine, theirs] = [new LedgerRecorder(one, { origin: { ...agent, session: "mine" } }), new LedgerRecorder(two, { origin: { ...agent, session: "theirs" } })];
    await mine.edit({ files: modified("src/a.ts") });
    await theirs.commits([commit]);
    await consolidateSession(two, { session: "theirs" });
    await everyone();
    await mine.commits([commit]);
    await consolidateSession(one, { session: "mine" });
    await everyone();
    expect((await host.records({ inForce: true })).items).toHaveLength(1);
    // Its edits are reported late.
    await theirs.edit({ files: modified("src/b.ts"), at: new Date(time.now()).toISOString() });
    const settle = async (): Promise<number> => {
      for (let round = 0; round < 3; round += 1) {
        await consolidateSession(two, { session: "theirs" });
        await consolidateSession(one, { session: "mine" });
        await everyone();
      }
      return host.store.last();
    };
    const last = await settle();
    expect((await host.records({ inForce: true })).items.map((record) => record.fields.origin.session).sort()).toEqual(["mine", "theirs"]);
    expect(await settle()).toBe(last);
  });

  it("does not write the receipt of a commit again for another conversation once it is erased", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const commit = { sha: "1".repeat(40), subject: "Private words", files: modified("src/a.ts"), at: new Date(time.now() + 5_000).toISOString() };
    for (const name of ["mine", "theirs"]) {
      const recorder = new LedgerRecorder(ledger, { origin: { ...agent, session: name } });
      if (name === "mine") await recorder.edit({ files: commit.files });
      await recorder.commits([commit]);
    }
    const [receipt] = await consolidateSession(ledger, { session: "mine" });
    await ledger.erase({ records: [receipt!.id], reason: "Requested" });
    for (const name of ["theirs", "mine"]) expect(await consolidateSession(ledger, { session: name })).toEqual([]);
    expect((await ledger.records()).items).toEqual([]);
  });

  /** Every receipt that still holds, by name: how it is called, how it ended, its commits by their first digit, and why. */
  const shown = async (ledger: Ledger): Promise<readonly unknown[]> => {
    await consolidateSession(ledger, { session: "session-1" });
    const { items } = await ledger.records({ kind: "receipt", inForce: true, order: "oldest" });
    return (items as readonly LedgerReceipt[]).map(({ fields }) => [fields.title, fields.outcome, (fields.commits ?? []).map((sha) => sha[0]).join(), (fields.why ?? []).map((item) => item.text).join()]).sort((left, right) => (String(left) < String(right) ? -1 : 1));
  };

  it("moves each explanation along with the work it is about", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/login.ts", "src/session.ts", "notes.md");
    await work.explain({ title: "Stop the login loop", why: ["The cookie was late"], followUps: [{ text: "Tell support" }], alternatives: [{ option: "Two cookies", reason: "Slower" }] });
    const second = session(ledger, time, "run-2");
    await second.edit("src/cache.ts");
    await second.explain({ title: "Cache avatars", why: ["They were slow"] });
    expect(await shown(ledger)).toEqual([["Cache avatars", "attempted", "", "The cookie was late,They were slow"]]);
    // Two of its three files are committed, and the rest stays behind without the words.
    await second.commit("1".repeat(40), "Login", ["src/login.ts", "src/session.ts"]);
    expect(await shown(ledger)).toEqual([["Cache avatars", "attempted", "", "They were slow"], ["Stop the login loop", "completed", "1", "The cookie was late"]]);
    await second.commit("2".repeat(40), "Cache", ["src/cache.ts"]);
    const receipts = await shown(ledger);
    expect(receipts).toEqual([["Cache avatars", "completed", "2", "They were slow"], ["Changes to docs", "attempted", "", ""], ["Stop the login loop", "completed", "1", "The cookie was late"]]);
    expect(((await ledger.recordsForCommit("1".repeat(40)))[0] as LedgerReceipt).fields).toMatchObject({ followUps: [{ text: "Tell support" }], alternatives: [{ option: "Two cookies" }] });
    const last = await ledger.store.last();
    expect(await shown(ledger)).toEqual(receipts);
    expect(await ledger.store.last()).toBe(last);
    // What a person takes out stays out, and what they tick stays ticked.
    const [login] = await ledger.recordsForCommit("1".repeat(40));
    await ledger.revise(login!.id, { why: [], followUps: [{ text: "Tell support", done: true }] }, { origin: human });
    await session(ledger, time, "run-1").explain({ why: ["And it was short"], followUps: [{ text: "Tell support" }] });
    expect(await shown(ledger)).toContainEqual(["Stop the login loop", "completed", "1", "And it was short"]);
    expect(((await ledger.record(login!.id)) as LedgerReceipt).fields.followUps).toMatchObject([{ text: "Tell support", done: true }]);
  });

  it("does not leave the name behind when the words move to a commit", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    for (const name of ["a", "b", "c"]) await work.edit(`src/${name}.ts`);
    await work.explain({ title: "Stop the login loop", why: ["The cookie was late"] });
    await shown(ledger);
    await work.commit("1".repeat(40), "One of three", ["src/a.ts"]);
    expect(await shown(ledger)).toEqual([["One of three", "completed", "1", ""], ["Stop the login loop", "attempted", "", "The cookie was late"]]);
    // The other two are thrown away, so all that is left of that work is in the commit.
    await work.recorder.discard(["src/b.ts", "src/c.ts"]);
    expect(await shown(ledger)).toEqual([["Changes to src", "abandoned", "", ""], ["Stop the login loop", "completed", "1", "The cookie was late"]]);
  });

  it("moves words the way a person left them, and leaves what both explanations said", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").edit("src/a.ts", "src/b.ts");
    await session(ledger, time, "run-1").explain({ why: ["First", "Both"] });
    await session(ledger, time, "run-2").edit("src/c.ts");
    await session(ledger, time, "run-2").explain({ why: ["Second", "Both", "Wrong"] });
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt?.fields.why?.map((item) => item.text)).toEqual(["First", "Both", "Second", "Wrong"]);
    const reworded = receipt!.fields.why!.filter((item) => item.text !== "Wrong").map((item) => (item.text === "Second" ? { ...item, text: "Second, in better words" } : item));
    await ledger.revise(receipt!.id, { why: reworded }, { origin: human });
    await session(ledger, time, "run-2").commit("1".repeat(40), "Commit", ["src/a.ts", "src/b.ts"]);
    const [committed, left] = (await consolidateSession(ledger, { session: "session-1" })).map(({ fields }) => fields.why?.map((item) => item.text).sort());
    expect([committed, left]).toEqual([["Both", "First"], ["Both", "Second, in better words"]]);
  });

  it("keeps words about discarded work out of other receipts", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/one.ts");
    await work.commit("1".repeat(40), "One", ["src/one.ts"]);
    await work.edit("src/two.ts");
    await work.explain({ why: ["To try it"] });
    await shown(ledger);
    await session(ledger, time, "run-2").recorder.discard(["src/two.ts"]);
    expect(await shown(ledger)).toEqual([["Changes to src", "abandoned", "", "To try it"], ["One", "completed", "1", ""]]);
    // A question later is about the last work that is still there, and a name for something else is not.
    await session(ledger, time, "run-3").explain({ why: ["Asked later"] });
    await session(ledger, time, "run-4").explain({ title: "Search is slow", why: ["No index"] });
    expect(await shown(ledger)).toEqual([["Changes to src", "abandoned", "", "To try it"], ["One", "completed", "1", "Asked later"], ["Search is slow", "completed", "", "No index"]]);
  });

  it("takes an explanation to be about what was done since the last one", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a.ts", "src/b.ts", "src/c.ts");
    await work.explain({ why: ["About three files"] });
    await work.edit("src/d.ts");
    await work.explain({ why: ["About one file"] });
    await work.commit("1".repeat(40), "Three", ["src/a.ts", "src/b.ts", "src/c.ts"]);
    await work.commit("2".repeat(40), "One", ["src/d.ts"]);
    expect(await shown(ledger)).toEqual([["One", "completed", "2", "About one file"], ["Three", "completed", "1", "About three files"]]);
    // As many files are committed as are left. What is committed counts.
    await work.edit("src/e.ts", "src/f.ts");
    await work.explain({ why: ["About two files"] });
    await shown(ledger);
    await work.commit("3".repeat(40), "Two", ["src/f.ts"]);
    expect(await shown(ledger)).toContainEqual(["Two", "completed", "3", "About two files"]);
  });

  it("follows the files of a commit that was explained and then amended", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const authoredAt = new Date(time.now()).toISOString();
    const commit = (digit: string, ...files: readonly string[]) => work.recorder.commits([{ sha: digit.repeat(40), subject: `Version ${digit}`, files: modified(...files), authoredAt }]).then(() => time.advance(1_000));
    await work.edit("src/a.ts", "src/b.ts", "src/c.ts");
    await commit("1", "src/a.ts", "src/b.ts", "src/c.ts");
    await work.explain({ why: ["About all three"] });
    expect(await shown(ledger)).toEqual([["Version 1", "completed", "1", "About all three"]]);
    await commit("2", "src/a.ts");
    expect(await shown(ledger)).toEqual([["Changes to src", "attempted", "", "About all three"], ["Version 2", "completed", "1,2", ""]]);
  });

  it("takes words about discarded work out of a receipt that became a commit's", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").edit("src/a.ts", "src/b.ts");
    await session(ledger, time, "run-1").explain({ why: ["Kept"] });
    const second = session(ledger, time, "run-2");
    await second.edit("src/c.ts");
    await second.explain({ why: ["Thrown away"] });
    expect(await shown(ledger)).toEqual([["Changes to src", "attempted", "", "Kept,Thrown away"]]);
    await second.commit("1".repeat(40), "Commit", ["src/a.ts", "src/b.ts"]);
    await second.recorder.discard(["src/c.ts"]);
    expect(await shown(ledger)).toEqual([["Commit", "completed", "1", "Kept"], ["Thrown away", "completed", "", "Thrown away"]]);
  });

  it("holds what an explanation says about the outcome until the work goes on", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/retry.ts");
    await work.run("npm test");
    await work.explain({ title: "Retry uploads", outcome: "attempted" });
    expect(await shown(ledger)).toEqual([["Retry uploads", "attempted", "", ""]]);
    await session(ledger, time, "run-2").edit("src/retry.ts");
    await work.run("npm test");
    expect(await shown(ledger)).toEqual([["Retry uploads", "completed", "", ""]]);
    await work.explain({ outcome: "attempted" });
    await work.commit("1".repeat(40), "Retry", ["src/retry.ts"]);
    expect(await shown(ledger)).toEqual([["Retry uploads", "completed", "1", ""]]);
  });

  it("knows which commits a pull request took to the main branch", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const pull = (number: number, state: "open" | "merged" | "closed", base: string, head: string) => work.recorder.pullRequest({ url: `https://example.com/pull/${number}`, state, branch: "feature", base, head: head.repeat(40) }).then(() => time.advance(1_000));
    const commit = async (digit: string, parent: string): Promise<void> => {
      await work.edit(`src/${digit}.ts`);
      await work.recorder.commits([{ sha: digit.repeat(40), subject: digit, files: modified(`src/${digit}.ts`), parents: [parent.repeat(40)] }]);
      time.advance(1_000);
    };
    const landed = async () => (await shown(ledger)).filter((item) => (item as readonly string[])[1] === "landed").map((item) => (item as readonly string[])[0]);
    await commit("1", "0");
    await pull(1, "open", "develop", "1");
    await commit("2", "1");
    // The second commit was never pushed, and the branch it went to is not the main one.
    await pull(1, "merged", "develop", "1");
    expect(await landed()).toEqual([]);
    expect(((await ledger.recordsForCommit("2".repeat(40)))[0] as LedgerReceipt).fields.pullRequests).toBeUndefined();
    // Closed, opened again, and merged with one more commit, but not with the last one.
    await pull(2, "open", "main", "2");
    await pull(2, "closed", "main", "2");
    expect(await landed()).toEqual([]);
    await pull(2, "open", "main", "2");
    await commit("3", "2");
    await commit("4", "3");
    await pull(2, "merged", "main", "3");
    await pull(2, "merged", "main", "3");
    expect(await landed()).toEqual(["1", "2", "3"]);
    expect((await ledger.activity({ types: ["pull-request"] })).items).toHaveLength(6);
    expect((await ledger.activity({ pullRequest: "https://example.com/pull/2" })).items).toHaveLength(4);
    // It was a mistake, and somebody erased it.
    await ledger.erase({ events: [(await ledger.activity({ pullRequest: "https://example.com/pull/2" })).items[0]!.id], reason: "Wrong" });
    expect(await landed()).toEqual([]);
  });

  it("leaves out what was committed after the last push, also when no commit says what it was built on", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    for (const digit of ["1", "2", "3"]) await work.commit(digit.repeat(40), digit, [`src/${digit}.ts`]);
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged", branch: "feature", base: "main", head: "2".repeat(40) });
    expect(await shown(ledger)).toEqual([["1", "landed", "1", ""], ["2", "landed", "2", ""], ["3", "completed", "3", ""]]);
  });

  it("does not take the commit that merging made for work", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a.ts");
    await work.commit("1".repeat(40), "Work", ["src/a.ts"]);
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged", branch: "feature", base: "main", mergeCommit: "9".repeat(40) });
    time.advance(1_000);
    await session(ledger, time, "run-1", "main").commit("9".repeat(40), "Work (#1)", ["src/a.ts"]);
    await session(ledger, time, "run-1", "main").recorder.commits([{ sha: "8".repeat(40), subject: "A colleague's", files: modified("src/b.ts"), foreign: true }]);
    expect(await shown(ledger)).toEqual([["Work", "landed", "1", ""]]);
  });

  it("writes nothing more once somebody took a commit out of a receipt", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/one.ts", "src/two.ts");
    await work.explain({ why: ["Because"] });
    await consolidateSession(ledger, { session: "session-1" });
    await work.commit("1".repeat(40), "One", ["src/one.ts"]);
    await shown(ledger);
    const [receipt] = await ledger.recordsForCommit("1".repeat(40));
    await ledger.revise(receipt!.id, { commits: [] }, { origin: human });
    const after = await shown(ledger);
    expect(after).toHaveLength(3);
    expect(after).toEqual(expect.arrayContaining([["One", "completed", "", "Because"], ["One", "completed", "1", ""], ["Changes to src", "attempted", "", ""]]));
    const last = await ledger.store.last();
    for (let round = 0; round < 5; round += 1) expect(await shown(ledger)).toEqual(after);
    expect(await ledger.store.last()).toBe(last);
    // Nor does erasing it say anything about the work that is still open.
    await ledger.erase({ records: [receipt!.id], reason: "Requested" });
    expect(await shown(ledger)).toEqual([["Changes to src", "attempted", "", ""], ["One", "completed", "1", ""]]);
  });

  it("keeps apart what two checkouts changed in one file when somebody commits one of them", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const [one, two] = ["one", "two"].map((worktree) => new LedgerRecorder(ledger, { origin: { ...agent, worktree } })) as [LedgerRecorder, LedgerRecorder];
    await two.edit({ files: modified("src/a.ts") });
    time.advance(1_000);
    await one.edit({ files: modified("src/a.ts") });
    time.advance(1_000);
    await new LedgerRecorder(ledger, { origin: { ...human, computer: agent.computer!, worktree: "one" } }).commits([{ sha: "1".repeat(40), subject: "By hand", files: modified("src/a.ts") }]);
    const receipts = await shown(ledger);
    expect(receipts).toEqual([["By hand", "completed", "1", ""], ["Changes to src", "attempted", "", ""]]);
    const last = await ledger.store.last();
    for (let round = 0; round < 3; round += 1) expect(await shown(ledger)).toEqual(receipts);
    expect(await ledger.store.last()).toBe(last);
  });

  it("puts a receipt of words into the one of their work once that is known", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.explain({ title: "Retry uploads", why: ["They failed"] });
    expect(await shown(ledger)).toEqual([["Retry uploads", "completed", "", "They failed"]]);
    // What the run did is reported late.
    await work.edit("src/a.ts");
    expect(await shown(ledger)).toEqual([["Retry uploads", "attempted", "", "They failed"]]);
    expect((await ledger.records({ status: ["superseded"] })).items).toHaveLength(1);
  });

  it("takes the name along with the words, and goes on after some of the work was erased", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.ask("Do both");
    await work.edit("src/a.ts", "src/b.ts", "src/c.ts");
    await work.explain({ title: "Name of both", why: ["For a and b"] });
    await consolidateSession(ledger, { session: "session-1" });
    // The request is erased, which the receipt rests on. It is not waited for.
    await ledger.erase({ events: [(await ledger.activity({ types: ["request"] })).items[0]!.id], reason: "Requested" });
    await work.edit("src/d.ts");
    await work.explain({ why: ["For d"] });
    await consolidateSession(ledger, { session: "session-1" });
    await work.commit("1".repeat(40), "Commit d", ["src/d.ts"]);
    expect(await shown(ledger)).toEqual([["Commit d", "completed", "1", "For d"], ["Name of both", "attempted", "", "For a and b"]]);
    // Two of its three files are committed. What is left does not keep the name.
    await work.commit("2".repeat(40), "Commit a and b", ["src/a.ts", "src/b.ts"]);
    expect(await shown(ledger)).toEqual([["Changes to src", "attempted", "", ""], ["Commit d", "completed", "1", "For d"], ["Name of both", "completed", "2", "For a and b"]]);
  });

  it("gives a commit that was taken out of its own receipt one more, and only one", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/one.ts");
    await work.commit("1".repeat(40), "One", ["src/one.ts"]);
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    await ledger.revise(receipt!.id, { commits: [] }, { origin: human });
    expect(await shown(ledger)).toEqual([["One", "completed", "", ""], ["One", "completed", "1", ""]]);
    const last = await ledger.store.last();
    for (let round = 0; round < 3; round += 1) await consolidateSession(ledger, { session: "session-1" });
    expect(await ledger.store.last()).toBe(last);
  });

  it("names a receipt after the latest explanation when the work behind it expired", async () => {
    const day = 86_400_000;
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/one.ts");
    await work.explain({ title: "First name" });
    await work.commit("1".repeat(40), "One", ["src/one.ts"]);
    expect(await shown(ledger)).toEqual([["First name", "completed", "1", ""]]);
    time.advance(10 * day);
    await session(ledger, time, "run-1", "topic").commit("1".repeat(40), "One", ["src/one.ts"]);
    time.advance(85 * day);
    await maintainLedger(ledger, { activityDays: 90 });
    // The commit is still there, and what named it is not. News about it does not change the name.
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "open", branch: "topic", base: "main" });
    expect(await shown(ledger)).toEqual([["First name", "completed", "1", ""]]);
    expect(((await ledger.recordsForCommit("1".repeat(40)))[0] as LedgerReceipt).fields.pullRequests).toHaveLength(1);
    await work.explain({ title: "Second name", why: ["Because"] });
    expect(await shown(ledger)).toEqual([["Second name", "completed", "1", "Because"]]);
  });

  it("puts what does not fit into a receipt of its own", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const words = Array.from({ length: 6 }, (_, index) => [`${index} one ${"long ".repeat(3_500)}`.trim(), `${index} two ${"long ".repeat(3_500)}`.trim()]);
    // However often it is summed up on the way.
    const once = await openTestLedger({ now: time.now });
    for (const [index, text] of words.entries()) {
      const work = session(once, time, `run-${index}`);
      await work.edit(`src/${index}.ts`);
      await work.explain({ why: text });
    }
    await consolidateSession(once, { session: "session-1" });
    expect(((await once.records({ kind: "receipt" })).items as readonly LedgerReceipt[]).flatMap(({ fields }) => (fields.why ?? []).map((item) => item.text)).sort()).toEqual(words.flat());
    for (const [index, text] of words.entries()) {
      const work = session(ledger, time, `run-${index}`);
      await work.edit(`src/${index}.ts`);
      await work.explain({ why: text, decisions: Array.from({ length: 45 }, (_, item) => `Decision ${index}.${item}`) });
      await consolidateSession(ledger, { session: "session-1" });
    }
    const receipts = (await ledger.records({ kind: "receipt", inForce: true })).items as readonly LedgerReceipt[];
    expect(receipts.flatMap(({ fields }) => (fields.why ?? []).map((item) => item.text)).sort()).toEqual(words.flat());
    expect(new Set(receipts.flatMap(({ fields }) => (fields.decisions ?? []).map((item) => item.text))).size).toBe(6 * 45);
    expect(receipts.length).toBeGreaterThan(1);
    const last = await ledger.store.last();
    await consolidateSession(ledger, { session: "session-1" });
    expect(await ledger.store.last()).toBe(last);
    // Nobody can call one receipt a part of another by explaining something.
    await session(ledger, time, "run-0").explain({ relations: [{ type: "absorbs", target: receipts[1]!.id }, { type: "related", target: receipts[1]!.id }] });
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.linkedFrom(receipts[1]!.id)).flatMap(({ fields }) => (fields.relations ?? []).map((item) => item.type))).toEqual(["related"]);
  });

  it("erases what was explained about a receipt's work, wherever it went", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/private.ts");
    await work.explain({ why: ["Private reason"] });
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    // Another conversation saw the commit, and explained it too. Both are put together.
    await work.commit("1".repeat(40), "Commit", ["src/private.ts"]);
    const other = new LedgerRecorder(ledger, { origin: { ...agent, session: "session-2", run: "run-9" } });
    await other.commits([{ sha: "1".repeat(40), subject: "Commit", files: modified("src/private.ts") }]);
    await other.explain({ title: "Private review of it", why: ["Private review"] });
    await consolidateSession(ledger, { session: "session-2" });
    await consolidateSession(ledger, { session: "session-1" });
    const { title, summary, why } = ((await ledger.record(receipt!.id)) as LedgerReceipt).fields;
    expect([title, summary?.map((item) => item.text), why?.map((item) => item.text).sort()]).toEqual(["Commit", ["Private review of it"], ["Private reason", "Private review"]]);
    // Erasing that conversation takes its words out of this one's receipt.
    await ledger.erase({ sessions: ["session-2"], reason: "Requested" });
    expect(JSON.stringify(await eventsOf(ledger))).not.toContain("Private review");
    expect(await shown(ledger)).toEqual([["Commit", "completed", "1", "Private reason"]]);
    // What was not in a receipt yet goes with it, and what is explained later is kept.
    await work.edit("src/secret.ts");
    await consolidateSession(ledger, { session: "session-1" });
    await work.explain({ why: ["Secret reason"] });
    const open = (await ledger.records({ kind: "receipt", outcomes: ["attempted"] })).items[0]!;
    await ledger.erase({ records: [open.id], reason: "Requested" });
    expect(JSON.stringify(await eventsOf(ledger))).not.toMatch(/Secret reason/);
    const discard = (await ledger.activity({ types: ["discard"] })).items[0]!.activity;
    expect([discard.files, discard.origin.worktree, discard.origin.repository, discard.origin.session]).toEqual([undefined, undefined, undefined, "session-1"]);
    await ledger.erase({ records: [receipt!.id], reason: "Requested" });
    expect(await shown(ledger)).toEqual([]);
    // What was done since a receipt was written is not in it, and stays when that is erased.
    await work.edit("src/seen.ts");
    const [seen] = await consolidateSession(ledger, { session: "session-1" });
    await work.edit("src/seen.ts");
    await work.edit("src/unseen.ts");
    await ledger.erase({ records: [seen!.id], reason: "Requested" });
    expect(await consolidateSession(ledger, { session: "session-1" })).toMatchObject([{ fields: { files: ["src/seen.ts", "src/unseen.ts"], activity: { edits: 2 } } }]);
    await work.recorder.discard(["src/seen.ts", "src/unseen.ts"]);
    for (const { id } of await consolidateSession(ledger, { session: "session-1" })) await ledger.erase({ records: [id], reason: "Requested" });
    for (const { id } of (await ledger.records()).items) await ledger.erase({ records: [id], reason: "Requested" });
    await work.explain({ why: ["Said afterwards"] });
    expect(await shown(ledger)).toEqual([["Said afterwards", "completed", "", "Said afterwards"]]);
    await work.edit("src/new.ts");
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.records({ kind: "receipt", outcomes: ["attempted"] })).items).toMatchObject([{ fields: { files: ["src/new.ts"] } }]);
  });

  it("leaves open work alone when a committed receipt is erased that took over an uncommitted one", async () => {
    const time = new TestTime();
    const { one, two, host, everyone } = await twoComputers(time);
    await session(one, time, "run-1").edit("src/a.ts");
    await everyone();
    await consolidateSession(two, { session: "session-1" });
    await session(one, time, "run-1").commit("1".repeat(40), "Commit", ["src/a.ts"]);
    await consolidateSession(one, { session: "session-1" });
    for (let round = 0; round < 2; round += 1) {
      await everyone();
      await consolidateSession(one, { session: "session-1" });
    }
    await session(one, time, "run-2").edit("src/b.ts");
    await consolidateSession(one, { session: "session-1" });
    await everyone();
    const [receipt] = await host.recordsForCommit("1".repeat(40));
    expect(receipt?.fields.relations).toMatchObject([{ type: "absorbs" }]);
    await one.erase({ records: [receipt!.id], reason: "Requested" });
    expect((await one.activity({ types: ["discard"] })).items).toEqual([]);
    expect(await shown(one)).toEqual([["Changes to src", "attempted", "", ""]]);
  });

  it("erases a conversation with thousands of receipts", { timeout: 60_000 }, async () => {
    const ledger = await openTestLedger();
    const ids: string[] = [];
    for (let index = 0; index < 2_050; index += 1) ids.push((await ledger.addReceipt({ title: `Receipt ${index}`, outcome: "completed", origin: agent })).id);
    // Two others took over the words of the first and of the last one.
    for (const ref of [ids[0]!, ids.at(-1)!]) await ledger.addReceipt({ title: "Took one over", outcome: "completed", origin: { ...agent, session: "session-2", thread: "thread-2" }, evidence: [{ kind: "record", ref }] });
    expect((await ledger.erase({ sessions: ["session-1"], reason: "Requested" })).records).toHaveLength(2_052);
    expect((await ledger.records()).items).toEqual([]);
  });

  it("finds the request of a run even when it is reported after the edits", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").ask("Something else");
    const work = session(ledger, time, "run-2");
    await work.edit("src/a.ts");
    await work.ask("Make uploads retry");
    await work.edit("src/a.ts");
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.fields.request).toBe("Make uploads retry");
  });

  it("keeps everything that is written into one receipt at the same time", async () => {
    const ledger = await openTestLedger();
    const receipt = await ledger.addReceipt({ title: "Work", outcome: "completed", origin: agent });
    await Promise.all(["one", "two", "three"].map((name) => annotateReceipt(ledger, receipt.id, { why: [name] }, { origin: agent })));
    expect(((await ledger.record(receipt.id)) as LedgerReceipt).fields.why?.map((item) => item.text)).toEqual(["one", "two", "three"]);
    await expect(annotateReceipt(ledger, "R99", { why: ["Nobody"] }, { origin: agent })).rejects.toMatchObject({ code: "record-not-found" });
  });

  it("finds its receipts again in a conversation with hundreds of them", { timeout: 30_000 }, async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const recorder = new LedgerRecorder(ledger, { origin: { ...agent, branch: "topic" } });
    const count = 520;
    for (let index = 0; index < count; index += 1) {
      await recorder.edit({ files: modified(`src/a${index}/x.ts`) });
      time.advance(1_000);
      await recorder.commits([{ sha: String(index).padStart(40, "0"), subject: `Commit ${index}`, files: modified(`src/a${index}/x.ts`), at: new Date(time.now()).toISOString() }]);
      time.advance(1_000);
    }
    expect(await consolidateSession(ledger, { session: "session-1" })).toHaveLength(count);
    const last = await ledger.store.last();
    expect(await consolidateSession(ledger, { session: "session-1" })).toHaveLength(count);
    expect(await ledger.store.last()).toBe(last);
  });

  it("marks reverted work as reverted, and brings it back when the revert is reverted", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1", "main");
    const [original, revert, again] = ["1", "2", "3"].map((digit) => digit.repeat(40)) as [string, string, string];
    await work.edit("src/a/one.ts");
    await work.run("npm test");
    await work.commit(original, "Cache results", ["src/a/one.ts"]);
    await work.commit(revert, 'Revert "Cache results"', ["src/a/one.ts"], [original]);
    await consolidateSession(ledger, { session: "session-1" });
    const cached = (await ledger.recordsForCommit(original))[0]!;
    expect(cached).toMatchObject({ fields: { outcome: "landed" }, truth: { status: "reverted" } });
    await work.commit(again, 'Reapply "Cache results"', ["src/a/one.ts"], [revert]);
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.record(cached.id))?.truth.status).toBe("confirmed");
    expect((await ledger.recordsForCommit(revert))[0]?.truth.status).toBe("reverted");
  });
});

describe("catching up from Git", { timeout: 30_000 }, () => {
  async function repository(): Promise<{ root: string; git: (...args: string[]) => string; write: (file: string, text: string) => Promise<void> }> {
    const root = await temporaryDirectory();
    const git = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=Sam", "-c", "user.email=sam@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git("init", "-q", "-b", "main");
    return {
      root,
      git,
      write: async (file, text) => {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), text);
      },
    };
  }

  it("recovers commits made while closed and admits what it cannot recover", async () => {
    const { root, git, write } = await repository();
    await write("src/a.ts", "one\n");
    git("add", "."); git("commit", "-qm", "First");
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const target = { root, checkout: "main", origin: { ...human } };
    expect(await resumeCapture(ledger, target)).toEqual({ commits: 0 });

    await write("src/a.ts", "one\ntwo\n");
    await write("src/naïve file.ts", "x\n");
    git("add", "."); git("commit", "-qm", "Second");
    const second = git("rev-parse", "HEAD");
    git("revert", "--no-edit", second);
    time.advance(60_000);
    expect(await resumeCapture(ledger, target)).toEqual({ commits: 2 });
    const commits = (await ledger.activity({ types: ["commit"], order: "oldest" })).items.map((item) => item.activity);
    expect(commits.map((item) => item.summary)).toEqual(["Second", 'Revert "Second"']);
    expect(commits[0]?.files).toEqual([
      { path: "src/a.ts", kind: "modified", additions: 1, deletions: 0 },
      { path: "src/naïve file.ts", kind: "added", additions: 1, deletions: 0 },
    ]);
    expect(commits[1]?.commit?.reverts).toEqual([second]);
    expect(commits[0]?.origin.branch).toBe("main");

    await write("src/a.ts", "edited while closed\n");
    time.advance(60_000);
    expect(await resumeCapture(ledger, target)).toEqual({ commits: 0, gap: "recorder-offline" });
    expect(await resumeCapture(ledger, target)).toEqual({ commits: 0 });
    git("checkout", "-q", "--", "."); git("commit", "-q", "--amend", "-m", "Rewritten");
    await checkpointCapture(ledger, { root, checkout: "other" });
    expect(await resumeCapture(ledger, target)).toMatchObject({ commits: 1, gap: "history-rewritten" });
    expect((await ledger.activity({ types: ["gap"] })).items.map((item) => item.activity.gap?.reason)).toEqual(["history-rewritten", "recorder-offline"]);
  });

  it("tells what a colleague wrote from what was committed here", async () => {
    const { root, git, write } = await repository();
    const commit = async (name: string, ...options: string[]): Promise<void> => {
      await write(`src/${name}.ts`, `${name}\n`);
      git("add", "."); git("commit", "-qm", name, ...options);
    };
    await commit("base");
    const ledger = await openTestLedger();
    const target = { root, checkout: "main", origin: { ...agent }, watched: true };
    await resumeCapture(ledger, target);
    // A colleague pushed from a clone of their own, and this branch is rebased onto that.
    const theirs = await temporaryDirectory();
    const colleague = (...args: string[]): string =>
      execFileSync("git", ["-c", "user.name=Alex", "-c", "user.email=alex@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: theirs, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git("config", "receive.denyCurrentBranch", "ignore");
    colleague("clone", "-q", root, ".");
    git("switch", "-qc", "topic");
    await commit("mine");
    await commit("by-agent", "--author", "Coder <coder@example.com>");
    for (const name of ["theirs", "picked"]) {
      await writeFile(path.join(theirs, `${name}.ts`), name);
      colleague("add", "."); colleague("commit", "-qm", name);
    }
    colleague("push", "-q", "origin", "HEAD:refs/heads/shared");
    git("rebase", "-q", "shared~1");
    git("cherry-pick", "shared");
    git("commit", "-q", "--amend", "-m", "picked and amended");
    await resumeCapture(ledger, target);
    const found = (await ledger.activity({ types: ["commit"], limit: 50 })).items.map(({ activity }) => [activity.summary, activity.commit?.foreign === true]);
    expect(Object.fromEntries(found)).toEqual({ mine: false, "by-agent": false, theirs: true, "picked and amended": true });
    expect(await pushedHead(root, "topic")).toBeUndefined();
    git("remote", "add", "origin", theirs); git("push", "-q", "origin", "topic");
    const pushed = git("rev-parse", "HEAD");
    await commit("later");
    expect(await pushedHead(root, "topic")).toBe(pushed);
  });

  it("goes on after Git removed the last commit it saw", async () => {
    const { root, git, write } = await repository();
    await write("src/a.ts", "one\n");
    git("add", "."); git("commit", "-qm", "First");
    const ledger = await openTestLedger();
    const target = { root, checkout: "main", origin: human };
    await resumeCapture(ledger, target);
    git("commit", "-q", "--amend", "-m", "Amended");
    git("reflog", "expire", "--expire=now", "--all"); git("gc", "-q", "--prune=now");
    expect(await resumeCapture(ledger, target)).toEqual({ commits: 0, gap: "history-rewritten" });
    expect((await ledger.activity({ types: ["gap"] })).items[0]?.activity.summary).toContain("no longer in Git");
    await write("src/b.ts", "two\n");
    git("add", "."); git("commit", "-qm", "Second");
    expect(await resumeCapture(ledger, target)).toEqual({ commits: 1 });
  });

  it("follows the branch, tells commits apart, and caps an import", async () => {
    const { root, git, write } = await repository();
    const commit = async (name: string): Promise<void> => {
      await write(`src/${name}.ts`, `${name}\n`);
      git("add", "."); git("commit", "-qm", name);
    };
    await commit("base");
    const ledger = await openTestLedger();
    const target = { root, checkout: "main", origin: { ...human }, originOf: (item: { subject: string }) => (item.subject === "by agent" ? agent : human) };
    await resumeCapture(ledger, target);
    git("switch", "-qc", "topic");
    for (const name of ["one", "two", "three"]) await commit(name);
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "topic", "-m", "Merge topic");
    await commit("by agent");
    await write("src/unsaved.ts", "x\n");
    // Loom was watching, so files an agent is still editing are not a gap.
    git("tag", "-m", "First", "v1.0.0"); git("tag", "not-a-version"); git("tag", "web@1.1.0-beta.1");
    expect(await resumeCapture(ledger, { ...target, watched: true })).toEqual({ commits: 2 });
    await resumeCapture(ledger, { ...target, watched: true });
    const releases = (await ledger.activity({ types: ["release"] })).items.map((item) => item.activity.release);
    expect(releases).toHaveLength(2);
    expect(releases).toEqual(expect.arrayContaining([{ version: "v1.0.0", commit: git("rev-parse", "HEAD") }, { version: "web@1.1.0-beta.1", commit: git("rev-parse", "HEAD") }]));
    const [merge, last] = (await ledger.activity({ types: ["merge", "commit"], order: "oldest" })).items;
    expect(merge?.activity).toMatchObject({ type: "merge", summary: "Merge topic", origin: { actor: { kind: "human" } } });
    expect(merge?.activity.files?.map((file) => file.path)).toEqual(["src/one.ts", "src/three.ts", "src/two.ts"]);
    expect(last?.activity.origin).toMatchObject({ session: "session-1", branch: "main" });
    for (const name of ["a", "b", "c", "d"]) await commit(name);
    expect(await resumeCapture(ledger, { ...target, watched: true, maxCommits: 3 })).toEqual({ commits: 3, gap: "bulk-import" });
    expect((await ledger.activity({ types: ["gap"] })).items[0]?.activity.summary).toBe("1 older commit arrived at once and was left out. Git still has the full history.");
  });

  it("tells changes that were undone from those that were committed on another branch", async () => {
    const { root, git, write } = await repository();
    for (const name of ["undone", "elsewhere", "open", "later"]) await write(`src/${name}.ts`, "one\n");
    await write(".gitignore", "local.txt\ndist/\n");
    git("add", ".");
    execFileSync("git", ["-c", "user.name=Sam", "-c", "user.email=sam@example.com", "commit", "-qm", "First"], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
    const time = new TestTime(Math.floor(Date.now() / 1_000) * 1_000 - 60_000);
    const ledger = await openTestLedger({ now: time.now });
    const origin = { ...agent, worktree: "here" };
    const target = { root, checkout: "here", origin: { ...human, computer: agent.computer!, worktree: "here" } };
    await resumeCapture(ledger, target);
    const recorder = new LedgerRecorder(ledger, { origin });
    await recorder.request("Try a few things");
    const change = async (kind: LedgerFileChange["kind"], ...names: readonly string[]): Promise<void> => {
      for (const name of names) await write(name, `two ${kind}\n`);
      await recorder.edit({ files: names.map((file) => ({ path: file, kind })) });
      time.advance(1_000);
    };
    await change("modified", "src/undone.ts", "src/elsewhere.ts", "src/open.ts");
    await change("added", "src/new file.ts", "local.txt", "dist/built.js");
    git("switch", "-qc", "topic");
    git("add", "src/elsewhere.ts"); git("commit", "-qm", "On a topic branch");
    git("switch", "-q", "main");
    git("checkout", "-q", "--", "src/undone.ts");
    // Only main is looked at to catch up, so nobody has heard of the commit on the other branch.
    expect(await resumeCapture(ledger, { ...target, watched: true })).toEqual({ commits: 0 });
    expect(await settleCheckout(ledger, { root, origin })).toEqual({ commits: 1, discarded: 1 });
    expect(await settleCheckout(ledger, { root, origin })).toEqual({ commits: 0, discarded: 0 });
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map(({ fields }) => [fields.title, fields.outcome, fields.files])).toEqual([
      ["On a topic branch", "completed", ["src/elsewhere.ts"]],
      ["Try a few things", "attempted", ["dist/built.js", "local.txt", "src/new file.ts", "src/open.ts"]],
    ]);
    expect((await ledger.activity({ types: ["commit"] })).items[0]?.activity.origin.branch).toBe("topic");
    // It says nothing about a folder without Git, or about edits in another checkout.
    expect(await settleCheckout(ledger, { root: path.dirname(root), origin })).toEqual({ commits: 0, discarded: 0 });
    expect(await settleCheckout(ledger, { root, origin: { ...origin, worktree: "there" } })).toEqual({ commits: 0, discarded: 0 });
  });

  it("does not pass a revision through as an option", async () => {
    await expect(readCommits({ root: ".", since: "--output=/tmp/x" })).rejects.toMatchObject({ code: "invalid-argument" });
  });
});
