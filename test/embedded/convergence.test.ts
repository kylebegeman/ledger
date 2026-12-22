import { describe, expect, it } from "vitest";
import { eachEvent } from "../../src/embedded/indexing.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import type { LedgerVector } from "../../src/embedded/model.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import type { LedgerStore } from "../../src/embedded/store.js";
import { exportBundle, importBundle, localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import { cleanUp, copyOf, edit, openStore, openTestLedger, random, receipt, storeKinds, visible } from "./support.js";

interface Coverage {
  records: number;
  conflicts: number;
  erased: number;
  expired: number;
  moved: number;
  restored: number;
  crashed: number;
  sharedNumbers: number;
  readonly statuses: Set<string>;
}

async function eventIds(ledger: Ledger): Promise<readonly string[]> {
  const ids: string[] = [];
  await eachEvent(ledger.store, async (events) => {
    ids.push(...events.map((event) => event.id));
  });
  return ids;
}

/**
 * Several computers work, sync in small pages, erase conversations, crash, and
 * get cloned, and the host is replaced by its backup, in an order the seed
 * decides. Whatever happened, they must end up showing the same history, keep
 * everything any of them still held, and agree with an index built from nothing.
 */
async function simulate(seed: number, coverage: Coverage): Promise<void> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  let time = Date.parse("2026-12-01T00:00:00Z");
  const now = (): number => time;
  let host = await openTestLedger({ store: await openStore(pick(storeKinds)), now });
  let backup: Ledger | undefined;
  const clients: Ledger[] = [];
  for (let index = 0; index < 4; index += 1) {
    const skew = (index - 1) * 90_000;
    clients.push(await openTestLedger({ now: () => time + skew, numbering: index > 1 }));
  }
  const expiring = seed % 3 === 0;
  const acknowledged = new Map<LedgerStore, LedgerVector>();

  const step = async (ledger: Ledger): Promise<void> => {
    const thread = `thread-${Math.floor(next() * 5)}`;
    const origin = { actor: { kind: "agent" as const }, thread, session: `session-${thread}` };
    const records = (await ledger.records({ limit: 500 })).items;
    const choice = next();
    if (choice < 0.2) {
      const report = await syncLedger(ledger, localTransport(host), { maxEvents: 1 + Math.floor(next() * 5) });
      expect(report.complete).toBe(true);
      acknowledged.set(ledger.store, report.acknowledged);
      coverage.moved += report.moved.length;
    } else if (records.length < 2) {
      await ledger.addReceipt(receipt("First work", { origin }));
    } else if (choice < 0.4) {
      await ledger.append([{ activity: edit([`src/${pick(["a", "b", "c"])}.ts`], origin, next() < 0.3 ? { key: `fact:${Math.floor(next() * 5)}` } : {}) }]);
    } else if (choice < 0.6) {
      const type = pick(["supersedes", "reverts", "disputes", "invalidates", "partially-supersedes"] as const);
      await ledger.addReceipt(receipt(`Work ${Math.floor(next() * 1_000)}`, { origin, relations: [{ type, target: pick(records).id }] }));
    } else if (choice < 0.83) {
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
    } else if (choice < 0.9) {
      const status = pick(["confirmed", "disputed", "invalidated", "superseded"] as const);
      await ledger.assess(pick(records).id, { status, reason: "Looked", origin: { ...origin, actor: { kind: "human" } } });
    } else if (choice < 0.92) {
      await ledger.erase({ threads: [thread], reason: "Deleted" });
    } else if (choice < 0.94) {
      if (expiring) coverage.expired += (await maintainLedger(ledger, { activityDays: 0.01, acknowledged: acknowledged.get(ledger.store) ?? {} })).expiredActivity;
    } else if (choice < 0.96) {
      clients.push(await copyOf(ledger, { now }));
    } else if (choice < 0.97) {
      const newcomer = await openTestLedger({ now });
      await importBundle(newcomer, await exportBundle(ledger));
      clients.push(newcomer);
    } else if (choice < 0.985 || !backup) {
      backup = await copyOf(host, { now, store: await openStore(pick(storeKinds)) });
    } else {
      host = backup;
      backup = undefined;
      coverage.restored += 1;
    }
  };
  /** Stop a process after one of its commits, and start it again from what it stored. */
  const crash = async (position: number): Promise<void> => {
    const ledger = clients[position] as Ledger;
    const { store } = ledger;
    const commit = store.commit.bind(store);
    let left = Math.floor(next() * 4);
    store.commit = async (batch) => {
      if (left <= 0) throw new Error("killed");
      left -= 1;
      const generation = await commit(batch);
      if (left === 0) throw new Error("killed");
      return generation;
    };
    await step(ledger).catch((error: unknown) => {
      if (!String(error).includes("killed") && !String(error).includes("erased")) throw error;
      coverage.crashed += 1;
    });
    store.commit = commit;
    clients[position] = await openTestLedger({ store, now });
  };

  for (let index = 0; index < 120; index += 1) {
    time += Math.floor(next() * 60_000);
    if (next() < 0.05) {
      await crash(Math.floor(next() * clients.length));
      continue;
    }
    // Now and then the host does work of its own. Work in a conversation that was already erased is refused.
    await step(next() < 0.05 ? host : pick(clients)).catch((error: unknown) => expect(error).toMatchObject({ code: "history-erased" }));
  }
  const held = new Set((await Promise.all([host, ...clients].map(eventIds))).flat());
  for (let round = 0; round < 3; round += 1) {
    for (const client of clients) {
      const report = await syncLedger(client, localTransport(host));
      expect(report.complete).toBe(true);
      if (round === 2) expect(report).toMatchObject({ pulled: 0, pushed: 0, moved: [] });
      coverage.moved += report.moved.length;
    }
  }
  const expected = await visible(host);
  for (const client of clients) {
    const shown = await visible(client);
    // Expiry is each computer's own choice, and never touches records.
    if (expiring) expect([shown.records, shown.vector]).toEqual([expected.records, expected.vector]);
    else expect(shown).toEqual(expected);
  }
  for (const ledger of [host, pick(clients)]) {
    const shown = await visible(ledger);
    await ledger.rebuildIndex();
    expect(await visible(ledger)).toEqual(shown);
  }
  if (!expiring) {
    const kept = new Set([...(await eventIds(host)), ...(await host.store.erased([...held]))]);
    expect([...held].filter((id) => !kept.has(id))).toEqual([]);
  }
  const records = (await host.records({ limit: 500 })).items;
  const labels = records.map((record) => record.label);
  expect(new Set(labels).size).toBe(labels.length);

  const { withheld, conflicts } = await host.status();
  coverage.records += records.length;
  coverage.conflicts += conflicts;
  coverage.erased += withheld.erased;
  coverage.sharedNumbers += labels.filter((label) => label.includes("-")).length;
  for (const record of records) coverage.statuses.add(record.truth.status);
}

/** `LEDGER_SEEDS=1000-2000` runs a longer search after a change to sync. */
const [from = 1, to = 48] = (process.env.LEDGER_SEEDS ?? "").split("-").filter(Boolean).map(Number);

describe("computers that sync", () => {
  it("show the same history whatever happened to them", { timeout: 120_000 + (to - from) * 3_000 }, async () => {
    const coverage: Coverage = { records: 0, conflicts: 0, erased: 0, expired: 0, moved: 0, restored: 0, crashed: 0, sharedNumbers: 0, statuses: new Set() };
    for (let seed = from; seed <= to; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
      await cleanUp();
    }
    if (process.env.LEDGER_SEEDS) return;
    // An earlier version of this test never created a record and passed. These keep it honest.
    expect(coverage.records).toBeGreaterThan(300);
    expect(coverage.conflicts).toBeGreaterThan(5);
    expect(coverage.erased).toBeGreaterThan(500);
    expect(coverage.expired).toBeGreaterThan(50);
    expect(coverage.moved).toBeGreaterThan(50);
    expect(coverage.restored).toBeGreaterThan(5);
    expect(coverage.crashed).toBeGreaterThan(20);
    expect(coverage.sharedNumbers).toBeGreaterThan(50);
    expect(coverage.statuses.size).toBe(7);
  });
});
