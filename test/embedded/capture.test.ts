import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildBriefing } from "../../src/embedded/briefing.js";
import { annotateReceipt, consolidateSession } from "../../src/embedded/consolidate.js";
import { applyPage, readPage } from "../../src/embedded/exchange.js";
import { checkpointCapture, readCommits, resumeCapture } from "../../src/embedded/gitHistory.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import type { LedgerFileChange } from "../../src/embedded/model.js";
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
    commit: (sha: string, subject: string, paths: readonly string[], reverts?: readonly string[]) =>
      step(recorder.commits([{ sha, subject, files: modified(...paths), ...(reverts ? { reverts } : {}) }])),
    recorder,
  };
}

/** What was observed about a receipt, in words. */
const texts = (record: LedgerReceipt | undefined): readonly string[] => (record ? observedStatements(record.fields).map((item) => item.text) : []);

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
    await annotateReceipt(ledger, { origin: agent, title: "Deploy", why: [`Because ${secret}`] });
    const events = await eventsOf(ledger);
    expect(events).toHaveLength(6);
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
    const seen = await Promise.all((receipt?.fields.evidence ?? []).map(({ ref }) => ledger.activityById(ref)));
    expect(seen.map((item) => item?.activity.commit?.sha)).toEqual(["6".repeat(40)]);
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

  it("gives every unit of work a receipt of its own, and writes nothing twice", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").edit("src/auth/a.ts", "src/auth/b.ts", "test/t1.ts", "test/t2.ts", "test/t3.ts");
    await consolidateSession(ledger, { session: "session-1" });
    // Now the tests join other work, and what is left starts with the same edit.
    await session(ledger, time, "run-2").edit("src/cache/x.ts", "src/cache/y.ts", "src/cache/z.ts");
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(new Set(receipts.map((item) => item.id)).size).toBe(2);
    expect(receipts.flatMap((item) => item.fields.files ?? []).sort()).toEqual(["src/auth/a.ts", "src/auth/b.ts", "src/cache/x.ts", "src/cache/y.ts", "src/cache/z.ts", "test/t1.ts", "test/t2.ts", "test/t3.ts"]);
    const last = await ledger.store.last();
    for (let run = 0; run < 5; run += 1) await consolidateSession(ledger, { session: "session-1" });
    expect(await ledger.store.last()).toBe(last);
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
    const origin = { ...agent, run: "run-1" };
    const written = await annotateReceipt(ledger, { origin, why: ["Retries hid the real error"], failedApproaches: ["A longer timeout only delayed it"] });
    await work.edit("src/net/client.ts");
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    expect(receipt?.id).toBe(written.id);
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
    await work.recorder.pullRequest({ url: "https://example.com/pull/9", state: "open" });
    const [again] = await consolidateSession(ledger, { session: "session-1" });
    expect(again?.fields.pullRequests).toEqual(["https://example.com/pull/9"]);
    // One revision for the pull request it went into, and one for the open work the failure is about.
    expect((await ledger.store.last()) - last).toBe(4);
  });

  it("follows a commit into the pull request that was open for it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const pull = (number: number, state: "open" | "merged" | "closed", branch = "feature") =>
      new LedgerRecorder(ledger, { origin: { ...agent, run: "run-1", branch } }).pullRequest({ url: `https://example.com/pull/${number}`, state }).then(() => time.advance(1_000));
    const commit = async (digit: string): Promise<void> => {
      await work.edit(`src/${digit}.ts`);
      await work.commit(digit.repeat(40), `Commit ${digit}`, [`src/${digit}.ts`]);
    };
    await commit("1");
    await pull(7, "open", "elsewhere");
    await pull(1, "open");
    await commit("2");
    await pull(1, "merged");
    await commit("3");
    await pull(2, "open");
    await pull(2, "closed");
    await commit("4");
    await consolidateSession(ledger, { session: "session-1" });
    const shown = (await ledger.records({ order: "oldest" })).items as readonly LedgerReceipt[];
    expect(shown.map(({ fields }) => [fields.title, fields.pullRequests?.map((url) => url.at(-1)).join() ?? "", fields.outcome]).sort()).toEqual([
      ["Commit 1", "1", "landed"], ["Commit 2", "1", "landed"], ["Commit 3", "2", "completed"], ["Commit 4", "", "completed"],
    ]);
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

  it("goes on with the rest when one receipt was erased, and does not bring it back", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    const other = session(ledger, time, "run-2");
    const third = session(ledger, time, "run-3");
    await work.edit("src/one/a.ts");
    await work.commit("1".repeat(40), "First", ["src/one/a.ts"]);
    await work.edit("src/two/a.ts", "src/two/b.ts");
    await other.edit("src/three/a.ts", "src/three/b.ts");
    await annotateReceipt(ledger, { origin: { ...agent, run: "run-3" }, title: "Explained", why: ["Because"] });
    await third.edit("src/four/a.ts", "src/four/b.ts");
    const receipts = await consolidateSession(ledger, { session: "session-1" });
    expect(receipts.map((record) => record.fields.title).sort()).toEqual(["Changes to three", "Changes to two", "Explained", "First"]);
    for (const { id } of receipts.filter((record) => record.fields.title !== "Changes to two")) await ledger.erase({ records: [id], reason: "Remove this one" });
    const titles = async (): Promise<readonly string[]> => (await ledger.records()).items.map((record) => record.fields.title).sort();
    await consolidateSession(ledger, { session: "session-1" });
    expect(await titles()).toEqual(["Changes to two"]);
    // Committing the work does not bring it back either, and everything else is recorded.
    await other.commit("2".repeat(40), "Second", ["src/three/a.ts", "src/three/b.ts"]);
    await third.commit("3".repeat(40), "Third", ["src/four/a.ts", "src/four/b.ts"]);
    await third.edit("src/five/a.ts", "src/five/b.ts");
    await consolidateSession(ledger, { session: "session-1" });
    expect(await titles()).toEqual(["Changes to five", "Changes to two"]);
    // An agent can still explain what it does next.
    expect((await annotateReceipt(ledger, { origin: { ...agent, run: "run-3" }, title: "Next", why: ["More"] })).fields.title).toBe("Next");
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

  it("leaves what a person or an agent corrected, and only adds the news that it landed", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.ask("Try it");
    await work.edit("src/a/one.ts", "src/a/wrong.ts");
    await work.commit("1".repeat(40), "Try it", ["src/a/one.ts", "src/a/wrong.ts"]);
    const [receipt] = await consolidateSession(ledger, { session: "session-1" });
    const shown = async () => {
      await consolidateSession(ledger, { session: "session-1" });
      const { outcome, files, areas, request } = (await ledger.record(receipt!.id))!.fields as LedgerReceipt["fields"];
      return { outcome, files, areas, request };
    };
    await annotateReceipt(ledger, { origin: agent, outcome: "attempted", why: ["It does not work yet"] }, receipt!.id);
    await ledger.revise(receipt!.id, { files: ["src/a/one.ts"], areas: ["core"], request: "Make it work" }, { origin: human });
    const corrected = { outcome: "attempted", files: ["src/a/one.ts"], areas: ["core"], request: "Make it work" };
    expect(await shown()).toEqual(corrected);
    // It reached the main branch after that was said.
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged" });
    expect(await shown()).toEqual({ ...corrected, outcome: "landed" });
    // Someone who takes that back knew about it.
    await ledger.revise(receipt!.id, { outcome: "attempted" }, { origin: human });
    expect(await shown()).toEqual(corrected);
    await ledger.revise(receipt!.id, { outcome: "abandoned" }, { origin: human });
    expect((await shown()).outcome).toBe("abandoned");
    // Handing a field back lets consolidation fill it in again.
    await ledger.revise(receipt!.id, { authored: [] }, { origin: human });
    expect(await shown()).toEqual({ outcome: "landed", files: ["src/a/one.ts", "src/a/wrong.ts"], areas: ["a"], request: "Try it" });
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
    for (const ledger of [one, two]) expect(await ledger.recordsForCommit(commit.sha)).toMatchObject([{ id: receipt!.id, conflicts: [], fields: { title: "Retry uploads that time out" } }]);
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
    const last = await one.store.last();
    for (let round = 0; round < 5; round += 1) await consolidateSession(one, { session: "one" });
    expect(await one.store.last()).toBe(last);
  });

  it("does not leave a receipt behind for work that became part of other work", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").edit("src/one/a.ts", "src/one/b.ts");
    await session(ledger, time, "run-1").run("npm test");
    await session(ledger, time, "run-2").edit("src/two/a.ts", "src/two/b.ts", "src/two/c.ts");
    const origin = { ...agent, run: "run-3" };
    await annotateReceipt(ledger, { origin, title: "Explained", why: ["Because"] });
    await session(ledger, time, "run-3").edit("src/three/a.ts", "src/three/b.ts");
    expect(await consolidateSession(ledger, { session: "session-1" })).toHaveLength(3);
    // One commit takes all three.
    await session(ledger, time, "run-3").commit("1".repeat(40), "Everything", ["one/a", "one/b", "two/a", "two/b", "two/c", "three/a", "three/b"].map((name) => `src/${name}.ts`));
    await consolidateSession(ledger, { session: "session-1" });
    const { items } = await ledger.records({ inForce: true });
    // The receipt that explains something is the one that goes on.
    expect(items).toMatchObject([{ fields: { title: "Explained", commits: ["1".repeat(40)], why: [{ text: "Because" }] } }]);
    expect((await ledger.records({ status: ["superseded"] })).items.map((record) => record.truth.reason)).toEqual(Array.from({ length: 2 }, () => "Its edits are part of this work."));
    // Someone disagrees, and that is the end of it.
    await ledger.assess((await ledger.records({ status: ["superseded"] })).items[0]!.id, { status: "confirmed", reason: "It is worth keeping", origin: human });
    const last = await ledger.store.last();
    for (let round = 0; round < 2; round += 1) await consolidateSession(ledger, { session: "session-1" });
    expect(await ledger.store.last()).toBe(last);
  });

  it("keeps what someone explained in a receipt whose work went into another one", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const names = ["one", "two"] as const;
    for (const name of names) {
      await annotateReceipt(ledger, { origin: { ...agent, run: name }, title: name, decisions: [`Decided in ${name}`] });
      await session(ledger, time, name).edit(`src/${name}/a.ts`, `src/${name}/b.ts`);
    }
    await consolidateSession(ledger, { session: "session-1" });
    await session(ledger, time, "two").commit("1".repeat(40), "Both", names.flatMap((name) => [`src/${name}/a.ts`, `src/${name}/b.ts`]));
    await consolidateSession(ledger, { session: "session-1" });
    expect((await ledger.records({ inForce: true })).items.map((record) => record.truth.status).sort()).toEqual(["partially-superseded", "unverified"]);
    const { text } = await buildBriefing(ledger, { task: "Change one and two", files: ["src/one/a.ts"] });
    expect(text).toContain("Decided in one");
    expect(text).toContain("Decided in two");
    expect(text).not.toContain("not finished");
  });

  it("lets one receipt stand for two commits that two computers put into it", async () => {
    const time = new TestTime();
    const [host, one, two] = [await openTestLedger({ now: time.now }), await openTestLedger({ now: time.now, numbering: false }), await openTestLedger({ now: time.now, numbering: false })];
    const everyone = async (): Promise<void> => {
      for (const ledger of [one, two, one]) await syncLedger(ledger, localTransport(host));
    };
    await session(one, time, "run-1").edit("src/a/one.ts", "src/a/two.ts");
    await consolidateSession(one, { session: "session-1" });
    await everyone();
    await session(one, time, "run-1").commit("1".repeat(40), "First", ["src/a/one.ts"]);
    await session(two, time, "run-1").commit("2".repeat(40), "Second", ["src/a/two.ts"]);
    for (const ledger of [one, two]) await consolidateSession(ledger, { session: "session-1" });
    for (let round = 0; round < 2; round += 1) {
      await everyone();
      for (const ledger of [one, two]) await consolidateSession(ledger, { session: "session-1" });
    }
    await everyone();
    const both = await host.recordsForCommit("1".repeat(40));
    expect(both).toMatchObject([{ conflicts: [], fields: { commits: expect.arrayContaining(["1".repeat(40), "2".repeat(40)]), files: expect.arrayContaining(["src/a/one.ts", "src/a/two.ts"]) } }]);
    const last = await host.store.last();
    for (const ledger of [one, two]) await consolidateSession(ledger, { session: "session-1" });
    await everyone();
    expect(await host.store.last()).toBe(last);
  });

  it("gives work that is separate again a receipt of its own", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    await session(ledger, time, "run-1").edit("src/one/a.ts", "src/one/b.ts");
    await session(ledger, time, "run-2").edit("src/two/a.ts", "src/two/b.ts", "src/two/c.ts");
    const inForce = async (): Promise<readonly (readonly string[])[]> => (await ledger.records({ inForce: true, order: "oldest" })).items.map((record) => [...(record.fields.files ?? [])].sort());
    const [one, two] = [["src/one/a.ts", "src/one/b.ts"], ["src/two/a.ts", "src/two/b.ts", "src/two/c.ts"]];
    await consolidateSession(ledger, { session: "session-1" });
    expect(await inForce()).toHaveLength(2);
    await consolidateSession(ledger, { session: "session-1", maxOpenReceipts: 1 });
    expect(await inForce()).toEqual([[...one!, ...two!]]);
    for (let round = 0; round < 2; round += 1) {
      await consolidateSession(ledger, { session: "session-1" });
      expect(await inForce()).toEqual(expect.arrayContaining([one, two]));
      expect(await inForce()).toHaveLength(2);
    }
  });

  it("still learns that work landed after the edits behind it expired", async () => {
    const day = 86_400_000;
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const work = session(ledger, time, "run-1");
    await work.edit("src/a/one.ts", "src/a/two.ts");
    time.advance(day);
    await work.edit("src/a/three.ts");
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "open" });
    await work.commit("1".repeat(40), "First", ["src/a/one.ts"]);
    await consolidateSession(ledger, { session: "session-1" });
    time.advance(89.5 * day);
    expect(await maintainLedger(ledger, { activityDays: 90 })).toMatchObject({ expiredActivity: 1 });
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged" });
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
    await work.recorder.pullRequest({ url: "https://example.com/pull/1", state: "open" });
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
    expect(await consolidateSession(ledger, { session: "theirs" })).toEqual([receipt]);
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
      await session(two, time, "run-1").recorder.pullRequest({ url: "https://example.com/pull/1", state: "merged" });
      await consolidateSession(two, { session: "session-1" });
      expect(((await two.record(receipt!.id)) as LedgerReceipt).fields.outcome).toBe(outcome === "abandoned" ? "abandoned" : "landed");
    }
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

  it("does not pass a revision through as an option", async () => {
    await expect(readCommits({ root: ".", since: "--output=/tmp/x" })).rejects.toMatchObject({ code: "invalid-argument" });
  });
});
