import { stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { eventBlobs, mergeRanges, rangeLink, sliceRange } from "../../src/embedded/store.js";
import { shortHashLength, type LedgerWithheldRange } from "../../src/embedded/model.js";
import { linkAfter } from "../../src/embedded/identity.js";
import { eachEvent } from "../../src/embedded/indexing.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import {
  agent,
  check,
  edit,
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
    expect(await ledger.status()).toMatchObject({ withheld: { erased: 3, expired: 0 } });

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

    const held = await maintainLedger(ledger, { activityDays: 30, detailDays: 7, acknowledged: { [ledger.replica]: 2 } });
    // Only the two events the host confirmed can go, with their patches.
    expect(held).toMatchObject({ expiredActivity: 2, droppedDetail: 2 });
    expect(await ledger.store.blobs()).toHaveLength(4);
    const report = await maintainLedger(ledger, { activityDays: 30, detailDays: 7 });
    expect(report).toMatchObject({ expiredActivity: 3, overBudget: false });
    expect((await ledger.activity()).items.map((item) => item.activity.type)).toEqual(["edit", "gap"]);
    expect((await ledger.records()).items.map((record) => record.id)).toEqual([kept.id]);
    expect((await ledger.store.blobs()).length).toBe(1);

    const squeezed = await maintainLedger(ledger, { maxBytes: 1 });
    expect(squeezed.overBudget).toBe(true);
    expect((await ledger.activity()).items.map((item) => item.activity.type)).toEqual(["gap"]);
    expect((await ledger.records()).items).toHaveLength(1);
    // Later events continue the numbering after everything that was removed.
    await ledger.append([{ activity: edit(["src/after.ts"]) }]);
    expect((await ledger.status()).vector).toEqual({ [ledger.replica]: 10 });
  });

  it("leaves nothing behind when a commit is refused", async () => {
    const store = await openStore(kind);
    const ledger = await openTestLedger({ store });
    await ledger.append([{ activity: edit(["src/a.ts"]) }]);
    const before = await visible(ledger);
    const [event] = await store.events(ledger.replica, 0, 1);
    await expect(
      store.commit({ generation: (await store.generation()) - 1, events: [{ ...event!, seq: 8 }], meta: { note: "no" } }),
    ).rejects.toMatchObject({ code: "store-conflict" });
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

describe("withheld ranges", () => {
  const replica = "rep_00000000000000000000000000";
  const hash = (seq: number): string => String(seq).padStart(shortHashLength, "0");
  /** Link of each place, worked out once. */
  const links = [""];
  for (let seq = 1; seq <= 2_500; seq += 1) links.push(linkAfter(links[seq - 1], hash(seq)));
  const range = (first: number, last: number, reason: "erased" | "expired"): LedgerWithheldRange => {
    const places = Array.from({ length: last - first + 1 }, (_, index) => first + index);
    return {
      replica, first, last, reason, from: links[first - 1]!, hashes: places.map(hash).join(""),
      ...(reason === "erased" ? { ids: places.map((seq) => `evt_${String(seq).padStart(26, "0")}`) } : {}),
    };
  };

  it("never overlap, and an erasure wins", () => {
    expect(mergeRanges([range(1, 20, "expired"), range(5, 10, "erased"), range(7, 8, "erased"), range(21, 21, "expired")])).toEqual([
      range(1, 4, "expired"),
      range(5, 10, "erased"),
      range(11, 21, "expired"),
    ]);
  });

  it("split into bounded rows that keep every event's hash", () => {
    const rows = mergeRanges(Array.from({ length: 2_500 }, (_, index) => range(index + 1, index + 1, "erased")));
    expect(rows).toEqual([range(1, 1_000, "erased"), range(1_001, 2_000, "erased"), range(2_001, 2_500, "erased")]);
    expect(rangeLink(rows[2]!, 2_500)).toBe(links[2_500]);
    expect(sliceRange(rows[1]!, 1_500, 1_600)).toEqual(range(1_500, 1_600, "erased"));
  });
});
