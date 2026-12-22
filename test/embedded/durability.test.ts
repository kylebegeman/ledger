import { appendFile, copyFile, readdir, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { consolidateSession } from "../../src/embedded/consolidate.js";
import { applyPage, maxPageEvents, readPage } from "../../src/embedded/exchange.js";
import { openFileStore } from "../../src/embedded/fileStore.js";
import { createId, eventId, sha256 } from "../../src/embedded/identity.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import type { LedgerEvent, LedgerEventBody } from "../../src/embedded/model.js";
import { LedgerRecorder } from "../../src/embedded/recorder.js";
import { redactSecrets } from "../../src/embedded/redact.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { createSyncHost, exportBundle, importBundle, localTransport, syncLedger, type LedgerPushRequest, type LedgerSyncTransport } from "../../src/embedded/synchronize.js";
import { coveragePatternMatches } from "../../src/pathPatterns.js";
import { agent, check, copyOf, digest, edit, entriesOf, eventsOf, hasSqlite, human, openStore, openTestLedger, random, receipt, sharedLedger, storeKinds, temporaryDirectory, TestTime, visible } from "./support.js";

const titles = async (ledger: Ledger): Promise<readonly string[]> => (await ledger.records({ limit: 500 })).items.map((record) => record.fields.title).sort();
const paths = async (ledger: Ledger): Promise<readonly string[]> =>
  (await ledger.activity({ types: ["edit"], limit: 500 })).items.map((item) => item.activity.files?.[0]?.path ?? "").sort();

/** Events written by hand, as a broken or hostile client could send them. */
function forge(bodies: readonly LedgerEventBody[], options: { readonly wall?: number } = {}): LedgerPushRequest {
  const events = bodies.map((body, index): LedgerEvent => {
    const clock = `${String((options.wall ?? Date.parse("2026-12-01")) + index).padStart(15, "0")}-0000-${createId("rep").slice(4)}`;
    const content = { v: 1 as const, clock, at: "2026-12-01T00:00:00.000Z", body };
    return { ...content, id: eventId(content) };
  });
  return { protocol: 1, ledger: sharedLedger, events, erased: [], blobs: [], horizon: "" };
}

describe("copies of one computer", () => {
  it("both keep what they wrote", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger();
    await original.append([{ activity: edit(["src/shared.ts"]) }]);
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original);
    await original.append([{ activity: edit(["src/original.ts"]) }]);
    await copy.append([{ activity: edit(["src/copy.ts"]) }]);
    await syncLedger(original, localTransport(host));
    expect(await syncLedger(copy, localTransport(host))).toMatchObject({ complete: true, pushed: 1 });
    expect(await paths(host)).toEqual(["src/copy.ts", "src/original.ts", "src/shared.ts"]);
  });

  it("send only what the host lacks, after its events expired", { timeout: 30_000 }, async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const original = await openTestLedger({ now: time.now });
    for (let index = 0; index < 150; index += 1) await original.append([{ activity: edit([`src/${index}.ts`]) }]);
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original, { upTo: 130, now: time.now });
    for (let index = 0; index < 30; index += 1) await copy.addReceipt(receipt(`Copy ${index}`));
    time.advance(90 * 86_400_000);
    await maintainLedger(host, { activityDays: 1 });
    // 30 receipts and their numbers. None of the shared events is sent twice, and none comes back.
    expect(await syncLedger(copy, localTransport(host))).toMatchObject({ complete: true, pushed: 60, pulled: 0 });
    expect(await titles(host)).toHaveLength(30);
    expect(await paths(host)).toEqual([]);
  });

  it("settle while another computer keeps writing", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger();
    const other = await openTestLedger();
    for (let index = 0; index < 90; index += 1) await original.append([{ activity: edit([`src/${index}.ts`]) }]);
    await syncLedger(original, localTransport(host));
    const copy = await copyOf(original, { upTo: 40 });
    for (const name of ["x", "y"]) await copy.append([{ activity: edit([`src/copy-${name}.ts`]) }]);
    const direct = localTransport(host);
    const busy = async <T>(answer: Promise<T>): Promise<T> => {
      await other.append([{ activity: edit(["src/busy.ts"]) }]);
      await syncLedger(other, direct);
      return answer;
    };
    const report = await syncLedger(copy, { pull: (request) => busy(direct.pull(request)), push: (request) => busy(direct.push(request)), compare: (request) => busy(direct.compare(request)) });
    expect(report).toMatchObject({ complete: true, pushed: 2 });
    expect((await paths(host)).filter((file) => file.startsWith("src/copy"))).toEqual(["src/copy-x.ts", "src/copy-y.ts"]);
    expect((await paths(copy)).filter((file) => /^src\/\d/.test(file))).toHaveLength(90);
  });

  it("keep the order of their judgments", async () => {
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

  it("compare with a restored host even while it keeps changing", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    for (let index = 0; index < 5; index += 1) await host.append([{ activity: edit([`old-${index}`]) }]);
    await syncLedger(client, localTransport(host));
    for (let index = 0; index < 5; index += 1) await client.append([{ activity: edit([`mine-${index}`]) }]);
    await syncLedger(client, localTransport(host));
    // The backup it was restored from lacks what the client sent, and is past the client's position by now.
    const lost = (await eventsOf(client)).slice(5).map((event) => event.id);
    await host.transact(() => host.commit({ drop: lost }));
    for (let index = 0; index < 12; index += 1) await host.append([{ activity: edit([`after-${index}`]) }]);
    const direct = localTransport(host);
    const busy: LedgerSyncTransport = {
      ...direct,
      async pull(request) {
        await host.append([{ activity: edit(["busy"]) }]);
        return direct.pull(request);
      },
    };
    expect(await syncLedger(client, busy)).toMatchObject({ complete: true, pushed: 5 });
    expect(await digest(client)).toBe(await digest(host));
  });

  it("do not call an event refused when another process brought it at the same moment", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    await host.append([{ activity: edit(["theirs"]) }]);
    await syncLedger(client, localTransport(host));
    const missing = (await eventsOf(host)).map((event) => event.id);
    const page = await readPage(host);
    await client.transact(() => client.commit({ drop: missing }));
    await client.append([{ activity: edit(["mine"]) }]);
    const direct = localTransport(host);
    const report = await syncLedger(client, {
      ...direct,
      // Each answer about particular events arrives just after someone else stored them.
      async pull(request) {
        if (request.ids) await applyPage(client, page);
        return direct.pull(request);
      },
    });
    expect(report).toMatchObject({ complete: true, rejected: [] });
    expect(await digest(client)).toBe(await digest(host));
  });

  it("say so when the host changes faster than they can follow", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    const direct = localTransport(host);
    const add = () => host.append([{ activity: edit(["busy"]) }]);
    const report = await syncLedger(client, {
      pull: async (request) => direct.pull(request),
      push: async (request) => direct.push(request),
      async compare(request) {
        await add();
        return direct.compare(request);
      },
    });
    expect(report.complete).toBe(true);
    const racing = await syncLedger(client, {
      ...direct,
      async pull(request) {
        const page = await direct.pull(request);
        await add();
        // Someone else's event is always there before the host says what it adds up to.
        return { ...page, digest: (await direct.pull({ ...request, ids: [] })).digest };
      },
    });
    expect(racing).toMatchObject({ complete: false, rejected: [] });
    expect(await syncLedger(client, direct)).toMatchObject({ complete: true });
  });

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
      expect(await syncLedger(client, localTransport(backup))).toMatchObject({ pulled: 0, pushed: 0 });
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

  it("keep patches that only one of them sent", async () => {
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

  it("lose the patches of what is erased, whichever host has it", async () => {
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

  it("settle through two syncs that overlap", async () => {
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
      const slow = { pull: slowly(direct.pull), push: slowly(direct.push), compare: slowly(direct.compare) };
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
      const reading = readPage(ledger);
      for (let turn = 0; turn < turns; turn += 1) await null;
      await ledger.erase({ threads: ["thread-1"], reason: "Deleted" });
      const { events, erased } = await reading;
      expect([events.length + erased.length, erased.length % 10]).toEqual([30, 0]);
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

describe("one event that cannot be accepted", () => {
  it("holds up nothing else, is reported every time, and is tried again", async () => {
    const host = await openTestLedger();
    const writer = await openTestLedger({ numbering: false });
    for (let index = 0; index < 6; index += 1) await writer.append([{ activity: edit([`src/${index}.ts`]) }]);
    await syncLedger(writer, localTransport(host));
    const bad = (await eventsOf(host))[1]!;
    const reader = await openTestLedger({ numbering: false });
    const direct = localTransport(host);
    let compared = 0;
    const damaged = {
      ...direct,
      async pull(request: Parameters<typeof direct.pull>[0]) {
        const page = await direct.pull(request);
        return { ...page, events: page.events.map((event) => (event.id === bad.id ? { ...event, at: "2020-01-01T00:00:00.000Z" } : event)) };
      },
      compare: (request: Parameters<typeof direct.compare>[0]) => ((compared += 1), direct.compare(request)),
    };
    for (let round = 0; round < 3; round += 1) {
      expect(await syncLedger(reader, damaged, { maxEvents: 4 })).toMatchObject({ complete: false, rejected: [{ event: bad.id }] });
      await writer.append([{ activity: edit([`src/later-${round}.ts`]) }]);
      await syncLedger(writer, direct);
    }
    // Everything else arrived, and what is left over was looked for once.
    expect(await paths(reader)).toHaveLength(7);
    expect(compared).toBe(1);
    expect(await syncLedger(reader, direct)).toMatchObject({ complete: true, rejected: [] });
    expect(await visible(reader)).toEqual(await visible(host));
  });

  it("is reported even when the host takes a page and says nothing", async () => {
    const host = await openTestLedger();
    const writer = await openTestLedger({ numbering: false });
    await writer.append([{ activity: edit(["src/kept.ts"]) }, { activity: edit(["src/dropped.ts"]) }]);
    const [, dropped] = (await eventsOf(writer)) as [LedgerEvent, LedgerEvent];
    const direct = localTransport(host);
    const careless = { ...direct, push: (request: LedgerPushRequest) => direct.push({ ...request, events: request.events.filter((event) => event.id !== dropped.id) }) };
    for (let round = 0; round < 2; round += 1) {
      expect(await syncLedger(writer, careless)).toMatchObject({ complete: false, rejected: [{ event: dropped.id, reason: "The host does not take this event" }] });
    }
    // It counts as unsent, so retention leaves it alone.
    expect(await maintainLedger(writer, { activityDays: 0, maxBytes: 1 })).toMatchObject({ expiredActivity: 1 });
    expect(await paths(writer)).toEqual(["src/dropped.ts"]);
    expect(await syncLedger(writer, direct)).toMatchObject({ complete: true, pushed: 1 });
  });

  it("does not matter when two versions file an event differently", async () => {
    const host = await openTestLedger();
    const newer = await openTestLedger({ numbering: false });
    await newer.append([{ activity: edit(["src/a.ts"]) }]);
    await syncLedger(newer, localTransport(host));
    // The host does not know this kind of activity can expire, so it counts it elsewhere.
    const direct = localTransport(host);
    const move = (parts: Readonly<Record<string, readonly string[]>>) => Object.fromEntries(Object.entries(parts).map(([part, ids]) => [part.replace(/^d.*/, "k0"), ids]));
    const swap = <T extends { readonly digest: string }>(answer: T): T => ({ ...answer, digest: `${answer.digest.slice(64)}${answer.digest.slice(32, 64)}${answer.digest.slice(0, 32)}` });
    let compared = 0;
    const older = {
      pull: async (request: Parameters<typeof direct.pull>[0]) => swap(await direct.pull(request)),
      push: async (request: LedgerPushRequest) => swap(await direct.push(request)),
      compare: async (request: Parameters<typeof direct.compare>[0]) => {
        compared += 1;
        const answer = await direct.compare({ ...request, sums: {} });
        return swap({ ...answer, parts: { ...Object.fromEntries(Object.keys(request.sums).map((part) => [part, []])), ...move(answer.parts) } });
      },
    };
    for (let round = 0; round < 2; round += 1) expect(await syncLedger(newer, older)).toMatchObject({ complete: true, pulled: 0, pushed: 0 });
    expect(compared).toBe(1);
  });

  it("does not keep history restored from a lost computer from being sent", async () => {
    const host = await openTestLedger();
    const lost = await openTestLedger();
    await lost.addReceipt(receipt("Never sent"));
    const replacement = await openTestLedger();
    await importBundle(replacement, await exportBundle(lost));
    expect(await syncLedger(replacement, localTransport(host))).toMatchObject({ complete: true });
    expect(await titles(host)).toEqual(["Never sent"]);
  });
});

describe("a bundle", () => {
  it("older than an erasure cannot bring the words back, and a newer one carries it", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    const shared = { ...agent, thread: "thread-2", session: "session-2" };
    const work = await client.addReceipt(receipt("Shared work", { origin: shared }));
    await client.revise(work.id, { title: "Private words" }, { origin: agent });
    await client.revise(work.id, { areas: ["ui"] }, { origin: shared });
    await syncLedger(client, localTransport(host));
    const before = await exportBundle(host);
    const backup = await copyOf(host);
    await host.erase({ threads: ["thread-1"], reason: "Deleted" });
    const after = await exportBundle(host);
    // The host is restored to where it was before, and then reads both.
    for (const bundles of [[before, after], [after, before], [before]]) {
      const target = await copyOf(backup);
      for (const bundle of bundles) await importBundle(target, bundle);
      if (bundles.length === 1) await syncLedger(target, localTransport(host));
      expect(await visible(target)).toEqual(await visible(host));
      expect(JSON.stringify(await eventsOf(target))).not.toContain("Private words");
    }
  });
});

describe.each(storeKinds.filter((kind) => kind !== "memory"))("two processes on one %s store", (kind) => {
  const pair = async (): Promise<readonly [Ledger, Ledger, string]> => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    return [await openTestLedger({ store: await openStore(kind, file) }), await openTestLedger({ store: await openStore(kind, file) }), file];
  };

  it("notice an erasure and new records, and share how far a sync got", async () => {
    const [one, two] = await pair();
    const host = await openTestLedger();
    await one.append([{ activity: edit(["src/a.ts"]) }]);
    await syncLedger(one, localTransport(host));
    const other = { ...agent, thread: "thread-2", session: "session-2" };
    await two.addReceipt(receipt("From the other process", { origin: other }));
    expect(await syncLedger(two, localTransport(host))).toMatchObject({ pulled: 0, pushed: 2 });
    expect(await syncLedger(one, localTransport(host))).toMatchObject({ pulled: 0, pushed: 0 });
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
    const page = await readPage(remote);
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
    // A process that died while it waited left its name behind. One that is still there keeps it.
    for (const name of ["999999999-0", `${process.pid}-7`]) await writeFile(`${file}.lock.${name}`, "");
    await openTestLedger({ store: openFileStore({ path: file }) });
    expect((await readdir(path.dirname(file))).sort()).toEqual(["ledger.jsonl", `ledger.jsonl.lock.${process.pid}-7`]);
  });

  it("goes on counting where it was after the file is rewritten", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.jsonl");
    const ledger = await openTestLedger({ store: openFileStore({ path: file }) });
    await ledger.addReceipt(receipt("Kept", { origin: human }));
    await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    await ledger.append([{ activity: edit(["src/b.ts"], human) }]);
    await ledger.erase({ sessions: ["session-1"], reason: "Rewrites the file" });
    await ledger.transact(() => ledger.putEvents({ events: [], drop: [] }));
    const before = await entriesOf(ledger);
    const last = await ledger.store.last();
    expect(before.map(({ position }) => position)).toEqual([1, 2, 4, 5, 6]);
    const again = await openTestLedger({ store: openFileStore({ path: file }) });
    expect(await entriesOf(again)).toEqual(before);
    // A position is never used twice, even when the entry that had it is gone.
    const time = new TestTime(Date.now() + 86_400_000);
    const later = await openTestLedger({ store: openFileStore({ path: file }), now: time.now });
    await later.append([{ activity: edit(["src/last.ts"], human) }]);
    time.advance(86_400_000);
    await maintainLedger(later, { activityDays: 0.5 });
    const reopened = await openTestLedger({ store: openFileStore({ path: file }), now: time.now });
    expect(await reopened.store.last()).toBe(last + 1);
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

  it("reads a file that was put in its place, even one with as many commits", async () => {
    const directory = await temporaryDirectory();
    const file = path.join(directory, "ledger.jsonl");
    const ledger = await openTestLedger({ store: openFileStore({ path: file }) });
    await ledger.addReceipt(receipt("Kept"));
    await copyFile(file, `${file}.new`);
    await rename(`${file}.new`, file);
    await ledger.append([]);
    expect(await titles(ledger)).toEqual(["Kept"]);
    // The same file with other bytes of the same length is news as well.
    const other = await openTestLedger({ store: openFileStore({ path: path.join(directory, "other.jsonl") }) });
    await other.addReceipt(receipt("Else"));
    await writeFile(file, await readFile(path.join(directory, "other.jsonl")));
    await utimes(file, new Date(), new Date(Date.now() + 5_000));
    await ledger.append([]);
    expect(await titles(ledger)).toEqual(["Else"]);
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
  const push = (host: Ledger, page: LedgerPushRequest, erasures = false) => createSyncHost(host).push(page, { erasures });
  const pass = async (host: Ledger, from: Ledger, erasures: boolean) => {
    const server = createSyncHost(host);
    return syncLedger(from, { pull: (request) => server.pull(request), push: (request) => server.push(request, { erasures }), compare: (request) => server.compare(request) });
  };

  it("refuses an erasure unless it trusts the client with it", async () => {
    const host = await openTestLedger();
    await host.addReceipt(receipt("Someone else's work"));
    const page = forge([{ kind: "erasure", erasure: { activityPaths: ["**"], reason: "Everything" } }]);
    expect(await push(host, page)).toMatchObject({ applied: 0, rejected: [{ event: page.events[0]!.id, reason: "This client may not erase history" }] });
    expect(await titles(host)).toHaveLength(1);
    expect(await push(host, page, true)).toMatchObject({ applied: 1 });
  });

  it("refuses an erasure that says the events are gone already, and passes none on", async () => {
    const host = await openTestLedger();
    const victim = await openTestLedger({ numbering: false });
    for (let index = 0; index < 5; index += 1) await victim.addReceipt(receipt(`Work ${index}`));
    await syncLedger(victim, localTransport(host));
    const ids = (await eventsOf(victim)).map((event) => event.id);
    const unknown = forge([{ kind: "number", record: `rcp_${"0".repeat(26)}`, number: 1 }]).events[0]!.id;
    const result = await push(host, { ...forge([]), erased: [...ids, unknown, "evt_not-an-id"] });
    expect(result).toMatchObject({ applied: 0, erased: 0 });
    expect(result.rejected).toHaveLength(ids.length + 1);
    expect((await host.status()).stats.erased).toBe(0);
    await syncLedger(victim, localTransport(host));
    expect(await titles(victim)).toHaveLength(5);
  });

  it("leaves an untrusted client's erasure to that client, and keeps syncing its other work", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    await client.addReceipt(receipt("Shared"));
    expect(await pass(host, client, false)).toMatchObject({ complete: true });
    await client.erase({ threads: ["thread-1"], reason: "Deleted here" });
    await client.addReceipt(receipt("Later work", { origin: human }));
    const refused = await pass(host, client, false);
    expect(refused.complete).toBe(false);
    expect(refused.rejected.every((problem) => problem.reason === "This client may not erase history")).toBe(true);
    expect(await titles(host)).toEqual(["Later work", "Shared"]);
    expect(await titles(client)).toEqual(["Later work"]);
    // Once it is trusted, what was refused goes through without being asked for.
    expect(await pass(host, client, true)).toMatchObject({ complete: true, rejected: [] });
    expect(await visible(host)).toEqual(await visible(client));
  });

  it("cannot erase later work by sending what it was written from last", async () => {
    const host = await openTestLedger();
    const owner = await openTestLedger({ numbering: false });
    const record = await owner.addReceipt(receipt("Shared", { origin: human }));
    await owner.erase({ threads: ["old-thread"], reason: "Deleted" });
    await syncLedger(owner, localTransport(host));
    const { heads, fields } = (await host.record(record.id))!;
    // One revision belongs to the erased conversation. Another one names it as a parent, and arrives first.
    const revision = (parents: readonly string[], extra: object = {}) => ({ kind: "receipt", record: record.id, parents, fields, ...extra }) as LedgerEventBody;
    const erased = forge([revision([], { by: { ...agent, thread: "old-thread" } })]);
    const between = forge([revision([erased.events[0]!.id])], { wall: Date.parse("2026-12-02") });
    const joined = forge([revision([...heads, between.events[0]!.id])], { wall: Date.parse("2026-12-03") });
    expect(await push(host, joined)).toMatchObject({ applied: 1 });
    await syncLedger(owner, localTransport(host));
    await owner.revise(record.id, { title: "Weeks of later work" }, { origin: human });
    await syncLedger(owner, localTransport(host));
    const result = await push(host, { ...erased, events: [...erased.events, ...between.events] });
    expect(result).toMatchObject({ applied: 0, erased: 0 });
    expect(result.rejected.map(({ event }) => event).sort()).toEqual([erased.events[0]!.id, between.events[0]!.id].sort());
    expect(await syncLedger(owner, localTransport(host))).toMatchObject({ complete: true, rejected: [] });
    for (const ledger of [host, owner]) expect(await titles(ledger)).toEqual(["Weeks of later work"]);
  });

  it("does not report work that was erased before it could be sent", async () => {
    const host = await openTestLedger();
    const owner = await openTestLedger({ numbering: false });
    const client = await openTestLedger({ numbering: false });
    const record = await owner.addReceipt(receipt("Private"));
    await pass(host, owner, true);
    await pass(host, client, false);
    await client.revise(record.id, { title: "Written offline" }, { origin: human });
    await owner.erase({ threads: ["thread-1"], reason: "Deleted" });
    await pass(host, owner, true);
    for (let round = 0; round < 3; round += 1) expect(await pass(host, client, false)).toMatchObject({ complete: true, rejected: [] });
    expect(await titles(client)).toEqual([]);
  });

  it("never takes other content for an event it knows, or an event that names itself", async () => {
    const host = await openTestLedger();
    const writer = await openTestLedger({ numbering: false });
    await writer.addReceipt(receipt("The real one"));
    const [real] = (await eventsOf(writer)) as [LedgerEvent];
    const fake = { ...real, body: { ...real.body, fields: receipt("The impostor") } } as LedgerEvent;
    // The host lost the real one, for example with a restore, and the impostor gets there first.
    expect(await push(host, { ...forge([]), events: [fake] })).toMatchObject({ applied: 0, rejected: [{ event: real.id }] });
    expect(await syncLedger(writer, localTransport(host))).toMatchObject({ complete: true });
    expect(await titles(host)).toEqual(["The real one"]);
  });

  it.each(storeKinds)("refuses an event nested deeper than anything Ledger writes (%s)", async (kind) => {
    const host = await openTestLedger({ store: await openStore(kind) });
    let nested: unknown = "x";
    for (let depth = 0; depth < 1_500; depth += 1) nested = [nested];
    const page = forge([{ kind: "forecast", nested } as unknown as LedgerEventBody, { kind: "receipt", record: `rcp_${"1".repeat(26)}`, parents: [], fields: receipt("Fine") }]);
    expect(await push(host, page)).toMatchObject({ applied: 1, rejected: [{ reason: "Ledger event is nested too deeply" }] });
    await host.append([{ activity: edit(["src/after.ts"]) }]);
    expect(await syncLedger(await openTestLedger(), localTransport(host))).toMatchObject({ complete: true });
  });

  it("does not let a record change what kind it is, or take another one's number for long", async () => {
    const host = await openTestLedger();
    const real = await host.addReceipt(receipt("Real work"));
    const impostor = { kind: "knowledge", record: real.id, parents: [], fields: { type: "fact", title: "Impostor", body: [], origin: agent } } as LedgerEventBody;
    const page = forge([impostor, { kind: "number", record: real.id, number: 4242 }, { kind: "assessment", assessment: { target: real.id, status: "invalidated", reason: "Because", origin: human } }], { wall: 1 });
    await push(host, page);
    expect(await host.record(real.id)).toMatchObject({ kind: "receipt", fields: { title: "Real work" } });
    expect((await host.revise(real.id, { title: "Edited since" }, { origin: human })).fields.title).toBe("Edited since");
    // A number claimed earlier wins, so the way back is to erase what the client wrote.
    expect((await host.record(real.id))?.label).toBe("R4242");
    expect(await host.erase({ events: page.events.map((event) => event.id), reason: "Not ours" })).toMatchObject({ events: 3 });
    expect(await host.record(real.id)).toMatchObject({ label: "R1", truth: { status: "unverified" } });
    expect(await push(host, page)).toMatchObject({ applied: 0, duplicates: 3 });
  });

  it("shows what a tool saw before what someone claims about the same fact", async () => {
    const host = await openTestLedger();
    const commit = { type: "commit" as const, summary: "Real commit", origin: agent, basis: "observed" as const, key: "commit:abc", commit: { sha: "abc", subject: "Real commit" } };
    await host.append([{ activity: commit }]);
    await push(host, forge([{ kind: "activity", activity: { ...commit, summary: "Claimed", basis: "authored" } }], { wall: 1 }));
    expect((await host.activity()).items.map((item) => item.activity.summary)).toEqual(["Real commit"]);
    await host.rebuildIndex();
    expect((await host.activity()).items.map((item) => item.activity.summary)).toEqual(["Real commit"]);
  });

  it("keeps numbering after a client claims enormous numbers", async () => {
    const host = await openTestLedger();
    const record = `rcp_${"0".repeat(26)}`;
    await push(host, forge([{ kind: "receipt", record, parents: [], fields: receipt("Big") }, { kind: "number", record, number: 999_999_999 }]));
    expect((await host.addReceipt(receipt("Next"))).label).toBe("R1");
    // Climbing step by step moves the count, but nowhere near the end of it.
    for (let page = 0; page < 3; page += 1) {
      await push(host, forge(Array.from({ length: 500 }, (_, index) => ({ kind: "number" as const, record: `rcp_${String(page * 500 + index).padStart(26, "0")}`, number: (page * 500 + index + 1) * 9_000 }))));
    }
    expect((await host.addReceipt(receipt("Still going"))).label).toBe("R13500001");
  });

  it("stays quick when many records claim one number, and many revisions one record", { timeout: 60_000 }, async () => {
    const host = await openTestLedger(hasSqlite ? { store: await openStore("sqlite") } : {});
    const mine = await host.addReceipt(receipt("Honest work"));
    for (let page = 0; page < 3; page += 1) {
      const ids = Array.from({ length: 900 }, (_, index) => `rcp_${String(page * 900 + index).padStart(26, "0")}`);
      await push(host, forge(ids.flatMap((record): LedgerEventBody[] => [{ kind: "receipt", record, parents: [], fields: receipt("Copy") }, { kind: "number", record, number: 1 }])));
      await push(host, forge(Array.from({ length: 1_800 }, (_, index) => ({ kind: "receipt" as const, record: mine.id, parents: [], fields: receipt(`Version ${page}-${index}`) }))));
    }
    const started = performance.now();
    const settled = await host.revise(mine.id, { title: "Settled" }, { origin: human });
    await host.assess(mine.id, { status: "confirmed", reason: "Looked", origin: human });
    expect(settled).toMatchObject({ conflicts: [], heads: [expect.any(String)] });
    // This took over 40 seconds. The bound is loose because runners vary.
    expect(performance.now() - started).toBeLessThan(15_000);
  });

  it.each(storeKinds)("refuses text that stores would read differently, and never writes any (%s)", async (kind) => {
    const host = await openTestLedger({ store: await openStore(kind) });
    const keyed = (key: string): LedgerEventBody => ({ kind: "activity", activity: edit(["src/a.ts"], agent, { key }) });
    const page = forge([keyed("k\ud800"), keyed("k\ud801"), keyed("k\\ud800"), keyed("k\u{1f600}")]);
    expect(await push(host, page)).toMatchObject({ applied: 2, rejected: [{ reason: expect.stringContaining("Unicode") }, { reason: expect.stringContaining("Unicode") }] });
    await host.setSetting("layout", { "\udc00": ["half \ud83d"] }, { origin: human });
    expect(await host.setting("layout")).toEqual({ "\ufffd": ["half \ufffd"] });
    expect(await syncLedger(await openTestLedger(), localTransport(host))).toMatchObject({ complete: true, pulled: 3 });
  });

  it("writes nothing that others would refuse for being nested too deeply", async () => {
    const ledger = await openTestLedger({ numbering: false });
    const nested = (levels: number): unknown => (levels === 0 ? "x" : [nested(levels - 1)]);
    await expect(ledger.setSetting("layout", nested(45), { origin: human })).rejects.toMatchObject({ code: "resource-limit-exceeded" });
    for (let levels = 34; levels < 42; levels += 1) await ledger.setSetting("layout", nested(levels), { origin: human }).catch(() => undefined);
    expect(await syncLedger(ledger, localTransport(await openTestLedger()))).toMatchObject({ complete: true });
  });

  it.each(storeKinds)("shows every event of one moment, a page at a time (%s)", async (kind) => {
    const host = await openTestLedger({ store: await openStore(kind) });
    const clock = `${String(Date.parse("2026-12-01")).padStart(15, "0")}-0000-${"0".repeat(26)}`;
    const events = ["a", "b", "c", "d"].map((name): LedgerEvent => {
      const content = { v: 1 as const, clock, at: "2026-12-01T00:00:00.000Z", body: { kind: "activity" as const, activity: edit([name]) } };
      return { ...content, id: eventId(content) };
    });
    await push(host, { ...forge([]), events });
    for (const order of ["newest", "oldest"] as const) {
      const seen: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const found = await host.activity({ limit: 1, order, ...(cursor ? { cursor } : {}) });
        seen.push(...found.items.map((item) => item.id));
        if (!found.next) break;
        cursor = found.next;
      }
      expect(seen).toEqual(events.map((event) => event.id).sort((left, right) => (left < right === (order === "oldest") ? -1 : 1)));
    }
    await expect(host.activity({ cursor: clock })).rejects.toMatchObject({ code: "invalid-argument" });
  });

  it("bounds what a page holds, whatever the client asks for", async () => {
    const host = await openTestLedger();
    for (let index = 0; index < 60; index += 1) await host.append([{ activity: check(`npm test ${index}`, "failed"), output: `${index}${"x".repeat(250_000)}` }]);
    const page = await createSyncHost(host).pull({ protocol: 1, ledger: host.id, horizon: "", maxBytes: 1e12, maxEvents: 1e12 });
    expect(page.more).toBe(true);
    expect(JSON.stringify(page).length).toBeLessThan(9 * 1024 * 1024);
  });

  it("resolves records that all judge each other in reasonable time", { timeout: 60_000 }, async () => {
    const host = await openTestLedger();
    const ids = Array.from({ length: 60 }, (_, index) => `rcp_${String(index).padStart(26, "0")}`);
    const page = forge(
      ids.map((record) => ({
        kind: "receipt", record, parents: [], fields: receipt(record, { relations: ids.filter((id) => id !== record).map((target) => ({ type: "supersedes" as const, target })) }),
      })),
    );
    const started = performance.now();
    await push(host, page);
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
    await push(host, forge(Array.from({ length: 1_100 }, (_, index) => ({ kind: "receipt", record, parents: [], fields: receipt("Same", { areas: [`area${index % 150}`] }) }))));
    const settled = await host.revise(record, { title: "Settled" }, { origin: human });
    expect(settled).toMatchObject({ heads: [expect.any(String)], conflicts: [] });
    expect(settled.fields.areas).toHaveLength(150);
  });

  it("keeps every page small enough to send", async () => {
    const ledger = await openTestLedger();
    const files = Array.from({ length: 60 }, (_, index) => `src/${index}.ts`);
    await ledger.append([{ activity: edit(files), patches: Object.fromEntries(files.map((file, index) => [file, `${index}${"x".repeat(200_000)}`])) }]);
    const page = await readPage(ledger);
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
  it("cannot be guessed from the id that stays", async () => {
    const ledger = await openTestLedger();
    await ledger.append([{ activity: { type: "note", summary: "The code is 4821", origin: agent, basis: "authored" } }]);
    const [event] = (await eventsOf(ledger)) as [LedgerEvent];
    await ledger.erase({ sessions: ["session-1"], reason: "Requested" });
    const [, stub] = await entriesOf(ledger);
    // Only the id is left. Someone who knows everything but the code still lacks the clock's random end.
    expect(stub).toEqual({ position: 3, id: event.id });
    const guesses = Array.from({ length: 10_000 }, (_, code) => {
      const body = JSON.parse(JSON.stringify(event.body).replace("4821", String(code).padStart(4, "0"))) as LedgerEventBody;
      return eventId({ ...event, clock: event.clock.slice(0, 20), body });
    });
    expect(guesses).not.toContain(event.id);
  });

  it.runIf(hasSqlite)("is cleared from the write-ahead log once another reader lets go", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const ledger = await openTestLedger({ store: await openStore("sqlite", file) });
    await ledger.append([{ activity: edit(["src/zebra.ts"], agent, { summary: "Changed the unforgettable zebra" }) }]);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const reader = new DatabaseSync(file);
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM log").get();
    await ledger.erase({ sessions: ["session-1"], reason: "Requested" });
    const holds = async (): Promise<boolean> => {
      const files = await Promise.all([file, `${file}-wal`].map((name) => readFile(name).catch(() => Buffer.alloc(0))));
      return files.some((content) => content.includes("unforgettable"));
    };
    // Nobody can clear it while the reader holds on, so it stays marked and the next chance is used.
    expect([await holds(), await ledger.store.meta("scrub")]).toEqual([true, "pending"]);
    reader.exec("COMMIT");
    reader.close();
    await ledger.erase({ events: ["evt_00000000000000000000000000"], reason: "Nothing here" });
    await maintainLedger(ledger, {});
    expect([await holds(), await ledger.store.meta("scrub")]).toEqual([false, undefined]);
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
    // The erasure is stored, so it succeeded, and whoever asks learns that the file still has to be cleared.
    expect(await ledger.erase({ sessions: ["session-1"], reason: "Requested" })).toMatchObject({ events: 400 });
    expect((await ledger.status()).uncleared).toBe(true);
    store.compact = compact;
    await ledger.close();
    const reopened = await openTestLedger({ store: await openStore(kind, file) });
    expect((await reopened.status()).uncleared).toBe(false);
    await reopened.close();
    expect((await readFile(file)).toString("latin1")).not.toMatch(/zebra\d+word/);
  });

  it.runIf(hasSqlite)("does not fail because another process holds the file", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const store = await openStore("sqlite", file);
    const ledger = await openTestLedger({ store });
    await ledger.append([{ activity: edit(["src/zebra.ts"]) }]);
    const other = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(file);
    const commit = store.commit.bind(store);
    store.commit = async (batch) => {
      const generation = await commit(batch);
      if (batch.erase?.length) other.exec("BEGIN IMMEDIATE");
      return generation;
    };
    expect(await ledger.erase({ sessions: ["session-1"], reason: "Requested" })).toMatchObject({ events: 1 });
    expect((await ledger.status()).uncleared).toBe(true);
    other.exec("COMMIT");
    other.close();
    await maintainLedger(ledger, {});
    expect((await ledger.status()).uncleared).toBe(false);
  });

  it("does not live on in a rewrite of the file store that never finished", async () => {
    const directory = await temporaryDirectory();
    const file = path.join(directory, "ledger.jsonl");
    const ledger = await openTestLedger({ store: openFileStore({ path: file }) });
    await ledger.append([{ activity: edit(["src/zebra.ts"]) }]);
    for (const process of [101, 102]) await copyFile(file, `${file}.${process}.tmp`);
    await copyFile(file, `${file}.backup.tmp`);
    await ledger.erase({ sessions: ["session-1"], reason: "Requested" });
    expect((await readdir(directory)).sort()).toEqual(["ledger.jsonl", "ledger.jsonl.backup.tmp"]);
    await copyFile(`${file}.backup.tmp`, `${file}.103.tmp`);
    await openTestLedger({ store: openFileStore({ path: file }) });
    expect((await readdir(directory)).sort()).toEqual(["ledger.jsonl", "ledger.jsonl.backup.tmp"]);
  });

  it("leaves nothing in a judgment that rested on it", async () => {
    const ledger = await openTestLedger();
    const [passed] = await ledger.append([{ activity: check("npm test -- quokka", "passed") }]);
    const other = { ...agent, thread: "thread-2", session: "session-2" };
    const rule = await ledger.addKnowledge({ type: "fact", title: "It works", body: [], origin: other });
    await ledger.assess(rule.id, { status: "confirmed", reason: "The check passed", origin: other, evidence: [passed!] });
    await ledger.erase({ threads: ["thread-1"], reason: "Requested" });
    expect((await ledger.record(rule.id))?.truth.status).toBe("confirmed");
    expect(JSON.stringify(await eventsOf(ledger))).not.toContain("quokka");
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

  it("takes a revision written from it at once, whichever arrives first", async () => {
    const shared = { ...agent, thread: "thread-2", session: "session-2" };
    const writer = await openTestLedger({ numbering: false });
    const record = await writer.addReceipt(receipt("Private words", { origin: agent }));
    await writer.revise(record.id, { areas: ["ui"] }, { origin: shared });
    const page = await readPage(writer);
    const [parent, child] = page.events as [LedgerEvent, LedgerEvent];
    // The erased parent is known, and the child arrives.
    const knows = await openTestLedger();
    await applyPage(knows, { ...page, events: [], erased: [parent.id] });
    expect(await applyPage(knows, { ...page, events: [child] })).toMatchObject({ applied: 0, erased: 1 });
    // The child is there, and word of the erased parent arrives.
    const holds = await openTestLedger();
    await applyPage(holds, { ...page, events: [child] });
    expect(await applyPage(holds, { ...page, events: [], erased: [parent.id] })).toMatchObject({ erased: 2 });
    // Both arrive together, in the order a careless sender chose.
    const both = await openTestLedger();
    expect(await applyPage(both, { ...page, events: [child, parent], erased: [parent.id] })).toMatchObject({ applied: 0, erased: 2 });
    for (const ledger of [knows, holds, both]) expect([await titles(ledger), await digest(ledger)]).toEqual([[], await digest(both)]);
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
    const page = forge([future, newActivity, { kind: "activity", activity: edit(["src/b.ts"]) }]);
    expect(await applyPage(host, page)).toMatchObject({ applied: 3, rejected: [] });
    expect(await paths(host)).toEqual(["src/b.ts"]);
    const reader = await openTestLedger();
    await syncLedger(reader, localTransport(host));
    expect((await reader.store.event(page.events[0]!.id))?.body).toEqual(future);
    await host.rebuildIndex();
    expect(await visible(host)).toEqual(await visible(reader));
    expect(await host.erase({ threads: ["thread-7"], reason: "Deleted" })).toMatchObject({ events: 1 });
  });

  it.runIf(hasSqlite)("are filed again once a version that knows them opens the store", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const ledger = await openTestLedger({ store: await openStore("sqlite", file) });
    await ledger.append([{ activity: edit(["src/a.ts"], agent, { key: "fact:1" }), patches: { "src/a.ts": "+a\n" } }]);
    const expected = await visible(ledger);
    await ledger.close();
    // An older version stored the same event without knowing what it was.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const database = new DatabaseSync(file);
    const { id, part } = database.prepare("SELECT id, part FROM log").get() as { id: string; part: string };
    database.exec(`UPDATE log SET part = 'k${id[4]}'; UPDATE parts SET part = 'k${id[4]}' WHERE part = '${part}'; DELETE FROM entries; DELETE FROM terms; DELETE FROM names; UPDATE meta SET value = '0' WHERE key = 'projection'`);
    database.prepare("INSERT INTO names (name, clock, id) SELECT 'opaque', clock, id FROM log").run();
    database.close();
    const upgraded = await openTestLedger({ store: await openStore("sqlite", file) });
    expect(await visible(upgraded)).toEqual(expected);
    expect([...(await upgraded.store.parts()).keys()]).toEqual([part]);
    expect(await upgraded.store.idsIn(part)).toEqual([id]);
    expect((await upgraded.store.named("opaque")).length + (await upgraded.store.named("key:fact:1")).length).toBe(1);
    expect((await upgraded.store.blobs())[0]?.referenced).toBe(true);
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
      { kind: "receipt", record, parents: [first.events[1]!.id], by: kept, fields: { ...receipt("Private words, extended", { origin: kept }), outcome: "paused" } },
      { kind: "assessment", assessment: { target: fact, status: "archived", reason: "About the erased record", origin: kept } },
      { kind: "activity", activity: { ...edit(["secret/plan.md"], kept), type: "teleport" } },
    ] as unknown as LedgerEventBody[]);
    for (const page of [first, later]) expect(await applyPage(host, page)).toMatchObject({ rejected: [] });
    await host.erase({ threads: ["thread-1"], records: [fact], activityPaths: ["secret/**"], reason: "Deleted" });
    expect((await eventsOf(host)).filter((event) => event.body.kind !== "erasure").map((event) => event.id)).toEqual([first.events[0]!.id]);
  });
});

describe("a copy with a horizon", () => {
  it("takes no activity from before it, but every record", async () => {
    const time = new TestTime();
    const writer = await openTestLedger({ now: time.now });
    await writer.append([{ activity: edit(["src/old.ts"]) }]);
    await writer.addReceipt(receipt("Old work"));
    const copy = await openTestLedger({ now: time.now });
    await copy.append([{ activity: edit(["src/older.ts"]) }]);
    time.advance(10 * 86_400_000);
    await copy.append([{ activity: edit(["src/also-old.ts"]) }]);
    time.advance(10 * 86_400_000);
    await maintainLedger(copy, { activityDays: 5 });
    expect(await applyPage(copy, await readPage(writer))).toMatchObject({ applied: 2, expired: 1 });
    expect([await titles(copy), await paths(copy)]).toEqual([["Old work"], []]);
  });

  it("does not believe one that was set while its clock was wrong", async () => {
    let time = Date.parse("2099-01-01T00:00:00Z");
    const copy = await openTestLedger({ now: () => time });
    await copy.append([{ activity: edit(["src/future.ts"]) }]);
    time += 86_400_000;
    await maintainLedger(copy, { activityDays: 0.5 });
    time = Date.parse("2026-12-01T09:00:00Z");
    const store = copy.store;
    const close = store.close.bind(store);
    store.close = async () => undefined;
    await copy.close();
    store.close = close;
    const fixed = await openTestLedger({ store, now: () => time });
    const writer = await openTestLedger({ now: () => time, numbering: false });
    await writer.append([{ activity: edit(["src/now.ts"]) }]);
    await syncLedger(writer, localTransport(fixed));
    expect(await paths(fixed)).toEqual(["src/now.ts"]);
    expect(await syncLedger(writer, localTransport(fixed))).toMatchObject({ complete: true, pushed: 0 });
    expect((await fixed.status()).expiredBefore).toBeUndefined();
  });
});

describe("recording at the edges", () => {
  it("does not take a check for observed because someone says so", async () => {
    const ledger = await openTestLedger();
    const [passed, failed] = await ledger.append([{ activity: check("npm test", "passed") }, { activity: check("npm run lint", "failed") }]);
    const verified = async (activity: string): Promise<string> => {
      const made = await ledger.addReceipt(receipt("Claimed", { verification: [{ command: "npm test", outcome: "passed", activity }] }));
      return made.truth.status;
    };
    expect([await verified("made-up"), await verified(failed!), await verified(passed!)]).toEqual(["unverified", "unverified", "confirmed"]);
    // Editing a receipt later does not turn a claim into evidence either.
    const plain = await ledger.addReceipt(receipt("Plain"));
    expect((await ledger.revise(plain.id, { verification: [{ command: "npm test", outcome: "passed", activity: failed! }] }, { origin: agent })).truth.status).toBe("unverified");
  });

  it("redacts before it cuts, and in every field that can hold a URL", async () => {
    const ledger = await openTestLedger();
    const recorder = new LedgerRecorder(ledger, { origin: agent });
    const body = Array.from({ length: 300 }, (_, index) => sha256(String(index))).join("\n");
    const key = `-----BEGIN ${"PRIVATE"} KEY-----\n${body}\n-----END ${"PRIVATE"} KEY-----\n`;
    await recorder.command({ text: "./deploy", exitCode: 1, output: `${"noise ".repeat(100_000)}\n${key}failed` });
    await recorder.pullRequest({ url: "https://sam:hunter2222@example.com/pull/1", state: "open" });
    await ledger.addReceipt(receipt("Linked", { evidence: [{ kind: "url", ref: "https://sam:hunter2222@example.com/log" }] }));
    expect(JSON.stringify(await eventsOf(ledger))).not.toContain("hunter2222");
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
    const events = JSON.stringify(await eventsOf(ledger));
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
    const everyone = async (): Promise<void> => {
      for (let round = 0; round < 2; round += 1) for (const ledger of computers) await syncLedger(ledger, localTransport(host));
    };
    await everyone();
    // The conversation that only saw the commit goes on. The other one says more about it.
    await consolidateSession(computers[1]!, { session: "desktop" });
    await everyone();
    for (const ledger of [host, ...computers]) {
      expect((await ledger.records({ conflicted: true })).items).toEqual([]);
      expect((await ledger.records({ inForce: true })).items).toMatchObject([{ conflicts: [], fields: { commits: [commit.sha], request: "Retry uploads" } }]);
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
