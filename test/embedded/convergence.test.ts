import { describe, expect, it } from "vitest";
import type { Ledger } from "../../src/embedded/ledger.js";
import { MemoryLedgerStore } from "../../src/embedded/memoryStore.js";
import type { LedgerEvent } from "../../src/embedded/model.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import { edit, openStore, openTestLedger, receipt, storeKinds, visible } from "./support.js";

/** Mulberry32: small, seeded, and evenly spread. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Coverage {
  records: number;
  conflicts: number;
  erased: number;
  expired: number;
  renumbered: number;
  sharedNumbers: number;
  readonly statuses: Set<string>;
}

async function clone(ledger: Ledger, now: () => number): Promise<Ledger | undefined> {
  if ((await ledger.store.withheld()).length > 0) return undefined;
  const store = new MemoryLedgerStore();
  const events: LedgerEvent[] = [];
  for (const replica of Object.keys(await ledger.store.heads())) events.push(...(await ledger.store.events(replica, 0, 100_000)));
  const meta = { ledger: ledger.id, replica: ledger.replica, "owned-replicas": JSON.stringify(ledger.ownedReplicas), numbering: "on" };
  await store.commit({ generation: 0, events, meta });
  return openTestLedger({ store, now });
}

/**
 * Several computers work, sync in small pages, erase conversations, and get
 * cloned, in an order the seed decides. Whatever happened, they must end up
 * showing the same history, and so must an index built from nothing.
 */
async function simulate(seed: number, coverage: Coverage): Promise<void> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  let time = Date.parse("2026-12-01T00:00:00Z");
  const host = await openTestLedger({ store: await openStore(pick(storeKinds)), now: () => time });
  const clients: Ledger[] = [];
  for (let index = 0; index < 4; index += 1) {
    const skew = (index - 1) * 90_000;
    clients.push(await openTestLedger({ now: () => time + skew, numbering: index > 1 }));
  }
  const expiring = seed % 3 === 0;

  const step = async (ledger: Ledger): Promise<void> => {
    const thread = `thread-${Math.floor(next() * 5)}`;
    const origin = { actor: { kind: "agent" as const }, thread, session: `session-${thread}` };
    const records = (await ledger.records({ limit: 500 })).items;
    const choice = next();
    if (choice < 0.2) {
      coverage.renumbered += (await syncLedger(ledger, localTransport(host), { maxEvents: 1 + Math.floor(next() * 5) })).renumbered.length;
    } else if (records.length < 2) {
      await ledger.addReceipt(receipt("First work", { origin }));
    } else if (choice < 0.4) {
      await ledger.append([{ activity: edit([`src/${pick(["a", "b", "c"])}.ts`], origin, next() < 0.3 ? { key: `fact:${Math.floor(next() * 5)}` } : {}) }]);
    } else if (choice < 0.6) {
      const type = pick(["supersedes", "reverts", "disputes", "invalidates", "partially-supersedes"] as const);
      await ledger.addReceipt(receipt(`Work ${Math.floor(next() * 1_000)}`, { origin, relations: [{ type, target: pick(records).id }] }));
    } else if (choice < 0.85) {
      const record = pick(records);
      const settled = Object.fromEntries(record.conflicts.map((conflict) => [conflict.field, conflict.values[0]?.value]));
      const change = next();
      const others = records.filter((other) => other.id !== record.id);
      const patch =
        change < 0.4
          ? { title: `Title ${Math.floor(next() * 1_000)}` }
          : change < 0.7
            ? { areas: [pick(["x", "y", "z"]), pick(["u", "v", "w"])] }
            : { relations: [...(record.fields.relations ?? []).slice(1), { type: pick(["reverts", "supersedes"] as const), target: pick(others).id }] };
      await ledger.revise(record.id, { ...settled, ...patch }, { origin });
    } else if (choice < 0.93) {
      const status = pick(["confirmed", "disputed", "invalidated", "superseded"] as const);
      await ledger.assess(pick(records).id, { status, reason: "Looked", origin: { ...origin, actor: { kind: "human" } } });
    } else if (choice < 0.95) {
      await ledger.erase({ threads: [thread], reason: "Deleted" });
    } else if (expiring) {
      await maintainLedger(ledger, { activityDays: 0.01, acknowledged: {} });
    } else if (choice < 0.97) {
      const copy = await clone(ledger, () => time);
      if (copy) clients.push(copy);
    }
  };
  for (let index = 0; index < 120; index += 1) {
    time += Math.floor(next() * 60_000);
    // Work in a conversation that was already erased is refused.
    await step(pick(clients)).catch((error: unknown) => expect(error).toMatchObject({ code: "history-erased" }));
  }
  for (let round = 0; round < 4; round += 1) {
    for (const client of clients) {
      const report = await syncLedger(client, localTransport(host));
      expect(report.complete).toBe(true);
      coverage.renumbered += report.renumbered.length;
    }
  }
  const expected = await visible(host);
  for (const client of clients) expect(await visible(client)).toEqual(expected);
  for (const ledger of [host, pick(clients)]) {
    await ledger.rebuildIndex();
    expect(await visible(ledger)).toEqual(expected);
  }
  const records = (await host.records({ limit: 500 })).items;
  const labels = records.map((record) => record.label);
  expect(new Set(labels).size).toBe(labels.length);

  const { withheld, conflicts } = await host.status();
  coverage.records += records.length;
  coverage.conflicts += conflicts;
  coverage.erased += withheld.erased;
  coverage.expired += withheld.expired;
  coverage.sharedNumbers += labels.filter((label) => label.includes("-")).length;
  for (const record of records) coverage.statuses.add(record.truth.status);
}

describe("computers that sync", () => {
  it("show the same history whatever happened to them", { timeout: 120_000 }, async () => {
    const coverage: Coverage = { records: 0, conflicts: 0, erased: 0, expired: 0, renumbered: 0, sharedNumbers: 0, statuses: new Set() };
    for (let seed = 1; seed <= 48; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
    }
    // An earlier version of this test never created a record and passed. These keep it honest.
    expect(coverage.records).toBeGreaterThan(300);
    expect(coverage.conflicts).toBeGreaterThan(5);
    expect(coverage.erased).toBeGreaterThan(500);
    expect(coverage.renumbered).toBeGreaterThan(15);
    expect(coverage.sharedNumbers).toBeGreaterThan(50);
    expect(coverage.statuses.size).toBe(7);
  });
});
