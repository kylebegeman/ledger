import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { annotateReceipt, consolidateSession } from "../../src/embedded/consolidate.js";
import { checkpointCapture, readCommits, resumeCapture } from "../../src/embedded/gitHistory.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import type { LedgerFileChange } from "../../src/embedded/model.js";
import { classifyCommand, classifyPath } from "../../src/embedded/policy.js";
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
    expect(open?.fields.summary?.map((item) => item.text)).toEqual(["Changed 7 files (+124 -62) in 62 edits.", "`npm test` failed once during this work, then passed."]);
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
    const seen = await Promise.all((receipt?.fields.summary?.[0]?.evidence ?? []).map((id) => ledger.activityById(id)));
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
    expect(updated?.fields.summary?.map((item) => item.text)).toEqual(["The client reports it.", "Changed 1 file (+4 -2) in 2 edits."]);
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
