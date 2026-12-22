import { describe, expect, it } from "vitest";
import { applyPage, decodeCheckpoint, encodeCheckpoint, readPage } from "../../src/embedded/exchange.js";
import { hashEvent } from "../../src/embedded/identity.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import { MemoryLedgerStore } from "../../src/embedded/memoryStore.js";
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
import { agent, check, edit, human, openStore, openTestLedger, receipt, storeKinds, TestTime, visible } from "./support.js";

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32;
  };
}

/** Do one plausible thing, chosen at random, as this replica. */
async function act(ledger: Ledger, next: () => number, name: string): Promise<void> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const origin = { ...agent, computer: name, thread: `thread-${Math.floor(next() * 4)}` };
  const records = (await ledger.records({ limit: 500 })).items;
  const choice = next();
  if (choice < 0.35 || records.length < 2) {
    await ledger.append([
      { activity: edit([`src/${pick(["a", "b", "c"])}.ts`], origin, next() < 0.3 ? { key: `fact:${Math.floor(next() * 5)}` } : {}) },
    ]);
  } else if (choice < 0.5) {
    const target = pick(records);
    const type = pick(["supersedes", "reverts", "disputes", "partially-supersedes", "related"] as const);
    await ledger.addReceipt(receipt(`Work ${Math.floor(next() * 1000)}`, { origin, relations: [{ type, target: target.id }] }));
  } else if (choice < 0.6) {
    await ledger.addKnowledge({ type: "decision", title: `Decision ${Math.floor(next() * 1000)}`, body: [{ text: "Because", basis: "authored" }], origin });
  } else if (choice < 0.9) {
    const target = pick(records);
    const patch = {
      ...Object.fromEntries(target.conflicts.map((conflict) => [conflict.field, conflict.values[0]?.value])),
      ...(next() < 0.5 ? { title: `Title ${Math.floor(next() * 1000)}` } : { areas: [...new Set([...(target.fields.areas ?? []).slice(next() < 0.3 ? 1 : 0), pick(["x", "y", "z"])])] }),
    };
    await ledger.revise(target.id, patch, { origin });
  } else if (choice < 0.97) {
    await ledger.assess(pick(records).id, { status: pick(["confirmed", "disputed", "invalidated"]), reason: "Looked", origin: { ...human, computer: name } });
  } else {
    await ledger.erase({ threads: [origin.thread], reason: "Deleted" });
  }
}

describe("sync", () => {
  it.each([1, 2, 3, 4, 5, 6])("brings every computer to the same history, whatever the order (seed %i)", { timeout: 60_000 }, async (seed) => {
    const next = random(seed * 7919);
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const clients = await Promise.all(
      Array.from({ length: 3 }, (_, index) =>
        // Clocks disagree by up to a few minutes.
        openTestLedger({ now: () => time.now() + (index - 1) * 90_000, numbering: index === 2 }),
      ),
    );
    for (let step = 0; step < 90; step += 1) {
      time.advance(Math.floor(next() * 60_000));
      const index = Math.floor(next() * clients.length);
      const client = clients[index] as Ledger;
      if (next() < 0.8) await act(client, next, `computer-${index}`);
      else await syncLedger(client, localTransport(host), { maxEvents: 1 + Math.floor(next() * 6) });
    }
    for (let round = 0; round < 3; round += 1) for (const client of clients) await syncLedger(client, localTransport(host));
    const expected = await visible(host);
    for (const client of clients) expect(await visible(client)).toEqual(expected);
    // The incremental index equals one built from nothing.
    await host.rebuildIndex();
    expect(await visible(host)).toEqual(expected);
    // No label names two records.
    const labels = (await host.records({ limit: 500 })).items.map((record) => record.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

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
      async push(page) {
        const lost = next() < 0.3;
        if (lost && next() < 0.5) throw new Error("request lost");
        const result = await direct.push(page);
        if (next() < 0.3) await direct.push(page);
        if (lost) throw new Error("response lost");
        return result;
      },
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
    expect(again).toMatchObject({ pulled: 0, pushed: 0, gaps: [], rejected: [] });
  });

  it("reports history that was skipped instead of accepting it", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger();
    for (const name of ["a", "b", "c"]) await client.append([{ activity: edit([`src/${name}.ts`]) }]);
    const page = await readPage(client, { since: {} });
    const result = await applyPage(host, { ...page, events: page.events.filter((event) => event.seq !== 2) });
    expect(result).toMatchObject({ applied: 1, gaps: [{ replica: client.replica, expected: 2, received: 3 }] });
    expect((await applyPage(host, page)).vector).toEqual({ [client.replica]: 3 });
  });

  it("refuses altered events, foreign replicas, and other Ledgers", async () => {
    const host = await openTestLedger();
    const client = await openTestLedger();
    await client.append([{ activity: edit(["src/a.ts"]) }]);
    const page = await readPage(client, { since: {} });
    const [event] = page.events;
    const altered = { ...page, events: [{ ...event!, at: "2020-01-01T00:00:00.000Z" }] };
    expect((await applyPage(host, altered)).rejected[0]?.reason).toContain("does not match its hash");
    const server = createSyncHost(host);
    expect(await server.push(page, { replicas: ["rep_11111111111111111111111111"] })).toMatchObject({ applied: 0, rejected: [{ replica: client.replica }] });
    await expect(applyPage(host, { ...page, ledger: "led_11111111111111111111111111" })).rejects.toMatchObject({ code: "sync-incompatible" });
    await expect(applyPage(host, { ...page, protocol: 9 as 1 })).rejects.toMatchObject({ code: "sync-incompatible" });
    expect((await host.status()).vector).toEqual({});
  });

  it("keeps a wrong clock from pulling everyone into the future", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const broken = await openTestLedger({ now: () => Date.parse("2099-01-01T00:00:00Z") });
    await broken.append([{ activity: edit(["src/future.ts"]) }]);
    expect(await applyPage(host, await readPage(broken, { since: {} }))).toMatchObject({ applied: 1, skewed: 1 });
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

  it.each(storeKinds)("repairs a replica that was copied and used twice (%s)", async (kind) => {
    const host = await openTestLedger();
    const original = await openTestLedger({ store: await openStore(kind) });
    for (const name of ["a", "b", "c"]) await original.append([{ activity: edit([`src/${name}.ts`]) }]);
    await syncLedger(original, localTransport(host));

    // The copy starts from a backup taken after two events, then both keep working.
    const copyStore = new MemoryLedgerStore();
    await copyStore.commit({
      events: await original.store.events(original.replica, 0, 2),
      meta: { ledger: original.id, replica: original.replica, numbering: "on" },
    });
    const copy = await openTestLedger({ store: copyStore });
    const changed = await copy.addReceipt(receipt("Written by the copy"));
    await copy.revise(changed.id, { title: "Revised by the copy" }, { origin: agent });
    await original.append([{ activity: edit(["src/d.ts"]) }]);
    await syncLedger(original, localTransport(host));

    const report = await syncLedger(copy, localTransport(host));
    expect(report.renumbered).toMatchObject({ from: original.replica, events: 3 });
    expect(copy.replica).not.toBe(original.replica);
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
    const store = new MemoryLedgerStore();
    await store.commit({ events: await original.store.events(original.replica, 0, 1), meta: { ledger: original.id, replica: original.replica } });
    const restored = await openTestLedger({ store });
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
    await desktop.append([{ activity: edit(["src/late.ts"]) }]);
    await laptop.erase({ threads: ["thread-1"], reason: "Deleted" });
    await syncLedger(laptop, localTransport(host));
    await syncLedger(desktop, localTransport(host));
    await syncLedger(laptop, localTransport(host));
    for (const ledger of [host, laptop, desktop]) {
      expect((await ledger.records()).items).toEqual([]);
      expect((await ledger.activity()).items).toEqual([]);
    }
    expect((await desktop.status()).vector).toEqual((await host.status()).vector);
  });

  it("syncs through expired history and keeps unsent detail", async () => {
    const time = new TestTime();
    const host = await openTestLedger({ now: time.now });
    const client = await openTestLedger({ now: time.now });
    await client.append([{ activity: edit(["src/a.ts"]), patches: { "src/a.ts": "+a\n" } }, { activity: edit(["src/b.ts"]) }]);
    const { acknowledged } = await syncLedger(client, localTransport(host));
    await client.append([{ activity: edit(["src/c.ts"]), patches: { "src/c.ts": "+c\n" } }]);
    time.advance(400 * 86_400_000);
    expect(await maintainLedger(client, { activityDays: 1, detailDays: 1, acknowledged })).toMatchObject({ expiredActivity: 2 });
    await syncLedger(client, localTransport(host));
    // The host still has everything, including the patch that was never expired.
    expect((await host.activity()).items).toHaveLength(3);
    expect(await host.store.blobs()).toHaveLength(2);
    // A new computer that reads from the shortened copy is told what is missing.
    const newcomer = await openTestLedger({ now: time.now });
    await applyPage(newcomer, await readPage(client, { since: {} }));
    expect((await newcomer.status()).withheld).toEqual({ erased: 0, expired: 2 });
    expect((await newcomer.status()).vector).toEqual((await client.status()).vector);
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

  it("encodes a resumable checkpoint", async () => {
    const vector = { rep_00000000000000000000000000: 12 };
    expect(decodeCheckpoint(encodeCheckpoint(vector))).toEqual(vector);
    expect(() => decodeCheckpoint("bm9wZQ")).toThrow("Invalid Ledger checkpoint");
  });

  it("bounds a page by size but always makes progress", async () => {
    const ledger = await openTestLedger();
    const big = "x".repeat(50_000);
    for (let index = 0; index < 4; index += 1) {
      await ledger.append([{ activity: edit([`src/${index}.ts`]), patches: { [`src/${index}.ts`]: `${index}${big}` } }]);
    }
    const page = await readPage(ledger, { since: {}, maxBytes: 10 });
    expect(page).toMatchObject({ more: true, events: [expect.objectContaining({ seq: 1 })] });
    expect(page.blobs).toHaveLength(1);
    const { hash, ...rest } = page.events[0]!;
    expect(hashEvent(rest)).toBe(hash);
  });
});
