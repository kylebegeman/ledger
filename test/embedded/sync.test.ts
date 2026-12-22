import { describe, expect, it } from "vitest";
import { applyPage, readPage } from "../../src/embedded/exchange.js";
import { eventId } from "../../src/embedded/identity.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import {
  createSyncHost,
  exportBundle,
  importBundle,
  joinLedger,
  localTransport,
  syncLedger,
  type LedgerSyncTransport,
} from "../../src/embedded/synchronize.js";
import { agent, check, copyOf, digest, edit, eventsOf, human, openStore, openTestLedger, random, receipt, storeKinds, TestTime, visible } from "./support.js";

describe("sync", () => {
  it("survives a connection that drops, repeats, and delays messages", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    for (let index = 0; index < 40; index += 1) await client.append([{ activity: edit([`src/${index}.ts`]) }]);
    const next = random(42);
    const direct = localTransport(host);
    const flaky: LedgerSyncTransport = {
      async pull(request) {
        if (next() < 0.4) throw new Error("offline");
        return direct.pull(request);
      },
      async push(request) {
        const lost = next() < 0.3;
        if (lost && next() < 0.5) throw new Error("request lost");
        const result = await direct.push(request);
        if (next() < 0.3) await direct.push(request);
        if (lost) throw new Error("response lost");
        return result;
      },
      compare: (request) => direct.compare(request),
    };
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        await syncLedger(client, flaky, { maxEvents: 3 });
        break;
      } catch (error) {
        expect(String(error)).toMatch(/offline|lost/);
      }
    }
    expect(await visible(host)).toEqual(await visible(client));
    const again = await syncLedger(client, direct);
    expect(again).toMatchObject({ pulled: 0, pushed: 0, complete: true });
  });

  it("notices what went missing on the way, and sends it again", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger({ numbering: false });
    for (const name of ["a", "b", "c"]) await client.append([{ activity: edit([`src/${name}.ts`]) }]);
    const direct = localTransport(host);
    let pushes = 0;
    // The host says it has everything, and lost one event.
    const report = await syncLedger(client, {
      ...direct,
      push: (request) => direct.push((pushes += 1) === 1 ? { ...request, events: request.events.slice(1) } : request),
    });
    expect(report).toMatchObject({ complete: true, pushed: 3 });
    expect(pushes).toBe(2);
    expect(await visible(host)).toEqual(await visible(client));
  });

  it("refuses altered events and other Ledgers, and keeps the rest of a page", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger();
    await client.append([{ activity: edit(["src/a.ts"]) }, { activity: edit(["src/b.ts"]) }]);
    const page = await readPage(client);
    const [event, other] = page.events;
    const altered = { ...page, events: [{ ...event!, at: "2020-01-01T00:00:00.000Z" }, { ...other!, extra: true }, other!, null] as never };
    const result = await applyPage(host, altered);
    expect(result).toMatchObject({ applied: 1, rejected: [{ event: event!.id }, { event: other!.id }, { event: "unknown" }] });
    expect(result.rejected[0]?.reason).toContain("does not match its id");
    await expect(applyPage(host, { ...page, ledger: "led_11111111111111111111111111" })).rejects.toMatchObject({ code: "sync-incompatible" });
    await expect(applyPage(host, { ...page, protocol: 9 as 1 })).rejects.toMatchObject({ code: "sync-incompatible" });
    expect(await eventsOf(host)).toEqual([other]);
    // Every request says which protocol it speaks, so a later one can tell clients apart.
    const server = createSyncHost(host);
    const request = { protocol: 2 as 1, ledger: host.id, horizon: "" };
    for (const answer of [server.pull(request), server.push({ ...page, ...request }, {}), server.compare({ ...request, sums: {} })]) await expect(answer).rejects.toMatchObject({ code: "sync-incompatible" });
  });

  it("keeps a wrong clock from pulling everyone into the future", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const broken = await openTestLedger({ now: () => Date.parse("2099-01-01T00:00:00Z") });
    await broken.append([{ activity: edit(["src/future.ts"]) }]);
    expect(await applyPage(host, await readPage(broken))).toMatchObject({ applied: 1, skewed: 1 });
    await host.append([{ activity: edit(["src/now.ts"]) }]);
    const own = (await host.activity({ path: "src/now.ts" })).items[0];
    expect(own?.clock.startsWith(String(time.value).padStart(15, "0"))).toBe(true);
  });

  it("merges concurrent edits field by field and asks about real disagreements", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const laptop = await openTestLedger({ now: time.now, numbering: false });
    const desktop = await openTestLedger({ now: time.now, numbering: false });
    const { id } = await laptop.addReceipt(receipt("Draft title", { areas: ["api", "old"], why: [{ text: "Speed", basis: "authored" }] }));
    await syncLedger(laptop, localTransport(host));
    await syncLedger(desktop, localTransport(host));

    time.advance(1_000);
    await laptop.revise(id, { title: "Laptop title", areas: ["api", "web"] }, { origin: { ...human, computer: "laptop" } });
    time.advance(1_000);
    await desktop.revise(id, { title: "Desktop title", areas: ["api", "old", "docs"], request: "Make it fast" }, { origin: { ...human, computer: "desktop" } });
    for (let round = 0; round < 2; round += 1) {
      await syncLedger(laptop, localTransport(host));
      await syncLedger(desktop, localTransport(host));
    }
    const merged = await host.record(id);
    expect(merged?.fields).toMatchObject({ title: "Desktop title", request: "Make it fast" });
    expect(new Set(merged?.fields.areas)).toEqual(new Set(["api", "web", "docs"]));
    expect(merged?.conflicts.map((conflict) => [conflict.field, conflict.values.map((item) => item.value)])).toEqual([
      ["title", ["Desktop title", "Laptop title"]],
    ]);
    expect(await laptop.record(id)).toEqual(merged);

    // An unrelated edit must not settle the disagreement by accident.
    await expect(laptop.revise(id, { request: "Faster" }, { origin: human })).rejects.toMatchObject({ code: "record-conflict" });
    const settled = await laptop.revise(id, { title: "Laptop title" }, { origin: human });
    expect(settled).toMatchObject({ conflicts: [], heads: [expect.any(String)] });
    await syncLedger(laptop, localTransport(host));
    expect(await host.record(id)).toMatchObject({ conflicts: [], fields: { title: "Laptop title" }, label: "R1" });
  });

  it("knows what was already merged when two computers merged it separately", async () => {
    const time = new TestTime();
    const step = async <T>(work: Promise<T>): Promise<T> => {
      const result = await work;
      time.advance(1_000);
      return result;
    };
    const one = await openTestLedger({ now: time.now });
    const two = await openTestLedger({ now: time.now });
    const record = await step(one.addReceipt(receipt("Draft", { areas: ["first"] })));
    const exchange = async (): Promise<void> => {
      for (const [from, to] of [[one, two], [two, one]] as const) await applyPage(to, await readPage(from));
    };
    await exchange();
    await step(one.revise(record.id, { title: "Chosen", areas: ["second"] }, { origin: human }));
    await step(two.revise(record.id, { tags: ["tag"] }, { origin: agent }));
    await exchange();
    // Both go on from the same two revisions. Only one of them changes what the other had kept.
    await step(one.revise(record.id, { title: "Chosen again", areas: ["third"] }, { origin: human }));
    await step(two.revise(record.id, { why: [{ text: "Because", basis: "authored" }] }, { origin: agent }));
    await exchange();
    for (const ledger of [one, two]) {
      expect(await ledger.record(record.id)).toMatchObject({ conflicts: [], fields: { title: "Chosen again", areas: ["third"], tags: ["tag"], why: [{ text: "Because" }] } });
    }
  });

  it("keeps a link one person added while another removed a different one", async () => {
    const one = await openTestLedger();
    const two = await openTestLedger();
    const [record, first, second] = [await one.addReceipt(receipt("Work")), await one.addReceipt(receipt("First")), await one.addReceipt(receipt("Second"))];
    await one.revise(record.id, { relations: [{ type: "related", target: first.id }] }, { origin: human });
    await applyPage(two, await readPage(one));
    await one.revise(record.id, { relations: [] }, { origin: human });
    await two.update(record.id, async ({ fields }) => ({ relations: [...(fields.relations ?? []), { type: "fixes", target: second.id }] }), { origin: agent });
    await applyPage(one, await readPage(two));
    expect((await one.record(record.id))?.fields.relations).toEqual([{ type: "fixes", target: second.id }]);
  });

  it("shares settings, and lets the later of two concurrent choices win", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const laptop = await openTestLedger({ now: time.now, numbering: false });
    const desktop = await openTestLedger({ now: () => time.now() + 80 * 365 * 86_400_000, numbering: false });
    expect(await laptop.setting("capture")).toBeUndefined();
    await laptop.setSetting("capture", { exclude: ["private/**"] }, { origin: agent });
    await syncLedger(laptop, localTransport(host));
    // This computer's clock is wrong by decades. Its choice wins until someone who saw it changes it.
    await desktop.setSetting("capture", { exclude: [] }, { origin: human });
    await syncLedger(desktop, localTransport(host));
    await syncLedger(laptop, localTransport(host));
    expect(await laptop.setting("capture")).toEqual({ exclude: [] });
    await laptop.setSetting("capture", { exclude: ["notes/**"] }, { origin: human });
    await syncLedger(laptop, localTransport(host));
    await syncLedger(desktop, localTransport(host));
    for (const ledger of [host, laptop, desktop]) expect(await ledger.setting("capture")).toEqual({ exclude: ["notes/**"] });
    // An unchanged choice writes nothing, and erasing its conversation keeps it.
    const before = await digest(laptop);
    await laptop.setSetting("capture", { exclude: ["notes/**"] }, { origin: human });
    expect(await digest(laptop)).toEqual(before);
    await host.erase({ threads: ["thread-1"], reason: "Deleted" });
    expect(await host.setting("capture")).toEqual({ exclude: ["notes/**"] });
    await host.rebuildIndex();
    expect(await visible(host)).toMatchObject({ records: [] });
  });

  it("gives two offline receipts with one number different labels", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const one = await openTestLedger({ now: time.now });
    const two = await openTestLedger({ now: time.now });
    const first = await one.addReceipt(receipt("First"));
    time.advance(5);
    const second = await two.addReceipt(receipt("Second"));
    expect([first.label, second.label]).toEqual(["R1", "R1"]);
    await syncLedger(two, localTransport(host));
    await syncLedger(one, localTransport(host));
    expect((await host.record(first.id))?.label).toBe("R1");
    expect((await host.record(second.id))?.label).toBe(`R1-${second.id.slice(-4)}`);
    expect((await host.record("R1"))?.id).toBe(first.id);
    expect((await host.addReceipt(receipt("Third"))).label).toBe("R2");
  });

  it.each(storeKinds)("merges a computer that was copied and used twice (%s)", async (kind) => {
    const host = await openTestLedger();
    const original = await openTestLedger({ store: await openStore(kind) });
    for (const name of ["a", "b", "c"]) await original.append([{ activity: edit([`src/${name}.ts`]) }]);
    await syncLedger(original, localTransport(host));

    // The copy starts from a backup taken after two events, then both keep working.
    const copy = await copyOf(original, { upTo: 2 });
    const changed = await copy.addReceipt(receipt("Written by the copy"));
    await copy.revise(changed.id, { title: "Revised by the copy" }, { origin: agent });
    await original.append([{ activity: edit(["src/d.ts"]) }]);
    await syncLedger(original, localTransport(host));

    expect(await syncLedger(copy, localTransport(host))).toMatchObject({ complete: true, pulled: 2, pushed: 3 });
    await syncLedger(original, localTransport(host));
    expect(await visible(copy)).toEqual(await visible(host));
    expect(await visible(original)).toEqual(await visible(host));
    expect(await host.record(changed.id)).toMatchObject({ revisions: 2, conflicts: [], fields: { title: "Revised by the copy" } });
    expect((await host.activity()).items).toHaveLength(4);
  });

  it("gives a replica restored from an old backup its later history back", async () => {
    const host = await openTestLedger();
    const original = await openTestLedger();
    for (const name of ["a", "b", "c"]) await original.append([{ activity: edit([`src/${name}.ts`]) }]);
    await syncLedger(original, localTransport(host));
    const restored = await copyOf(original, { upTo: 1 });
    expect(await syncLedger(restored, localTransport(host))).toMatchObject({ pulled: 2, pushed: 0 });
    await restored.append([{ activity: edit(["src/d.ts"]) }]);
    expect(await syncLedger(restored, localTransport(host))).toMatchObject({ pushed: 1 });
    expect(await visible(restored)).toEqual(await visible(host));
  });

  it("carries an erasure to a computer that was offline, and drops its unsent copies", async () => {
    const host = await openTestLedger();
    const laptop = await openTestLedger();
    const desktop = await openTestLedger();
    const secret = await laptop.addReceipt(receipt("From the deleted conversation"));
    await syncLedger(laptop, localTransport(host));
    await syncLedger(desktop, localTransport(host));
    // The desktop edits it offline, from another conversation.
    await desktop.revise(secret.id, { title: "Still carries the deleted words" }, { origin: { ...agent, thread: "thread-9" } });
    await desktop.append([{ activity: edit(["src/late.ts"]) }, { activity: edit(["src/other.ts"], { ...agent, thread: "thread-9" }) }]);
    await laptop.erase({ threads: ["thread-1"], reason: "Deleted" });
    await syncLedger(laptop, localTransport(host));
    await syncLedger(desktop, localTransport(host));
    await syncLedger(laptop, localTransport(host));
    for (const ledger of [host, laptop, desktop]) {
      // Its later revision was written from the erased one, so it goes too. Unrelated work stays.
      expect((await ledger.records()).items).toEqual([]);
      expect((await ledger.activity()).items.map((item) => item.activity.origin.thread)).toEqual(["thread-9"]);
    }
    expect(await digest(desktop)).toEqual(await digest(host));
  });

  it("lets each computer keep activity for as long as it likes", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const client = await openTestLedger({ now: time.now, numbering: false });
    await client.append([{ activity: edit(["src/a.ts"]), patches: { "src/a.ts": "+a\n" } }, { activity: edit(["src/b.ts"]) }]);
    await client.addReceipt(receipt("Old work"));
    await syncLedger(client, localTransport(host));
    time.advance(1_000);
    await client.append([{ activity: edit(["src/c.ts"]), patches: { "src/c.ts": "+c\n" } }]);
    time.advance(400 * 86_400_000);
    // Everything is old, and only what the host has can go.
    expect(await maintainLedger(client, { activityDays: 1, detailDays: 1 })).toMatchObject({ expiredActivity: 2, droppedDetail: 1 });
    await syncLedger(client, localTransport(host));
    expect((await host.activity()).items).toHaveLength(3);
    expect(await host.store.blobs()).toHaveLength(2);
    expect(await maintainLedger(client, { activityDays: 1, detailDays: 1 })).toMatchObject({ expiredActivity: 1 });
    // The host still has it and does not send it back, and neither asks what the other has.
    const direct = localTransport(host);
    const compare = (): never => {
      throw new Error("They agree on what both keep");
    };
    expect(await syncLedger(client, { ...direct, compare })).toMatchObject({ complete: true, pulled: 0, pushed: 0 });
    // A new computer gets the activity from the host, and one with a bundle of the shortened copy gets the records.
    const newcomer = await openTestLedger({ now: time.now, numbering: false });
    expect(await syncLedger(newcomer, { ...direct, compare })).toMatchObject({ complete: true });
    expect((await newcomer.activity()).items).toHaveLength(3);
    const reader = await openTestLedger({ now: time.now });
    await importBundle(reader, await exportBundle(client));
    expect((await reader.records()).items).toHaveLength(1);
    expect((await reader.activity()).items).toHaveLength(0);
    // The other way round: the host keeps less, and is not sent what it would drop.
    await maintainLedger(host, { activityDays: 1 });
    expect(await syncLedger(newcomer, { ...direct, compare })).toMatchObject({ complete: true, pulled: 0, pushed: 0 });
    expect((await host.activity()).items).toHaveLength(0);
  });

  it("joins a local history to a shared one and sends all of it", async () => {
    const host = await openTestLedger();
    const local = await openTestLedger({ ledger: "led_11111111111111111111111111" });
    await local.addReceipt(receipt("Before linking"));
    const shared = await openTestLedger({ numbering: false });
    await shared.append([{ activity: edit(["src/a.ts"]) }]);
    expect(await joinLedger(shared, local)).toBe(2);
    await syncLedger(shared, localTransport(host));
    expect(await visible(host)).toEqual(await visible(shared));
    expect((await host.records()).items.map((record) => record.fields.title)).toEqual(["Before linking"]);
  });

  it("round-trips a bundle and rejects a damaged one", async () => {
    const ledger = await openTestLedger();
    await ledger.append([{ activity: check("npm test", "failed"), output: "1 failed" }]);
    await ledger.addReceipt(receipt("Bundled"));
    await ledger.erase({ sessions: ["none"], reason: "Nothing matches" });
    const bundle = await exportBundle(ledger);
    const copy = await openTestLedger();
    expect(await importBundle(copy, bundle)).toMatchObject({ ledger: ledger.id, events: 4 });
    expect(await visible(copy)).toEqual(await visible(ledger));
    expect(await copy.store.blobs()).toHaveLength(1);
    const damaged = Uint8Array.from(bundle);
    damaged[Math.floor(damaged.length / 2)]! ^= 0xff;
    await expect(importBundle(await openTestLedger(), damaged)).rejects.toMatchObject({ code: "invalid-argument" });
  });

  it("restores what it can read of a bundle, and names the rest", async () => {
    const ledger = await openTestLedger();
    await ledger.addReceipt(receipt("Before"));
    const [event] = await eventsOf(ledger);
    // An event that another version wrote and this one refuses.
    await ledger.transact(() => ledger.commit({ events: [{ ...event!, id: `evt_${"0".repeat(26)}` }] }));
    await ledger.addReceipt(receipt("After"));
    const copy = await openTestLedger();
    expect(await importBundle(copy, await exportBundle(ledger))).toMatchObject({ events: 4, rejected: [{ event: `evt_${"0".repeat(26)}` }] });
    expect((await copy.records()).items.map((record) => record.fields.title)).toEqual(["After", "Before"]);
  });

  it("bounds a page by size but always makes progress", async () => {
    const ledger = await openTestLedger();
    const big = "x".repeat(50_000);
    for (let index = 0; index < 4; index += 1) {
      await ledger.append([{ activity: edit([`src/${index}.ts`]), patches: { [`src/${index}.ts`]: `${index}${big}` } }]);
    }
    const page = await readPage(ledger, { maxBytes: 10 });
    expect(page).toMatchObject({ more: true, next: 1, events: [expect.anything()] });
    expect(page.blobs).toHaveLength(1);
    expect(eventId(page.events[0]!)).toBe(page.events[0]!.id);
    // A limit that is no number is not taken for no limit.
    expect(await readPage(ledger, { maxBytes: "all" as never, maxEvents: Number.NaN })).toMatchObject({ next: 4 });
    expect((await readPage(ledger, { after: page.next, maxEvents: 2 })).events).toHaveLength(2);
  });
});
