import { stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addId, emptySum, entryPart, eventBlobs, eventNames, parseSum, sumText } from "../../src/embedded/store.js";
import { eachEvent } from "../../src/embedded/indexing.js";
import type { LedgerEvent } from "../../src/embedded/model.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import {
  agent,
  check,
  copyOf,
  edit,
  entriesOf,
  eventsOf,
  human,
  openStore,
  openTestLedger,
  readFile,
  receipt,
  storeKinds,
  temporaryDirectory,
  TestTime,
  visible,
  writeFile,
} from "./support.js";

describe.each(storeKinds)("embedded Ledger on the %s store", (kind) => {
  it("records activity, finds it again, and ignores a repeated key", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ store: await openStore(kind), now: time.now });
    const [first] = await ledger.append([
      { activity: edit(["src/server/syncQueue.ts"]), patches: { "src/server/syncQueue.ts": "+const queue = [];\n" } },
    ]);
    time.advance(1_000);
    const commit = {
      type: "commit" as const,
      summary: "Add the queue",
      origin: agent,
      basis: "observed" as const,
      key: "commit:abc",
      commit: { sha: "abc", subject: "Add the queue" },
    };
    const [second, repeated] = await ledger.append([{ activity: commit }, { activity: commit }]);
    expect(repeated).toBe(second);
    expect(await ledger.append([{ activity: commit }])).toEqual([second]);

    expect((await ledger.activity()).items.map((item) => item.id)).toEqual([second, first]);
    expect((await ledger.activity({ path: "src/server" })).items.map((item) => item.id)).toEqual([first]);
    expect((await ledger.activity({ path: "src/server/syncQueue.ts" })).items).toHaveLength(1);
    expect((await ledger.activity({ path: "src/serv" })).items).toHaveLength(0);
    // Words inside a camelCase name are searchable, by prefix.
    expect((await ledger.activity({ text: "queue sync" })).items.map((item) => item.id)).toEqual([first]);
    expect((await ledger.activity({ types: ["commit"], thread: "thread-1" })).items.map((item) => item.id)).toEqual([second]);
    const patch = (await ledger.activityById(first as string))?.activity.files?.[0]?.patch;
    expect(await ledger.blobText(patch as string)).toBe("+const queue = [];\n");
  });

  it("pages through activity in both directions without skipping or repeating", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ store: await openStore(kind), now: time.now });
    // Several events share a millisecond, so ordering relies on the clock counter.
    await ledger.append(Array.from({ length: 23 }, (_, index) => ({ activity: edit([`src/f${index}.ts`], agent, { type: index % 3 ? "edit" : "note" }) })));
    for (const order of ["newest", "oldest"] as const) {
      const seen: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await ledger.activity({ types: ["edit"], path: "src", order, limit: 4, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((item) => item.activity.files?.[0]?.path as string));
        if (!page.next) break;
        cursor = page.next;
      }
      const expected = Array.from({ length: 23 }, (_, index) => index).filter((index) => index % 3).map((index) => `src/f${index}.ts`);
      expect(seen).toEqual(order === "oldest" ? expected : [...expected].reverse());
    }
  });

  it("numbers records, searches them, and keeps their revisions", async () => {
    const ledger = await openTestLedger({ store: await openStore(kind) });
    const first = await ledger.addReceipt(receipt("Cache thumbnails", { files: ["src/cache.ts"], areas: ["media"] }));
    const second = await ledger.addReceipt(receipt("Retry uploads", { files: ["src/upload/**"], why: [{ text: "The cache hid failures", basis: "authored" }] }));
    const rule = await ledger.addKnowledge({ type: "constraint", title: "Uploads stay idempotent", body: [{ text: "Retries reuse one key.", basis: "authored" }], origin: human });
    expect([first.label, second.label, rule.label]).toEqual(["R1", "R2", "K1"]);
    expect((await ledger.record("r2"))?.id).toBe(second.id);
    expect((await ledger.search("cache")).map((hit) => hit.record.label)).toEqual(["R1", "R2"]);
    // A receipt that names a pattern covers the paths under it.
    expect((await ledger.records({ path: "src/upload/retry.ts" })).items.map((record) => record.label)).toEqual(["R2"]);
    expect((await ledger.records({ kind: "receipt", areas: ["media"] })).items.map((record) => record.label)).toEqual(["R1"]);

    const updated = await ledger.revise("R1", { title: "Cache video thumbnails" }, { origin: human });
    expect(updated).toMatchObject({ label: "R1", revisions: 2, fields: { title: "Cache video thumbnails", areas: ["media"] } });
    expect(await ledger.revise("R1", { title: "Cache video thumbnails" }, { origin: agent })).toMatchObject({ revisions: 2 });
    expect((await ledger.revisions("R1")).map((revision) => revision.fields.title)).toEqual(["Cache thumbnails", "Cache video thumbnails"]);
    expect(await ledger.search("thumbnails video")).toHaveLength(1);
  });

  it("erases a conversation everywhere it appears, and keeps it erased", async () => {
    const ledger = await openTestLedger({ store: await openStore(kind) });
    const other = { ...agent, thread: "thread-2", session: "session-2" };
    await ledger.append([
      { activity: edit(["src/a.ts"]), patches: { "src/a.ts": "+private words\n" } },
      { activity: edit(["src/b.ts"], other), patches: { "src/b.ts": "+public words\n" } },
    ]);
    const mine = await ledger.addReceipt(receipt("Private receipt"));
    await ledger.revise(mine.id, { title: "Private receipt, edited elsewhere" }, { origin: other });
    const theirs = await ledger.addReceipt(receipt("Public receipt", { origin: other }));

    const result = await ledger.erase({ threads: ["thread-1"], reason: "The conversation was deleted" });
    expect(result.records).toEqual([mine.id]);
    expect((await ledger.records()).items.map((record) => record.id)).toEqual([theirs.id]);
    expect((await ledger.activity()).items.map((item) => item.activity.origin.thread)).toEqual(["thread-2"]);
    expect((await ledger.store.blobs()).length).toBe(1);
    // Its edit and both revisions of the receipt. The number alone says nothing.
    expect((await ledger.status()).stats).toMatchObject({ erased: 3 });

    expect(await ledger.append([{ activity: edit(["src/c.ts"]) }])).toEqual([undefined]);
    await expect(ledger.addReceipt(receipt("Again"))).rejects.toMatchObject({ code: "history-erased" });
    await expect(ledger.revise(theirs.id, { title: "Late" }, { origin: agent })).rejects.toMatchObject({ code: "history-erased" });
    await expect(ledger.assess(theirs.id, { status: "disputed", reason: "Late", origin: agent })).rejects.toMatchObject({ code: "history-erased" });
    await ledger.erase({ records: [theirs.id], reason: "Requested" });
    await expect(ledger.addReceipt(receipt("Same id", { origin: other }), { id: theirs.id })).rejects.toMatchObject({ code: "history-erased" });
  });

  it("expires old detail and activity but never records or unsent history", async () => {
    const time = new TestTime();
    const ledger = await openTestLedger({ store: await openStore(kind), now: time.now });
    await ledger.append(
      Array.from({ length: 5 }, (_, index) => ({ activity: edit([`src/old${index}.ts`]), patches: { [`src/old${index}.ts`]: `+old ${index}\n` } })),
    );
    await ledger.append([
      { activity: { type: "gap", summary: "Loom was closed", origin: agent, basis: "observed", gap: { reason: "recorder-offline" } } },
    ]);
    const kept = await ledger.addReceipt(receipt("Old work"));
    time.advance(100 * 86_400_000);
    await ledger.append([{ activity: edit(["src/new.ts"]), patches: { "src/new.ts": "+new\n" } }]);

    // It has a host that it never reached, so everything waits for that.
    expect(await maintainLedger(ledger, { activityDays: 30, detailDays: 7, maxBytes: 1, keepUnsent: true })).toMatchObject({ expiredActivity: 0, droppedDetail: 0 });
    expect(await ledger.store.blobs()).toHaveLength(6);
    const report = await maintainLedger(ledger, { activityDays: 30, detailDays: 7 });
    expect(report).toMatchObject({ expiredActivity: 5, overBudget: false });
    expect((await ledger.status()).expiredBefore).toBe("2026-12-01T09:00:00.000Z");
    expect((await ledger.activity()).items.map((item) => item.activity.type)).toEqual(["edit", "gap"]);
    expect((await ledger.records()).items.map((record) => record.id)).toEqual([kept.id]);
    expect((await ledger.store.blobs()).length).toBe(1);

    const squeezed = await maintainLedger(ledger, { maxBytes: 1 });
    expect(squeezed.overBudget).toBe(true);
    expect((await ledger.activity()).items.map((item) => item.activity.type)).toEqual(["gap"]);
    expect((await ledger.records()).items).toHaveLength(1);
    // Later entries continue after everything that was removed, so a reader's position stays good.
    const last = await ledger.store.last();
    await ledger.append([{ activity: edit(["src/after.ts"]) }]);
    expect((await entriesOf(ledger)).at(-1)?.position).toBe(last + 1);
  });

  it("leaves nothing behind when a commit is refused", async () => {
    const store = await openStore(kind);
    const ledger = await openTestLedger({ store });
    await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    const before = await visible(ledger);
    const other = await openTestLedger();
    await other.append([{ activity: edit(["src/b.ts"]) }]);
    const [event] = (await eventsOf(other)) as [LedgerEvent];
    await expect(store.commit({ generation: (await store.generation()) - 1, events: [event], meta: { note: "no" } })).rejects.toMatchObject({ code: "store-conflict" });
    // One bad event takes the rest of its batch with it.
    const [known] = (await eventsOf(ledger)) as [LedgerEvent];
    await expect(store.commit({ generation: await store.generation(), events: [event, known], meta: { note: "no" } })).rejects.toThrow();
    expect(await store.meta("note")).toBeUndefined();
    expect(await visible(ledger)).toEqual(before);
  });

  it("refers to every stored blob from an event", async () => {
    const ledger = await openTestLedger({ store: await openStore(kind) });
    await ledger.append([
      { activity: check("npm test", "failed"), output: "1 failed" },
      { activity: edit(["src/a.ts"]), patches: { "src/a.ts": "+same\n" } },
      { activity: edit(["src/b.ts"]), patches: { "src/b.ts": "+same\n" } },
    ]);
    const hashes = new Set<string>();
    await eachEvent(ledger.store, async (events) => {
      for (const event of events) for (const hash of eventBlobs(event.body)) hashes.add(hash);
    });
    const blobs = await ledger.store.blobs();
    expect(new Set(blobs.map((blob) => blob.hash))).toEqual(hashes);
    expect(blobs).toHaveLength(2);
    expect(blobs.every((blob) => blob.referenced)).toBe(true);
  });
});

describe.each(storeKinds.filter((kind) => kind !== "memory"))("durable %s store", (kind) => {
  it("reopens with the same history, index, and clock", async () => {
    const time = new TestTime();
    const file = path.join(await temporaryDirectory(), "nested", "ledger.db");
    const first = await openTestLedger({ store: await openStore(kind, file), now: time.now });
    await first.append([{ activity: edit(["src/a.ts"]), patches: { "src/a.ts": "+a\n" } }]);
    await first.addReceipt(receipt("Kept"));
    const before = await visible(first);
    await first.close();
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    // The computer's clock went back while Ledger was closed.
    time.advance(-3_600_000);
    const second = await openTestLedger({ store: await openStore(kind, file), now: time.now });
    expect(await visible(second)).toEqual(before);
    await second.addReceipt(receipt("Later"));
    expect((await second.records()).items.map((record) => record.label)).toEqual(["R2", "R1"]);
  });

  it("lets two processes write to one store", async () => {
    // Time stands still, so only the stored clock can order the two processes' events.
    const { now } = new TestTime();
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const one = await openTestLedger({ store: await openStore(kind, file), now });
    const two = await openTestLedger({ store: await openStore(kind, file), now });
    expect(two.replica).toBe(one.replica);
    await one.append([{ activity: edit(["src/one.ts"]) }]);
    await two.append([{ activity: edit(["src/two.ts"]) }]);
    await one.addReceipt(receipt("From one"));
    await two.addReceipt(receipt("From two"));
    expect((await two.records()).items.map((record) => record.label)).toEqual(["R2", "R1"]);
    expect((await two.activity()).items).toHaveLength(2);
  });

  it("removes erased text from the file itself", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.db");
    const ledger = await openTestLedger({ store: await openStore(kind, file) });
    await ledger.append([{ activity: edit(["src/zebra.ts"], agent, { summary: "Changed the unforgettable zebra" }) }]);
    await ledger.erase({ sessions: ["session-1"], reason: "Requested" });
    await ledger.close();
    expect((await readFile(file)).includes("unforgettable")).toBe(false);
  });
});

describe("the file store", () => {
  it("drops a half-written last line and refuses a damaged one", async () => {
    const file = path.join(await temporaryDirectory(), "ledger.jsonl");
    const ledger = await openTestLedger({ store: await openStore("file", file) });
    await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    await ledger.append([{ activity: edit(["src/b.ts"]) }]);
    await ledger.close();
    const complete = await readFile(file, "utf8");

    await writeFile(file, `${complete}0123456789abcdef {"events":[{"v":1`);
    const recovered = await openTestLedger({ store: await openStore("file", file) });
    expect((await recovered.activity()).items).toHaveLength(2);
    await recovered.append([{ activity: edit(["src/c.ts"]) }]);
    await recovered.close();
    const reopened = await openTestLedger({ store: await openStore("file", file) });
    expect((await reopened.activity()).items).toHaveLength(3);

    await writeFile(file, complete.replace("src/a.ts", "src/x.ts"));
    await expect(openStore("file", file)).rejects.toMatchObject({ code: "integrity-baseline-invalid" });
  });
});

describe.each(storeKinds)("the parts of a history on the %s store", (kind) => {
  it("add up to the same whatever order it was written in", async () => {
    const time = new TestTime();
    const store = await openStore(kind);
    const ledger = await openTestLedger({ store, now: time.now });
    for (let day = 0; day < 4; day += 1) {
      await ledger.append([{ activity: edit([`src/${day}.ts`], { ...agent, thread: `thread-${day}`, session: `session-${day}` }), patches: { [`src/${day}.ts`]: `+${day}\n` } }]);
      await ledger.addReceipt(receipt(`Work ${day}`, { origin: human }));
      time.advance(86_400_000);
    }
    await ledger.erase({ sessions: ["session-1"], reason: "Requested" });
    await maintainLedger(ledger, { activityDays: 3 });
    // Worked out again from the entries alone.
    const expected = new Map<string, string>();
    for (const { id, event } of await entriesOf(ledger)) {
      const part = entryPart(id, event);
      expected.set(part, sumText(addId(parseSum(expected.get(part) ?? sumText(emptySum)), id)));
      expect(await store.idsIn(part)).toContain(id);
      for (const name of event ? eventNames(event.body) : []) expect((await store.named(name)).map((item) => item.id)).toContain(id);
    }
    expect(Object.fromEntries([...(await store.parts())].map(([part, sum]) => [part, sumText(sum)]))).toEqual(Object.fromEntries(expected));
    expect([...expected.keys()].filter((part) => part.startsWith("d"))).toHaveLength(2);
    expect(await visible(await copyOf(ledger, { now: time.now }))).toEqual(await visible(ledger));
  });
});
