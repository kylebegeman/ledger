import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import {
  buildBriefing,
  buildChangelog,
  buildHandoff,
  dependentsOf,
  investigateRegression,
  reconstructAt,
  reviewPeriod,
  traceSubject,
} from "../../src/embedded/briefing.js";
import { exportRepository, importRepository } from "../../src/embedded/repository.js";
import { readLedgerDocuments } from "../../src/documents.js";
import { validateDocuments } from "../../src/validate.js";
import { findWorkspace, initWorkspace } from "../../src/workspace.js";
import { agent, check, edit, human, openTestLedger, receipt, temporaryDirectory, TestTime, visible } from "./support.js";

const day = 86_400_000;

describe("truth over time", () => {
  it("lets a person confirm, and an agent only with something that was observed", async () => {
    const ledger = await openTestLedger();
    const rule = await ledger.addKnowledge({ type: "constraint", title: "Writes go through the queue", body: [{ text: "So order holds", basis: "inferred" }], origin: agent });
    expect(rule.truth).toMatchObject({ status: "unverified" });
    const guess = { status: "confirmed" as const, reason: "I believe so", origin: agent };
    await expect(ledger.assess(rule.id, guess)).rejects.toMatchObject({ code: "confirmation-needs-evidence" });
    const [failed, passed, note] = await ledger.append([
      { activity: check("npm test", "failed") },
      { activity: check("npm test", "passed") },
      { activity: { type: "note", summary: "It passed, trust me", origin: agent, basis: "authored" } },
    ]);
    for (const evidence of [failed, note]) {
      await expect(ledger.assess(rule.id, { ...guess, evidence: [evidence!] })).rejects.toMatchObject({ code: "confirmation-needs-evidence" });
    }
    expect((await ledger.assess(rule.id, { ...guess, evidence: [passed!] })).truth).toMatchObject({ status: "confirmed", reason: "I believe so" });
    const written = await ledger.addKnowledge({ type: "decision", title: "Use SQLite", body: [], origin: human });
    expect(written.truth.status).toBe("confirmed");
  });

  it("follows replacements, and restores what a reverted replacement had replaced", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const decide = async (title: string, target?: string) => {
      time.advance(day);
      return ledger.addKnowledge({
        type: "decision", title, body: [], origin: human, ...(target ? { relations: [{ type: "supersedes" as const, target }] } : {}),
      });
    };
    const one = await decide("Poll every second");
    const two = await decide("Poll every minute", one.id);
    const three = await decide("Use events", two.id);
    const statuses = async (): Promise<readonly string[]> => Promise.all([one, two, three].map(async (record) => (await ledger.record(record.id))!.truth.status));
    expect(await statuses()).toEqual(["superseded", "superseded", "confirmed"]);
    expect((await ledger.record(one.id))?.truth).toMatchObject({ source: two.id, reason: "Poll every minute" });

    const before = new Date(time.value).toISOString();
    time.advance(day);
    await ledger.assess(three.id, { status: "invalidated", reason: "Events were dropped", origin: human });
    // The latest replacement no longer counts, so the one before it holds again.
    expect(await statuses()).toEqual(["superseded", "confirmed", "invalidated"]);
    const then = await reconstructAt(ledger, before);
    expect(then.records.map((record) => [record.title, record.truth.status])).toEqual([
      ["Poll every second", "superseded"], ["Poll every minute", "superseded"], ["Use events", "confirmed"],
    ]);
    expect((await reconstructAt(ledger, "2026-12-02T10:00:00Z")).records.map((record) => record.truth.status)).toEqual(["confirmed"]);
  });
});

describe("briefings", () => {
  it("brings decisions, failures, and checks for the files at hand, and nothing for an unrelated task", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const [passed] = await ledger.append([{ activity: check("npm test -- upload", "passed") }]);
    const old = await ledger.addReceipt(receipt("Upload in one request", { files: ["src/upload/client.ts"], invariants: [{ text: "Uploads fit in one request", basis: "authored" }] }));
    time.advance(day);
    const decision = await ledger.addKnowledge({ type: "decision", title: "Upload in parts", body: [{ text: "Large files timed out.", basis: "authored" }], origin: human });
    await ledger.addReceipt(
      receipt("Send uploads in parts", {
        files: ["src/upload/client.ts", "src/upload/parts.ts"], outcome: "landed",
        invariants: [{ text: "Every part carries the upload id", basis: "authored" }],
        failedApproaches: [{ text: "Raising the timeout only moved the failure", basis: "authored" }],
        followUps: [{ text: "Resume after a restart" }, { text: "Rename the flag", done: true }],
        verification: [{ command: "npm test -- upload", outcome: "passed", activity: passed! }],
        relations: [{ type: "supersedes", target: old.id }, { type: "implements", target: decision.id }],
      }),
    );
    await ledger.addReceipt(receipt("Cache thumbnails", { files: ["src/media/cache.ts"] }));

    const briefing = await buildBriefing(ledger, { files: ["src/upload/client.ts"], task: "Make uploads resumable" });
    const texts = Object.fromEntries(Object.entries(briefing.sections).map(([name, items]) => [name, items.map((item) => item.text)]));
    expect(texts).toEqual({
      constraints: ["Every part carries the upload id"],
      decisions: ["Upload in parts: Large files timed out."],
      failedApproaches: ["Raising the timeout only moved the failure"],
      regressions: [],
      openWork: ["Resume after a restart"],
      verification: ["`npm test -- upload` passed"],
      relatedChanges: ["Send uploads in parts"],
    });
    expect(briefing.text).toContain("- Every part carries the upload id [R2]");
    expect(briefing.text).not.toContain("one request");
    expect((await buildBriefing(ledger, { task: "Translate the settings page" })).text).toBe("");
    expect((await buildBriefing(ledger, { task: "please make it so" })).records).toBe(0);
    // Words lead to the same place as paths.
    expect((await buildBriefing(ledger, { task: "resume uploads" })).sections.failedApproaches).toHaveLength(1);
  });

  it("stays inside its budget without letting one section crowd out another", async () => {
    const ledger = await openTestLedger();
    for (let index = 0; index < 30; index += 1) {
      await ledger.addReceipt(
        receipt(`Change ${index}`, {
          files: ["src/a.ts"],
          invariants: [{ text: `Invariant ${index} ${"must hold ".repeat(20)}`, basis: "authored" }],
          failedApproaches: [{ text: `Approach ${index} ${"did not work ".repeat(20)}`, basis: "authored" }],
        }),
      );
    }
    const briefing = await buildBriefing(ledger, { files: ["src/a.ts"], budgetTokens: 400 });
    expect(briefing.tokens).toBeLessThanOrEqual(400);
    expect(briefing.sections.constraints.length).toBeGreaterThan(0);
    expect(briefing.sections.failedApproaches.length).toBeGreaterThan(0);
    expect(briefing.omitted).toBeGreaterThan(0);
  });

  it("says when the history has a hole, and when a record is not verified", async () => {
    const ledger = await openTestLedger();
    await ledger.append([{ activity: { type: "gap", summary: "Files changed while nothing was recording.", origin: agent, basis: "observed", gap: { reason: "recorder-offline", to: "2026-12-05T00:00:00Z" } } }]);
    await ledger.addReceipt(receipt("Rename the flag", { files: ["src/a.ts"] }));
    const { text } = await buildBriefing(ledger, { files: ["src/a.ts"] });
    expect(text).toContain("- Rename the flag [R1, unverified]");
    expect(text).toContain("History gap before 2026-12-05");
  });
});

describe("questions about the past", () => {
  it("finds the last good release and what changed after it", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const at = async (activity: Parameters<typeof ledger.append>[0][number]["activity"]): Promise<string | undefined> => {
      time.advance(3_600_000);
      return (await ledger.append([{ activity }]))[0];
    };
    const release = (version: string) => ({ type: "release" as const, summary: version, origin: human, basis: "observed" as const, key: `release:${version}`, release: { version } });
    await at(release("1.0.0"));
    await at(check("npm test", "passed"));
    await at(release("1.0.1"));
    const passed = await at(check("npm test", "passed"));
    const unrelated = await at(edit(["docs/a.md"]));
    const culprit = await at(edit(["src/queue/index.ts"]));
    await at(release("1.0.2"));
    const failed = await at(check("npm test", "failed"));
    await at(check("npm test", "failed"));
    const found = await investigateRegression(ledger, { command: "npm test", paths: ["src/queue"] });
    expect(found).toMatchObject({ lastPassed: { id: passed }, firstFailed: { id: failed }, lastGoodRelease: { version: "1.0.1" } });
    expect(found.suspects.map((item) => item.activity.id)).toEqual([culprit, unrelated]);
    await at(check("npm test", "passed"));
    expect((await investigateRegression(ledger, { command: "npm test" })).firstFailed?.id).toBe(failed);
    expect(await investigateRegression(ledger, { command: "never ran" })).toEqual({ suspects: [] });
  });

  it("builds a changelog from landed work only", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const ship = async (version: string): Promise<void> => {
      time.advance(1_000);
      await ledger.append([{ activity: { type: "release", summary: version, origin: human, basis: "observed", key: version, release: { version } } }]);
      time.advance(1_000);
    };
    await ledger.addReceipt(receipt("Before the first release", { outcome: "landed" }));
    await ship("1.0.0");
    const [passed] = await ledger.append([{ activity: check("npm test", "passed") }]);
    await ledger.addReceipt(receipt("Faster search", { outcome: "landed", areas: ["search"], verification: [{ command: "npm test", outcome: "passed", activity: passed! }] }));
    const bad = await ledger.addReceipt(receipt("Broken idea", { outcome: "landed" }));
    await ledger.addReceipt(receipt("Undo the broken idea", { outcome: "landed", relations: [{ type: "reverts", target: bad.id }] }));
    await ledger.addReceipt(receipt("Half done", { outcome: "attempted" }));
    await ship("1.0.1");
    await ledger.addReceipt(receipt("Not released yet", { outcome: "landed" }));
    const titles = async (range?: Parameters<typeof buildChangelog>[1]) => (await buildChangelog(ledger, range)).entries.map((entry) => [entry.title, entry.verified]);
    expect(await titles({ from: "1.0.0", to: "1.0.1" })).toEqual([["Faster search", true], ["Undo the broken idea", false]]);
    expect(await titles({ to: "1.0.0" })).toEqual([["Before the first release", false]]);
    expect(await titles()).toEqual([["Not released yet", false]]);
    await expect(buildChangelog(ledger, { to: "9.9.9" })).rejects.toMatchObject({ code: "record-not-found" });
  });

  it("hands a project over, reviews a period, and traces a file", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const added = await ledger.addReceipt(receipt("Add the queue", { outcome: "landed", files: ["src/queue.ts"], why: [{ text: "Uploads raced", basis: "authored" }] }));
    const bug = await ledger.addKnowledge({ type: "regression", title: "Queue drops items", body: [], origin: human });
    const other = await ledger.addKnowledge({ type: "regression", title: "Slow start", body: [], origin: human });
    const rule = await ledger.addKnowledge({ type: "constraint", title: "Order holds", body: [], origin: human });
    const feature = await ledger.addReceipt(receipt("Batch uploads", { relations: [{ type: "depends-on", target: rule.id }] }));
    const later = await ledger.addReceipt(receipt("Batch downloads", { relations: [{ type: "depends-on", target: feature.id }] }));
    time.advance(day);
    const since = new Date(time.value).toISOString();
    await ledger.addReceipt(receipt("Stop dropping items", { files: ["src/queue.ts"], relations: [{ type: "fixes", target: bug.id }] }));
    await ledger.addReceipt(receipt("Persist the queue", { outcome: "attempted", files: ["src/queue.ts"], followUps: [{ text: "Write the migration" }] }));
    await ledger.assess(added.id, { status: "disputed", reason: "It lost data", origin: human });
    await ledger.append([{ activity: edit(["src/queue.ts"]) }]);

    const handoff = await buildHandoff(ledger);
    expect(handoff.problems.map((record) => record.id)).toEqual([other.id, added.id]);
    expect(handoff.openWork.map((record) => record.fields.title)).toEqual(["Persist the queue"]);
    expect(handoff.text).toContain("- Write the migration [R5, unverified]");
    const review = await reviewPeriod(ledger, { since });
    expect(review.receipts.map((record) => record.fields.title)).toEqual(["Persist the queue", "Stop dropping items"]);
    expect(review).toMatchObject({ overturned: [{ id: added.id }], activity: { edit: 1 }, files: 1 });
    const story = await traceSubject(ledger, { path: "src/queue.ts" });
    expect(story.map((step) => step.record.fields.title)).toEqual(["Add the queue", "Stop dropping items", "Persist the queue"]);
    expect(story[0]?.why[0]?.text).toBe("Uploads raced");
    expect(new Set((await dependentsOf(ledger, rule.label)).map((record) => record.id))).toEqual(new Set([feature.id, later.id]));
  });
});

describe("repositories with a Markdown Ledger", { timeout: 30_000 }, () => {
  it("imports this repository's own records once, however often and wherever it runs", async () => {
    const one = await openTestLedger();
    const options = { root: process.cwd(), repository: "github.com/kylebegeman/ledger" };
    const first = await importRepository(one, options);
    expect(first.added).toBeGreaterThan(200);
    expect(await importRepository(one, options)).toEqual({ added: 0, updated: 0, unchanged: first.added, releases: first.releases });
    const [decision] = (await one.records({ types: ["decision"], order: "oldest", limit: 1 })).items;
    expect(decision?.fields.title).toBe("Markdown is the source of truth");
    expect((await one.search("Codex hook approval"))[0]?.record.fields.title).toBe("Keep Codex hook approval across Ledger versions");
    const two = await openTestLedger();
    await importRepository(two, options);
    expect(new Set((await two.records({ limit: 500 })).items.map((record) => record.id))).toEqual(new Set((await one.records({ limit: 500 })).items.map((record) => record.id)));
  });

  it("exports valid Markdown that imports back to the same records", async () => {
    const ledger = await openTestLedger();
    const choice = await ledger.addKnowledge({ type: "decision", title: 'Use "events"', body: [{ text: "## Not a heading\nPolling lagged.", basis: "authored" }], origin: human });
    const old = await ledger.addReceipt(receipt("Poll", { files: ["src/a.ts"], outcome: "landed" }));
    await ledger.addReceipt(
      receipt("Push changes", {
        files: ["src/a.ts"], areas: ["sync"], outcome: "landed", summary: [{ text: "Clients hear about changes.", basis: "authored" }], commits: ["a".repeat(40)],
        verification: [{ command: "npm test", outcome: "passed" }], relations: [{ type: "supersedes", target: old.id }, { type: "implements", target: choice.id }],
      }),
    );
    await ledger.addKnowledge({ type: "lesson", title: "Clocks drift", body: [{ text: "Trust sequence numbers.", basis: "inferred" }], origin: agent });

    const root = await temporaryDirectory();
    await initWorkspace(root);
    for (const file of await exportRepository(ledger)) {
      await mkdir(path.dirname(path.join(root, file.path)), { recursive: true });
      await writeFile(path.join(root, file.path), file.content);
    }
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src/a.ts"), "");
    const workspace = await findWorkspace(root);
    const validation = validateDocuments(workspace, await readLedgerDocuments(workspace));
    expect(validation.errors).toEqual([]);

    const copy = await openTestLedger();
    expect(await importRepository(copy, { root, repository: "elsewhere" })).toMatchObject({ added: 4 });
    const summary = async (from: typeof ledger) =>
      (await from.records({ limit: 500 })).items.map((record) => [record.id, record.fields.title, record.truth.status === "superseded", record.fields.relations?.length ?? 0]).sort();
    expect(await summary(copy)).toEqual(await summary(ledger));
  });
});

describe("the package entry points", () => {
  it.each(["engine", "capture", "sync", "context", "repository"])("%s runs from a single bundled file", { timeout: 30_000 }, async (name) => {
    const manifest = JSON.parse(await readFile("package.json", "utf8")) as { exports: Record<string, { import: string }> };
    expect(manifest.exports[`./${name}`]?.import).toBe(`./dist/embedded/entry/${name}.js`);
    const result = await build({
      entryPoints: [`src/embedded/entry/${name}.ts`], bundle: true, write: false, metafile: true, platform: "node", logLevel: "silent",
      // The YAML parser is CommonJS on Node, so only the repository bridge needs a bundle that has require.
      format: name === "repository" ? "cjs" : "esm", outfile: name === "repository" ? "bundle.cjs" : "bundle.mjs",
    });
    const output = Object.values(result.metafile.outputs)[0]!;
    const external = output.imports.map((item) => item.path.replace(/^node:/, ""));
    expect(external.filter((item) => !builtinModules.includes(item) && item !== "sqlite")).toEqual([]);
    // A host bundles these into one file, so nothing may be loaded relative to a module.
    expect(result.outputFiles[0]?.text).not.toContain("import.meta");
    expect(Object.keys(output.inputs).filter((file) => /src\/(?:render|reader|mcp|serve|engine|cli)/.test(file))).toEqual([]);
    const file = path.join(await temporaryDirectory(), name === "repository" ? "bundle.cjs" : "bundle.mjs");
    await writeFile(file, result.outputFiles[0]!.contents);
    const source = await import(`../../src/embedded/entry/${name}.ts`);
    const { stdout } = await promisify(execFile)(process.execPath, ["-e", `import(process.argv[1]).then((module) => console.log(Object.keys(module.default ?? module).sort().join()))`, pathToFileURL(file).href]);
    expect(stdout.trim()).toBe(Object.keys(source).sort().join());
  });
});

it("shows the same history through every query", async () => {
  const ledger = await openTestLedger();
  await ledger.append([{ activity: edit(["src/a.ts"]) }]);
  expect(await visible(ledger)).toMatchObject({ vector: { [ledger.replica]: 1 } });
});
