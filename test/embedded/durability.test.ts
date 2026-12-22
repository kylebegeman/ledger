import { appendFile, readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { consolidateSession } from "../../src/embedded/consolidate.js";
import { applyPage, maxPageEvents, readPage, type LedgerSyncPage } from "../../src/embedded/exchange.js";
import { openFileStore } from "../../src/embedded/fileStore.js";
import { createId, hashEvent, linkAfter, sha256 } from "../../src/embedded/identity.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import { shortHash, shortHashLength, type LedgerEvent, type LedgerEventBody, type LedgerWithheldRange } from "../../src/embedded/model.js";
import { LedgerRecorder } from "../../src/embedded/recorder.js";
import { redactSecrets } from "../../src/embedded/redact.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { withholdEvents } from "../../src/embedded/store.js";
import { createSyncHost, exportBundle, importBundle, localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import { coveragePatternMatches } from "../../src/pathPatterns.js";
import { agent, check, copyOf, edit, human, openStore, openTestLedger, random, receipt, sharedLedger, storeKinds, temporaryDirectory, TestTime, visible } from "./support.js";

const titles = async (ledger: Ledger): Promise<readonly string[]> => (await ledger.records({ limit: 500 })).items.map((record) => record.fields.title).sort();
const paths = async (ledger: Ledger): Promise<readonly string[]> =>
  (await ledger.activity({ types: ["edit"], limit: 500 })).items.map((item) => item.activity.files?.[0]?.path ?? "").sort();

/** A log written by hand, as a broken or hostile client could send it. */
function forge(bodies: readonly LedgerEventBody[], options: { replica?: string; wall?: number } = {}): { page: LedgerSyncPage; replica: string } {
  const replica = options.replica ?? createId("rep");
  const events: LedgerEvent[] = [];
  let prev: string | undefined;
  for (const [index, body] of bodies.entries()) {
    const id = createId("evt");
    const content = {
      v: 1 as const, id, at: "2026-12-01T00:00:00.000Z", body, salt: "0".repeat(32),
      clock: `${String((options.wall ?? Date.parse("2026-12-01")) + index).padStart(15, "0")}-0000-${id.slice(4)}`,
    };
    const event = { ...content, hash: hashEvent(content), replica, seq: index + 1, ...(prev ? { prev } : {}) };
    prev = linkAfter(prev, event.hash);
    events.push(event);
  }
  return { replica, page: { protocol: 1, ledger: sharedLedger, events, withheld: [], blobs: [], heads: {}, divergences: [], more: false } };
}

describe("copies of one replica", () => {
  it("are told apart when both have the same number of events", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger();
    await original.append([{ activity: edit(["src/shared.ts"]) }]);
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original);
    await original.append([{ activity: edit(["src/original.ts"]) }]);
    await copy.append([{ activity: edit(["src/copy.ts"]) }]);
    await syncLedger(original, localTransport(host));
    expect(await syncLedger(copy, localTransport(host))).toMatchObject({ complete: true, moved: [{ events: 1 }], pushed: 1 });
    expect(await paths(host)).toEqual(["src/copy.ts", "src/original.ts", "src/shared.ts"]);
  });

  it("are told apart after the host's events expired", { timeout: 30_000 }, async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const original = await openTestLedger({ now: time.now });
    for (let index = 0; index < 150; index += 1) await original.append([{ activity: edit([`src/${index}.ts`]) }]);
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original, { upTo: 130, now: time.now });
    for (let index = 0; index < 30; index += 1) await copy.addReceipt(receipt(`Copy ${index}`));
    time.advance(90 * 86_400_000);
    await maintainLedger(host, { activityDays: 1 });
    const report = await syncLedger(copy, localTransport(host));
    // 30 receipts and their numbers. None of the 130 shared events is sent twice.
    expect(report).toMatchObject({ complete: true, moved: [{ events: 60 }] });
    expect(await titles(host)).toHaveLength(30);
  });

  it("are told apart while another computer keeps writing", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger();
    const other = await openTestLedger();
    for (let index = 0; index < 90; index += 1) await original.append([{ activity: edit([`src/${index}.ts`]) }]);
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original, { upTo: 40 });
    for (const name of ["x", "y"]) await copy.append([{ activity: edit([`src/copy-${name}.ts`]) }]);
    const direct = localTransport(host);
    const report = await syncLedger(copy, {
      ...direct,
      async links(request) {
        await other.append([{ activity: edit(["src/busy.ts"]) }]);
        await syncLedger(other, localTransport(host));
        return direct.links(request);
      },
    });
    expect(report).toMatchObject({ complete: true, moved: [{ events: 2 }] });
    expect((await paths(host)).filter((file) => file.startsWith("src/copy"))).toEqual(["src/copy-x.ts", "src/copy-y.ts"]);
  });

  it("keep the order of their judgments when moved", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const original = await openTestLedger({ now: time.now });
    const rule = await original.addKnowledge({ type: "decision", title: "Rule", body: [], origin: human });
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original, { now: time.now });
    time.advance(1_000);
    await copy.assess(rule.id, { status: "confirmed", reason: "Early", origin: human });
    time.advance(1_000);
    await original.assess(rule.id, { status: "invalidated", reason: "Later", origin: human });
    await syncLedger(original, localTransport(host));
    time.advance(1_000);
    await syncLedger(copy, localTransport(host));
    for (const ledger of [host, copy]) expect((await ledger.record(rule.id))?.truth.reason).toBe("Later");
  });

  it("give a host restored from a backup its lost history back", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    const other = await openTestLedger({ numbering: false });
    await client.addReceipt(receipt("Before the backup"));
    await syncLedger(client, localTransport(host));
    const backup = await copyOf(host);
    await host.addReceipt(receipt("Host work after the backup"));
    await other.addReceipt(receipt("Another computer after the backup"));
    await syncLedger(other, localTransport(host));
    await syncLedger(client, localTransport(host));
    // The host dies. Its backup takes over and writes before any client returns.
    await backup.addReceipt(receipt("Restored host work"));
    await backup.erase({ sessions: ["none"], reason: "Nothing matches" });
    expect(await syncLedger(client, localTransport(backup))).toMatchObject({ complete: true });
    await syncLedger(other, localTransport(backup));
    await syncLedger(client, localTransport(backup));
    const everything = ["Another computer after the backup", "Before the backup", "Host work after the backup", "Restored host work"];
    for (const ledger of [backup, client, other]) expect(await titles(ledger)).toEqual(everything);
    expect(await visible(client)).toEqual(await visible(backup));
  });
});

describe("copies that parted ways", () => {
  const by = (thread: string) => ({ ...agent, thread, session: `session-${thread}` });

  it("settle, however many of them return to a restored host", async () => {
    const time = new TestTime();
    const now = (): number => (time.value += 1_000);
    const host = await openTestLedger({ now });
    const one = await openTestLedger({ now, numbering: false });
    const two = await openTestLedger({ now, numbering: false });
    await host.append([{ activity: edit(["base"]) }]);
    for (const client of [one, two]) await syncLedger(client, localTransport(host));
    const backup = await copyOf(host, { now });
    // Only one client saw what the old host wrote, and only the other saw what its backup did.
    for (let index = 0; index < 3; index += 1) await host.append([{ activity: edit([`old-${index}`]) }]);
    await syncLedger(one, localTransport(host));
    for (let index = 0; index < 3; index += 1) await backup.append([{ activity: edit([`new-${index}`]) }]);
    await syncLedger(two, localTransport(backup));
    for (let round = 0; round < 3; round += 1) for (const client of [one, two]) await syncLedger(client, localTransport(backup));
    expect(await paths(backup)).toEqual(["base", "new-0", "new-1", "new-2", "old-0", "old-1", "old-2"]);
    for (const client of [one, two]) {
      expect(await syncLedger(client, localTransport(backup))).toMatchObject({ pulled: 0, pushed: 0, moved: [] });
      expect(await visible(client)).toEqual(await visible(backup));
    }
  });

  it("send events they share only once", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger({ numbering: false });
    await original.append([{ activity: edit(["shared"]) }]);
    await syncLedger(original, localTransport(host));
    const early = await copyOf(original);
    await early.append([{ activity: edit(["early"]) }]);
    await original.append([{ activity: edit(["unsent-1"]) }, { activity: edit(["unsent-2"]) }]);
    const late = await copyOf(original);
    await late.append([{ activity: edit(["late"]) }]);
    for (let round = 0; round < 2; round += 1) for (const ledger of [early, original, late]) await syncLedger(ledger, localTransport(host));
    expect(await paths(host)).toEqual(["early", "late", "shared", "unsent-1", "unsent-2"]);
    for (const ledger of [early, original, late]) expect(await visible(ledger)).toEqual(await visible(host));
  });

  it("keep content that only the log they leave had", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger({ numbering: false });
    await original.append([{ activity: edit(["base"]) }]);
    await syncLedger(original, localTransport(host));
    const other = await copyOf(original);
    await original.append([{ activity: edit(["one"]), patches: { one: "+1\n" } }, { activity: edit(["two"]) }]);
    const late = await copyOf(original);
    await late.append([{ activity: edit(["three"]) }]);
    await other.append([{ activity: edit(["elsewhere"]) }]);
    for (const ledger of [other, original]) await syncLedger(ledger, localTransport(host));
    // The late copy learns of the moved log first, and notes that it has those events already.
    const page = await readPage(host, { since: {}, exclude: [other.replica] });
    expect(await applyPage(late, page)).toMatchObject({ applied: 0, withheld: 2 });
    for (let round = 0; round < 2; round += 1) for (const ledger of [late, original, other]) await syncLedger(ledger, localTransport(host));
    for (const ledger of [host, late, original, other]) {
      expect(await paths(ledger)).toEqual(["base", "elsewhere", "one", "three", "two"]);
      expect(await visible(ledger)).toEqual(await visible(host));
      expect(await ledger.store.blobs()).toHaveLength(1);
    }
  });

  it("keep the only copy of another computer's work", async () => {
    const host = await openTestLedger();
    const worker = await openTestLedger({ numbering: false });
    const reader = await openTestLedger({ numbering: false });
    await worker.append([{ activity: edit(["base"]) }]);
    for (const ledger of [worker, reader]) await syncLedger(ledger, localTransport(host));
    const [oldHost, oldWorker] = [await copyOf(host), await copyOf(worker)];
    await worker.addReceipt(receipt("Real work"));
    for (const ledger of [worker, reader]) await syncLedger(ledger, localTransport(host));
    // Both machines die. The worker's backup writes first, in the places its lost work had.
    await oldWorker.append([{ activity: edit(["after"]) }]);
    await syncLedger(oldWorker, localTransport(oldHost));
    expect(await syncLedger(reader, localTransport(oldHost))).toMatchObject({ complete: true });
    for (const ledger of [reader, oldHost]) {
      expect(await titles(ledger)).toEqual(["Real work"]);
      expect(await paths(ledger)).toEqual(["after", "base"]);
    }
  });

  it("never mix up what an event refers to", async () => {
    const time = new TestTime();
    const now = (): number => (time.value += 1_000);
    const host = await openTestLedger({ now });
    const one = await openTestLedger({ now, numbering: false });
    const two = await openTestLedger({ now, numbering: false });
    await host.append([{ activity: edit(["base"], by("base")) }]);
    for (const client of [one, two]) await syncLedger(client, localTransport(host));
    const backup = await copyOf(host, { now });
    // Two different records take the same places, and both get a revision from another computer.
    const old = await host.addReceipt(receipt("Private work", { origin: by("private") }));
    await syncLedger(one, localTransport(host));
    await one.revise(old.id, { title: "Private work, explained" }, { origin: by("private") });
    const good = await backup.addReceipt(receipt("Good work", { origin: by("good") }));
    await syncLedger(two, localTransport(backup));
    await two.revise(good.id, { title: "Good work, explained" }, { origin: by("good") });
    for (let round = 0; round < 2; round += 1) for (const client of [two, one]) await syncLedger(client, localTransport(backup));
    expect(await titles(backup)).toEqual(["Good work, explained", "Private work, explained"]);
    await one.erase({ threads: ["private"], reason: "Deleted" });
    for (const client of [one, two]) await syncLedger(client, localTransport(backup));
    for (const ledger of [backup, one, two]) {
      expect((await ledger.records()).items).toMatchObject([{ revisions: 2, conflicts: [], fields: { title: "Good work, explained" } }]);
    }
  });

  it("lose the patches of what is erased, wherever the events moved", async () => {
    const host = await openTestLedger();
    const writer = await openTestLedger({ numbering: false });
    const reader = await openTestLedger({ numbering: false });
    await writer.append([{ activity: edit(["base"], by("base")) }]);
    for (const ledger of [writer, reader]) await syncLedger(ledger, localTransport(host));
    const [oldHost, oldWriter] = [await copyOf(host), await copyOf(writer)];
    await writer.append([{ activity: edit(["secret.ts"], by("private")), patches: { "secret.ts": "+private words\n" } }]);
    for (const ledger of [writer, reader]) await syncLedger(ledger, localTransport(host));
    await oldWriter.append([{ activity: edit(["new"], by("base")) }]);
    await syncLedger(oldWriter, localTransport(oldHost));
    await syncLedger(reader, localTransport(oldHost));
    await writer.erase({ threads: ["private"], reason: "Deleted" });
    for (let round = 0; round < 2; round += 1) for (const ledger of [writer, reader]) await syncLedger(ledger, localTransport(oldHost));
    for (const ledger of [writer, reader, oldHost]) {
      expect(await ledger.store.blobs()).toEqual([]);
      expect(await paths(ledger)).toEqual(["base", "new"]);
    }
  });

  it("are repaired once by two syncs that overlap", async () => {
    const next = random(7);
    for (let run = 0; run < 15; run += 1) {
      const host = await openTestLedger();
      const original = await openTestLedger({ numbering: false });
      await original.append([{ activity: edit(["base"]) }]);
      await syncLedger(original, localTransport(host));
      const copy = await copyOf(original);
      for (let index = 0; index < 6; index += 1) {
        await original.append([{ activity: edit([`a${index}`]) }]);
        await copy.append([{ activity: edit([`b${index}`]) }]);
      }
      await syncLedger(original, localTransport(host));
      const direct = localTransport(host);
      const slowly = <Q, R>(call: (request: Q) => Promise<R>) => async (request: Q): Promise<R> => {
        for (let turns = next() * 30; turns > 0; turns -= 1) await null;
        return call(request);
      };
      const slow = { pull: slowly(direct.pull), push: slowly(direct.push), links: slowly(direct.links) };
      const reports = await Promise.all([1, 2].map(() => syncLedger(copy, slow, { maxEvents: 2 })));
      expect(reports.every((report) => report.complete)).toBe(true);
      await syncLedger(original, direct);
      expect(await paths(host)).toHaveLength(13);
      for (const ledger of [original, copy]) expect(await visible(ledger)).toEqual(await visible(host));
    }
  });
});

describe("reading while something else writes", () => {
  it("sends a page from one state when an erasure lands in between", async () => {
    const source = await openTestLedger();
    for (let index = 0; index < 30; index += 1) await source.append([{ activity: edit([`f${index}`], { ...agent, thread: `thread-${index % 3}` }) }]);
    for (let turns = 0; turns < 20; turns += 1) {
      const ledger = await copyOf(source);
      const reading = readPage(ledger, { since: {} });
      for (let turn = 0; turn < turns; turn += 1) await null;
      await ledger.erase({ threads: ["thread-1"], reason: "Deleted" });
      const { events, withheld } = await reading;
      expect(events.length + withheld.reduce((sum, range) => sum + range.last - range.first + 1, 0)).toBe(30);
    }
  });

  it("shows records at every moment of a rebuild", async () => {
    const ledger = await openTestLedger();
    for (let index = 0; index < 40; index += 1) {
      await ledger.append(Array.from({ length: 50 }, (_, item) => ({ activity: edit([`bulk/${index}-${item}`]) })));
    }
    await ledger.addReceipt(receipt("Always here"));
    let done = false;
    const rebuild = ledger.rebuildIndex().then(() => (done = true));
    let looks = 0;
    for (; !done; looks += 1) {
      expect(await titles(ledger)).toEqual(["Always here"]);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await rebuild;
    expect(looks).toBeGreaterThan(2);
  });
});

describe("sync with trouble on one replica", () => {
  it("still brings the others level, and says what is missing", async () => {
    const host = await openTestLedger();
    const broken = await openTestLedger();
    const fine = await openTestLedger();
    for (let index = 0; index < 6; index += 1) {
      await broken.append([{ activity: edit([`src/broken${index}.ts`]) }]);
      await fine.append([{ activity: edit([`src/fine${index}.ts`]) }]);
    }
    await syncLedger(broken, localTransport(host));
    await syncLedger(fine, localTransport(host));
    const reader = await openTestLedger();
    const direct = localTransport(host);
    const report = await syncLedger(
      reader,
      {
        ...direct,
        async pull(request) {
          const page = await direct.pull(request);
          return { ...page, events: page.events.map((event) => (event.replica === broken.replica && event.seq === 2 ? { ...event, at: "2020-01-01T00:00:00.000Z" } : event)) };
        },
      },
      { maxEvents: 4 },
    );
    expect(report).toMatchObject({ complete: false, rejected: [{ replica: broken.replica, seq: 2 }] });
    expect((await paths(reader)).filter((file) => file.startsWith("src/fine"))).toHaveLength(6);
  });

  it("sends history restored from a computer that is gone", async () => {
    const host = await openTestLedger();
    const lost = await openTestLedger();
    await lost.addReceipt(receipt("Never sent"));
    const bundle = await exportBundle(lost);
    const replacement = await openTestLedger();
    await importBundle(replacement, bundle);
    const server = createSyncHost(host);
    const limited = await syncLedger(replacement, {
      pull: (request) => server.pull(request),
      push: (page) => server.push(page, { replicas: [replacement.replica] }),
      links: (request) => server.links(request),
    });
    expect(limited).toMatchObject({ complete: false, rejected: [{ replica: lost.replica }] });
    expect(await syncLedger(replacement, localTransport(host))).toMatchObject({ complete: true });
    expect(await titles(host)).toEqual(["Never sent"]);
  });
});

describe.each(storeKinds.filter((kind) => kind !== "memory"))("two processes on one %s store", (kind) => {
  const pair = async (): Promise<readonly [Ledger, Ledger, string]> => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    return [await openTestLedger({ store: await openStore(kind, file) }), await openTestLedger({ store: await openStore(kind, file) }), file];
  };

  it("notice a new replica id, an erasure, and new records", async () => {
    const [one, two] = await pair();
    const host = await openTestLedger();
    await one.append([{ activity: edit(["src/a.ts"]) }]);
    await syncLedger(one, localTransport(host));
    const copy = await copyOf(one);
    await copy.append([{ activity: edit(["src/copy.ts"]) }]);
    await syncLedger(copy, localTransport(host));
    await one.append([{ activity: edit(["src/b.ts"]) }]);
    await syncLedger(one, localTransport(host));
    // Process one now writes under a new id. Process two has to follow.
    const other = { ...agent, thread: "thread-2", session: "session-2" };
    await two.addReceipt(receipt("From the other process", { origin: other }));
    expect(two.replica).toBe(one.replica);
    await syncLedger(two, localTransport(host));
    expect(await titles(host)).toEqual(["From the other process"]);

    await one.erase({ threads: ["thread-1"], reason: "Deleted" });
    expect(await two.append([{ activity: edit(["src/secret.ts"]) }])).toEqual([undefined]);
    expect(await titles(two)).toEqual(["From the other process"]);
    expect(await paths(two)).toEqual([]);
  });

  it("open an empty store as one Ledger", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const [first, second] = [await openStore(kind, file), await openStore(kind, file)];
    const [one, two] = await Promise.all([openTestLedger({ store: first, ledger: undefined }), openTestLedger({ store: second, ledger: undefined })]);
    expect([two.id, two.replica]).toEqual([one.id, one.replica]);
  });

  it("keep the index right when a change arrives between reading and writing", async () => {
    const [one, two] = await pair();
    const { id } = await one.addReceipt(receipt("Shared"));
    const remote = await openTestLedger();
    await syncLedger(remote, localTransport(one));
    await remote.revise(id, { title: "Remote" }, { origin: human });
    const page = await readPage(remote, { since: await one.store.heads() });
    // The other process revises the record just before this one stores the page.
    const commit = one.store.commit.bind(one.store);
    let first = true;
    one.store.commit = async (batch) => {
      if (first) {
        first = false;
        await two.revise(id, { title: "Local" }, { origin: human });
      }
      return commit(batch);
    };
    await applyPage(one, page);
    const shown = await one.record(id);
    expect(shown?.conflicts[0]?.values.map((item) => item.value).sort()).toEqual(["Local", "Remote"]);
    await one.rebuildIndex();
    expect(await one.record(id)).toEqual(shown);
  });
});

describe("the file store under stress", () => {
  it("keeps the old file when a rewrite cannot finish", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.jsonl");
    const store = openFileStore({ path: file });
    const ledger = await openTestLedger({ store });
    await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    const before = await readFile(file, "utf8");
    // A directory where the temporary file goes stands in for a disk that refuses the write.
    const { mkdir } = await import("node:fs/promises");
    await mkdir(`${file}.${process.pid}.tmp`);
    await expect(store.compact({ generation: await store.generation() })).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("does not wait for a lock nobody holds", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.jsonl");
    const ledger = await openTestLedger({ store: openFileStore({ path: file }) });
    for (const content of ["999999999:0", `${process.pid}:0`]) {
      await writeFile(`${file}.lock`, content);
      await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    }
    await writeFile(`${file}.lock`, "");
    await utimes(`${file}.lock`, new Date(0), new Date(0));
    await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    await expect(stat(`${file}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("shows everything after another process rewrote the file", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.jsonl");
    const time = new TestTime();
    const one = await openTestLedger({ store: openFileStore({ path: file }), now: time.now });
    const two = await openTestLedger({ store: openFileStore({ path: file }), now: time.now });
    await one.append([{ activity: edit(["old"]) }]);
    await one.addReceipt(receipt("Kept"));
    expect(await two.append([])).toEqual([]);
    time.advance(10 * 86_400_000);
    await maintainLedger(one, { activityDays: 1 });
    await two.append([]);
    expect(await titles(two)).toEqual(["Kept"]);
    await two.append([{ activity: edit(["new"]) }]);
    for (const ledger of [one, two]) {
      await ledger.append([]);
      expect([await titles(ledger), await paths(ledger)]).toEqual([["Kept"], ["new"]]);
    }
  });

  it("shows another process's work without losing its own index", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.jsonl");
    const app = await openTestLedger({ store: openFileStore({ path: file }) });
    await app.addReceipt(receipt("App"));
    const command = await openTestLedger({ store: openFileStore({ path: file }) });
    await command.addReceipt(receipt("Command"));
    await command.close();
    const remote = await openTestLedger();
    await remote.addReceipt(receipt("Remote"));
    await syncLedger(app, localTransport(remote));
    expect(await titles(app)).toEqual(["App", "Command", "Remote"]);
    await app.erase({ sessions: ["none"], reason: "Rewrites the file" });
    await appendFile(file, "");
    const again = await openTestLedger({ store: openFileStore({ path: file }) });
    expect(await titles(again)).toEqual(["App", "Command", "Remote"]);
  });
});

describe("a host with a broken or hostile client", () => {
  const client = { replicas: "any" as const };

  it("refuses an erasure unless it trusts the client with it", async () => {
    const host = await openTestLedger();
    await host.addReceipt(receipt("Someone else's work"));
    const { page, replica } = forge([{ kind: "erasure", erasure: { activityPaths: ["**"], reason: "Everything" } }]);
    expect(await createSyncHost(host).push(page, client)).toMatchObject({ applied: 0, rejected: [{ replica, reason: "This client may not erase history" }] });
    expect(await titles(host)).toHaveLength(1);
    expect(await createSyncHost(host).push(page, { ...client, erasures: true })).toMatchObject({ applied: 1 });
  });

  it("refuses an erasure that is dressed up as history already gone", async () => {
    const host = await openTestLedger();
    const victim = await openTestLedger({ numbering: false });
    for (let index = 0; index < 5; index += 1) await victim.addReceipt(receipt(`Work ${index}`));
    await syncLedger(victim, localTransport(host));
    const events = await victim.store.events(victim.replica, 0, 100);
    const { page } = forge([]);
    const push = (range: LedgerWithheldRange) => createSyncHost(host).push({ ...page, withheld: [range] }, { ...client, erasures: false });
    const [honest] = withholdEvents(events, "erased");
    expect(await push(honest!)).toMatchObject({ withheld: 0, divergences: [] });
    // Only the last hash is right, so the range claims to be another history.
    const forged = { ...honest!, hashes: "0".repeat(shortHashLength * (events.length - 1)) + honest!.hashes.slice(-shortHashLength) };
    expect(await push(forged)).toMatchObject({ withheld: 0, divergences: [{ replica: victim.replica }] });
    expect(await titles(host)).toHaveLength(5);
    expect((await host.status()).withheld).toEqual({ erased: 0, expired: 0 });
  });

  it("keeps numbering after a client claims an enormous number", async () => {
    const host = await openTestLedger();
    const record = `rcp_${"0".repeat(26)}`;
    const { page } = forge([{ kind: "receipt", record, parents: [], fields: receipt("Big") }, { kind: "number", record, number: 999_999_999 }]);
    await createSyncHost(host).push(page, client);
    expect((await host.addReceipt(receipt("Next"))).label).toBe("R1");
  });

  it("resolves records that all judge each other in reasonable time", { timeout: 60_000 }, async () => {
    const host = await openTestLedger();
    const ids = Array.from({ length: 60 }, (_, index) => `rcp_${String(index).padStart(26, "0")}`);
    const { page } = forge(
      ids.map((record) => ({
        kind: "receipt", record, parents: [], fields: receipt(record, { relations: ids.filter((id) => id !== record).map((target) => ({ type: "supersedes" as const, target })) }),
      })),
    );
    const started = performance.now();
    await createSyncHost(host).push(page, client);
    expect(performance.now() - started).toBeLessThan(20_000);
    expect((await host.records({ status: ["superseded"], limit: 100 })).items).toHaveLength(60);
  });

  it("matches a hostile pattern and redacts long text in linear time", { timeout: 60_000 }, () => {
    const started = performance.now();
    expect(coveragePatternMatches(`${"a/".repeat(2_000)}b`, `${"**a".repeat(150)}**z`)).toBe(false);
    redactSecrets("a-b.".repeat(50_000));
    redactSecrets(`${"token-".repeat(30_000)}=`);
    redactSecrets("-----BEGIN PRIVATE KEY-----".repeat(5_000));
    redactSecrets(`${"QUJD".repeat(20)}\n`.repeat(5_000) + "-----END PRIVATE KEY-----");
    // The first version needed minutes. The bound is loose because runners vary.
    expect(performance.now() - started).toBeLessThan(15_000);
  });

  it("merges more concurrent revisions than one event can name", { timeout: 30_000 }, async () => {
    const host = await openTestLedger();
    const record = `rcp_${"1".repeat(26)}`;
    const { page } = forge(Array.from({ length: 150 }, (_, index) => ({ kind: "receipt", record, parents: [], fields: receipt("Same", { areas: [`area${index}`] }) })));
    await createSyncHost(host).push(page, client);
    const settled = await host.revise(record, { title: "Settled" }, { origin: human });
    expect(settled).toMatchObject({ heads: [expect.any(String)], conflicts: [] });
    expect(settled.fields.areas).toHaveLength(150);
  });

  it("keeps every page small enough to send", async () => {
    const ledger = await openTestLedger();
    const files = Array.from({ length: 60 }, (_, index) => `src/${index}.ts`);
    await ledger.append([{ activity: edit(files), patches: Object.fromEntries(files.map((file, index) => [file, `${index}${"x".repeat(200_000)}`])) }]);
    const page = await readPage(ledger, { since: {} });
    expect(JSON.stringify(page).length).toBeLessThan(1024 * 1024);
    expect(page.events[0]?.body).toMatchObject({ activity: { files: expect.arrayContaining([expect.objectContaining({ omitted: "too-large" })]) } });
    await expect(applyPage(ledger, { ...page, events: Array.from({ length: maxPageEvents + 1 }, () => page.events[0]!) })).rejects.toMatchObject({ code: "resource-limit-exceeded" });
  });
});

describe("a judgment dated far in the future", () => {
  it("can still be overruled by someone who has seen it", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const rule = await host.addKnowledge({ type: "decision", title: "Rule", body: [], origin: human });
    let wrong = Date.parse("2099-01-01T00:00:00Z");
    const broken = await openTestLedger({ now: () => wrong });
    await syncLedger(broken, localTransport(host));
    await broken.assess(rule.id, { status: "invalidated", reason: "From 2099", origin: human });
    await syncLedger(broken, localTransport(host));
    expect((await host.record(rule.id))?.truth.status).toBe("invalidated");
    expect((await host.assess(rule.id, { status: "confirmed", reason: "Checked today", origin: human })).truth).toMatchObject({ status: "confirmed" });
    // A replacement written today counts as well.
    await host.addKnowledge({ type: "decision", title: "New rule", body: [], origin: human, relations: [{ type: "supersedes", target: rule.id }] });
    expect((await host.record(rule.id))?.truth.status).toBe("superseded");

    // Once its clock is right, the computer's new events carry the right time.
    const store = broken.store;
    wrong = time.value;
    store.close = async () => undefined;
    await broken.close();
    const fixed = await openTestLedger({ store, now: time.now });
    await fixed.append([{ activity: edit(["src/now.ts"]) }]);
    expect((await fixed.activity({ path: "src/now.ts" })).items[0]?.clock.startsWith(String(time.value).padStart(15, "0"))).toBe(true);
    expect(await syncLedger(fixed, localTransport(host))).toMatchObject({ complete: true });
  });
});

describe("erased content", () => {
  it("cannot be guessed from the hashes that stay", async () => {
    const ledger = await openTestLedger();
    await ledger.append([{ activity: { type: "note", summary: "The code is 4821", origin: agent, basis: "authored" } }]);
    const [event] = await ledger.store.events(ledger.replica, 0, 1);
    const { salt: _salt, hash: _hash, ...known } = event!;
    await ledger.erase({ sessions: ["session-1"], reason: "Requested" });
    const [kept] = await ledger.store.withheld();
    const unsalted = Array.from({ length: 10_000 }, (_, code) => {
      const body = JSON.parse(JSON.stringify(known.body).replace("4821", String(code).padStart(4, "0"))) as LedgerEventBody;
      return shortHash(hashEvent({ ...known, body } as LedgerEvent));
    });
    expect(kept?.hashes).toHaveLength(shortHashLength);
    expect(unsalted).not.toContain(kept?.hashes);
  });

  it.each(storeKinds.filter((kind) => kind !== "memory"))("is cleared from the %s store even when the first attempt was cut off", { timeout: 30_000 }, async (kind) => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const store = await openStore(kind, file);
    const ledger = await openTestLedger({ store });
    const words = Array.from({ length: 400 }, (_, index) => `zebra${index}word`);
    // Several commits, so the search index has several segments to clear.
    for (let index = 0; index < words.length; index += 20) {
      await ledger.append(words.slice(index, index + 20).map((word) => ({ activity: edit([`src/${word}.ts`]), patches: { [`src/${word}.ts`]: `+${word}\n` } })));
    }
    const compact = store.compact.bind(store);
    store.compact = async () => {
      throw new Error("killed");
    };
    await expect(ledger.erase({ sessions: ["session-1"], reason: "Requested" })).rejects.toThrow("killed");
    store.compact = compact;
    await ledger.close();
    const reopened = await openTestLedger({ store: await openStore(kind, file) });
    await reopened.close();
    expect((await readFile(file)).toString("latin1")).not.toMatch(/zebra\d+word/);
  });

  it("leaves nothing in a judgment that rested on it", async () => {
    const ledger = await openTestLedger();
    const [passed] = await ledger.append([{ activity: check("npm test -- quokka", "passed") }]);
    const other = { ...agent, thread: "thread-2", session: "session-2" };
    const rule = await ledger.addKnowledge({ type: "fact", title: "It works", body: [], origin: other });
    await ledger.assess(rule.id, { status: "confirmed", reason: "The check passed", origin: other, evidence: [passed!] });
    await ledger.erase({ threads: ["thread-1"], reason: "Requested" });
    expect((await ledger.record(rule.id))?.truth.status).toBe("confirmed");
    expect(JSON.stringify(await ledger.store.events(ledger.replica, 0, 100))).not.toContain("quokka");
  });

  it("takes the revisions written from it, and leaves the ones before it", async () => {
    const host = await openTestLedger();
    const shared = { ...agent, thread: "thread-2", session: "session-2" };
    const record = await host.addReceipt(receipt("Shared work", { origin: shared }));
    const laptop = await openTestLedger({ numbering: false });
    const desktop = await openTestLedger({ numbering: false });
    await syncLedger(laptop, localTransport(host));
    await syncLedger(desktop, localTransport(host));
    // Offline, the laptop revises it from a conversation that is then erased on the desktop.
    await laptop.revise(record.id, { title: "Private words" }, { origin: agent });
    await laptop.revise(record.id, { areas: ["ui"] }, { origin: shared });
    await desktop.erase({ threads: ["thread-1"], reason: "Deleted" });
    for (let round = 0; round < 2; round += 1) for (const ledger of [desktop, laptop]) await syncLedger(ledger, localTransport(host));
    for (const ledger of [host, laptop, desktop]) {
      expect(await ledger.record(record.id)).toMatchObject({ revisions: 1, fields: { title: "Shared work" } });
      expect(await visible(ledger)).toEqual(await visible(host));
    }
  });

  it("gives its number back to the record that also had it", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const one = await openTestLedger({ now: time.now });
    const two = await openTestLedger({ now: time.now });
    const first = await one.addReceipt(receipt("First"));
    time.advance(5);
    const second = await two.addReceipt(receipt("Second", { origin: human }));
    await syncLedger(one, localTransport(host));
    await syncLedger(two, localTransport(host));
    await host.erase({ records: [first.id], reason: "Requested" });
    const label = (await host.record(second.id))?.label;
    await host.rebuildIndex();
    expect((await host.record(second.id))?.label).toBe(label);
    expect(label).toBe("R1");
  });
});

describe("events from a newer version", () => {
  const future = { kind: "forecast", forecast: { text: "Unknown to this version", origin: { ...agent, thread: "thread-7" } } } as unknown as LedgerEventBody;
  const newActivity = { kind: "activity", activity: { ...edit(["src/a.ts"]), type: "teleport" } } as unknown as LedgerEventBody;

  it.each(storeKinds)("are kept and passed on without being read (%s)", async (kind) => {
    const host = await openTestLedger({ store: await openStore(kind) });
    const { page } = forge([future, newActivity, { kind: "activity", activity: edit(["src/b.ts"]) }]);
    expect(await applyPage(host, page)).toMatchObject({ applied: 3, rejected: [] });
    expect(await paths(host)).toEqual(["src/b.ts"]);
    const reader = await openTestLedger();
    await syncLedger(reader, localTransport(host));
    expect((await reader.store.event(page.events[0]!.id))?.body).toEqual(future);
    await host.rebuildIndex();
    expect(await visible(host)).toEqual(await visible(reader));
    expect(await host.erase({ threads: ["thread-7"], reason: "Deleted" })).toMatchObject({ events: 1 });
  });

  it("are erased with what they were built on, name, or belong to", async () => {
    const host = await openTestLedger();
    const [record, fact] = [`rcp_${"1".repeat(26)}`, `knw_${"2".repeat(26)}`];
    const kept = { ...agent, thread: "thread-2", session: "session-2" };
    const first = forge([
      { kind: "receipt", record, parents: [], fields: receipt("Base", { origin: kept }) },
      { kind: "receipt", record, parents: [], by: agent, fields: receipt("Private words", { origin: kept }) },
    ]);
    const later = forge([
      { kind: "receipt", record, parents: [first.page.events[1]!.id], by: kept, fields: { ...receipt("Private words, extended", { origin: kept }), outcome: "paused" } },
      { kind: "assessment", assessment: { target: fact, status: "archived", reason: "About the erased record", origin: kept } },
      { kind: "activity", activity: { ...edit(["secret/plan.md"], kept), type: "teleport" } },
    ] as unknown as LedgerEventBody[]);
    for (const { page } of [first, later]) expect(await applyPage(host, page)).toMatchObject({ rejected: [] });
    await host.erase({ threads: ["thread-1"], records: [fact], activityPaths: ["secret/**"], reason: "Deleted" });
    expect(await host.store.events(later.replica, 0, 10)).toEqual([]);
    expect((await host.store.events(first.replica, 0, 10)).map((event) => event.seq)).toEqual([1]);
  });
});

describe("recording at the edges", () => {
  it("redacts before it cuts, and in every field that can hold a URL", async () => {
    const ledger = await openTestLedger();
    const recorder = new LedgerRecorder(ledger, { origin: agent });
    const body = Array.from({ length: 300 }, (_, index) => sha256(String(index))).join("\n");
    const key = `-----BEGIN ${"PRIVATE"} KEY-----\n${body}\n-----END ${"PRIVATE"} KEY-----\n`;
    await recorder.command({ text: "./deploy", exitCode: 1, output: `${"noise ".repeat(100_000)}\n${key}failed` });
    await recorder.pullRequest({ url: "https://sam:hunter2222@example.com/pull/1", state: "open" });
    await ledger.addReceipt(receipt("Linked", { evidence: [{ kind: "url", ref: "https://sam:hunter2222@example.com/log" }] }));
    expect(JSON.stringify(await ledger.store.events(ledger.replica, 0, 10))).not.toContain("hunter2222");
    const [blob] = await ledger.store.blobs();
    const output = await ledger.blobText(blob!.hash);
    expect(output).toContain("failed");
    expect(output).not.toContain(sha256("299"));
    // The same request again is still recognized by its redacted key.
    await recorder.pullRequest({ url: "https://sam:hunter2222@example.com/pull/1", state: "open" });
    expect((await ledger.activity({ types: ["pull-request"] })).items).toHaveLength(1);
  });

  it("never cuts a secret in half, and hides what a renamed file was", async () => {
    const ledger = await openTestLedger();
    const secret = "hunter2-Zx81kd-correcthorse";
    const recorder = new LedgerRecorder(ledger, { origin: agent, policy: { exclude: ["private/**"] } });
    // Every cut position from before the secret to after it.
    for (let pad = 120; pad < 200; pad += 3) {
      await recorder.command({ text: `./login -d '{"user":"${"u".repeat(pad)}","password":"${secret}","remember":true}'`, exitCode: 1 });
      await recorder.request(`Use {"filler":"${"f".repeat(800 + pad)}","password":"${secret}","x":1}`);
      await recorder.command({ text: `deploy --target ${"x".repeat(pad)} --password "correct horse battery staple and more"`, exitCode: 0 });
    }
    const events = JSON.stringify(await ledger.store.events(ledger.replica, 0, 500));
    expect(events).not.toContain("hunter2");
    expect(events).not.toContain("correct horse");

    await recorder.edit({
      files: [
        { path: "config.txt", previousPath: ".env", kind: "renamed" },
        { path: "public/x.ts", previousPath: "private/client.ts", kind: "renamed" },
        { path: "public/y.ts", previousPath: "public/z.ts", kind: "renamed" },
      ],
      patches: { "config.txt": "+swordfish\n", "public/x.ts": "+acme\n", "public/y.ts": "+fine\n" },
    });
    expect((await ledger.activity({ types: ["edit"] })).items[0]?.activity.files).toEqual([
      { path: "config.txt", previousPath: ".env", kind: "renamed", omitted: "secret" },
      { path: "public/x.ts", kind: "added", omitted: "excluded" },
      { path: "public/y.ts", previousPath: "public/z.ts", kind: "renamed", patch: expect.any(String) },
    ]);
  });

  it("asks nothing when two computers recorded the same commit", async () => {
    const time = new TestTime();
    const now = (): number => (time.value += 1_000);
    const host = await openTestLedger({ now });
    const commit = { sha: "a".repeat(40), subject: "Fix uploads", files: [{ path: "src/upload.ts", kind: "modified" as const }], at: "2026-12-01T10:00:09Z" };
    const computers = await Promise.all(
      ["laptop", "desktop"].map(async (computer) => {
        const ledger = await openTestLedger({ now, numbering: false });
        const recorder = new LedgerRecorder(ledger, { origin: { ...agent, computer, thread: computer, session: computer } });
        if (computer === "laptop") {
          await recorder.request("Retry uploads");
          await recorder.edit({ files: commit.files });
          await recorder.command({ text: "npm test", exitCode: 0 });
        }
        await recorder.commits([commit]);
        await consolidateSession(ledger, { session: computer });
        return ledger;
      }),
    );
    for (let round = 0; round < 2; round += 1) for (const ledger of computers) await syncLedger(ledger, localTransport(host));
    for (const ledger of [host, ...computers]) {
      const { items } = await ledger.records();
      expect(items).toMatchObject([{ conflicts: [], fields: { commits: [commit.sha] } }]);
    }
  });

  it("records a change of any size, and says how much it left out", async () => {
    const ledger = await openTestLedger();
    const recorder = new LedgerRecorder(ledger, { origin: agent });
    const files = Array.from({ length: 4_000 }, (_, index) => ({ path: `packages/generated-module-${index}/source/deeply/nested/file-${index}.ts`, kind: "added" as const }));
    await recorder.commits([{ sha: "a".repeat(40), subject: "Import everything", files }]);
    const [commit] = (await ledger.activity({ types: ["commit"] })).items;
    expect((commit?.activity.files?.length ?? 0) + (commit?.activity.moreFiles ?? 0)).toBe(4_000);
  });

  it("does not shrink a receipt after the activity behind it expired", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ now: time.now });
    const step = async (activity: Parameters<typeof ledger.append>[0][number]["activity"]): Promise<void> => {
      time.advance(60_000);
      await ledger.append([{ activity }]);
    };
    await step(edit(["src/a/one.ts"]));
    await step(edit(["src/a/two.ts"]));
    await step(check("npm test", "passed"));
    const [receiptBefore] = await consolidateSession(ledger, { session: "session-1" });
    await maintainLedger(ledger, { activityDays: 1.5 / 1_440 });
    expect((await ledger.activity()).items.length).toBeLessThan(3);
    expect((await consolidateSession(ledger, { session: "session-1" }))[0]?.fields ?? receiptBefore?.fields).toEqual(receiptBefore?.fields);
    await step(edit(["src/a/two.ts"]));
    const [after] = await consolidateSession(ledger, { session: "session-1" });
    expect(after?.id).toBe(receiptBefore?.id);
    expect(after?.fields.files).toEqual(["src/a/one.ts", "src/a/two.ts"]);
  });
});
