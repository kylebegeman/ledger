import { describe, expect, it } from "vitest";
import type { Ledger } from "../../src/embedded/ledger.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { exportBundle, importBundle, localTransport, syncLedger, type LedgerSyncReport, type SyncOptions } from "../../src/embedded/synchronize.js";
import { cleanUp, copyOf, digest, edit, eventsOf, openStore, openTestLedger, random, receipt, storeKinds, visible } from "./support.js";

interface Coverage {
  records: number;
  conflicts: number;
  erased: number;
  expired: number;
  compared: number;
  bundled: number;
  busy: number;
  restored: number;
  crashed: number;
  sharedNumbers: number;
  readonly statuses: Set<string>;
}

/**
 * Several computers work, sync in small pages with one of two hosts, erase
 * conversations, crash, get cloned, and read old bundles, and hosts are
 * replaced by their backups, in an order the seed decides. The second host is a
 * client of the first. Whatever happened, they must end up showing the same
 * history, keep everything any of them still held, and agree with an index
 * built from nothing.
 */
async function simulate(seed: number, coverage: Coverage): Promise<void> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  let time = Date.parse("2026-12-01T00:00:00Z");
  const now = (): number => time;
  let host = await openTestLedger({ store: await openStore(pick(storeKinds)), now });
  let branch = await openTestLedger({ store: await openStore(pick(storeKinds)), now, numbering: false });
  const backups: { readonly of: "host" | "branch"; readonly ledger: Ledger }[] = [];
  const bundles: Uint8Array[] = [];
  const clients: Ledger[] = [];
  for (let index = 0; index < 4; index += 1) {
    const skew = (index - 1) * 90_000;
    clients.push(await openTestLedger({ now: () => time + skew, numbering: index > 1 }));
  }
  const expiring = seed % 3 === 0;
  /** Every event a host stored, or was too late to be kept there. Only these may expire on a client that has a host. */
  const delivered = new Set<string>();
  const ids = async (ledger: Ledger): Promise<readonly string[]> => (await eventsOf(ledger)).map((event) => event.id);
  /** Sync, sometimes while another computer writes to the same host in between. The two must agree right after. */
  const exchange = async (ledger: Ledger, target: Ledger, options?: SyncOptions): Promise<LedgerSyncReport> => {
    const direct = localTransport(target);
    let intrusions = options && next() < 0.2 ? 2 : 0;
    const intrude = async (): Promise<void> => {
      if (intrusions === 0 || next() < 0.5) return;
      intrusions -= 1;
      const other = await openTestLedger({ now });
      await other.append([{ activity: edit(["src/busy.ts"], { actor: { kind: "agent" }, thread: "busy", session: "busy" }) }]);
      await syncLedger(other, localTransport(target));
      coverage.busy += 1;
    };
    const report = await syncLedger(
      ledger,
      {
        pull: async (request) => {
          await intrude();
          const answer = await direct.pull(request);
          for (const { id } of answer.events) delivered.add(id);
          return answer;
        },
        push: async (request) => {
          await intrude();
          const answer = await direct.push(request);
          for (const { id } of request.events) delivered.add(id);
          return answer;
        },
        compare: (request) => ((coverage.compared += 1), direct.compare(request)),
      },
      options,
    );
    expect(report.complete).toBe(true);
    const horizon = [await target.horizon(), await ledger.horizon()].sort().at(-1);
    // A client that hands out numbers itself does so right after a sync.
    if (!ledger.numbering) expect(await digest(ledger, horizon)).toBe(await digest(target, horizon));
    for (const id of await ids(target)) delivered.add(id);
    const kept = await target.horizon();
    for (const { id, clock } of await eventsOf(ledger)) if (clock < kept) delivered.add(id);
    return report;
  };

  const step = async (ledger: Ledger): Promise<void> => {
    const thread = `thread-${Math.floor(next() * 5)}`;
    const origin = { actor: { kind: "agent" as const }, thread, session: `session-${thread}` };
    const records = (await ledger.records({ limit: 500 })).items;
    const choice = next();
    if (choice < 0.2) {
      const target = ledger === host ? undefined : ledger === branch || next() < 0.6 ? host : branch;
      if (target) await exchange(ledger, target, { maxEvents: 1 + Math.floor(next() * 5) });
    } else if (records.length < 2) {
      await ledger.addReceipt(receipt("First work", { origin }));
    } else if (choice < 0.4) {
      await ledger.append([{ activity: edit([`src/${pick(["a", "b", "c"])}.ts`], origin, next() < 0.3 ? { key: `fact:${Math.floor(next() * 5)}` } : {}) }]);
    } else if (choice < 0.6) {
      const type = pick(["supersedes", "reverts", "disputes", "invalidates", "partially-supersedes"] as const);
      await ledger.addReceipt(receipt(`Work ${Math.floor(next() * 1_000)}`, { origin, relations: [{ type, target: pick(records).id }] }));
    } else if (choice < 0.8) {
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
    } else if (choice < 0.86) {
      const status = pick(["confirmed", "disputed", "invalidated", "superseded"] as const);
      await ledger.assess(pick(records).id, { status, reason: "Looked", origin: { ...origin, actor: { kind: "human" } } });
    } else if (choice < 0.89) {
      await ledger.erase({ threads: [thread], reason: "Deleted" });
    } else if (choice < 0.94) {
      if (!expiring) return;
      const before = await ids(ledger);
      coverage.expired += (await maintainLedger(ledger, { activityDays: next() / 50, keepUnsent: ledger !== host })).expiredActivity;
      const after = new Set(await ids(ledger));
      if (ledger !== host) expect(before.filter((id) => !after.has(id) && !delivered.has(id))).toEqual([]);
    } else if (choice < 0.96) {
      clients.push(await copyOf(ledger, { now }));
    } else if (choice < 0.965) {
      const newcomer = await openTestLedger({ now });
      await importBundle(newcomer, await exportBundle(ledger));
      clients.push(newcomer);
    } else if (choice < 0.98) {
      // A bundle can be older than an erasure, a restore, or both.
      if (bundles.length > 0 && next() < 0.5) {
        await importBundle(ledger, pick(bundles));
        coverage.bundled += 1;
      } else {
        bundles.push(await exportBundle(ledger));
      }
    } else if (choice < 0.99 || backups.length === 0) {
      const of = next() < 0.7 ? "host" : "branch";
      backups.push({ of, ledger: await copyOf(of === "host" ? host : branch, { now, ...(next() < 0.5 ? { store: await openStore(pick(storeKinds)) } : {}) }) });
    } else {
      const { of, ledger: restored } = backups.splice(Math.floor(next() * backups.length), 1)[0]!;
      if (of === "host") host = restored;
      else branch = restored;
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
    await step(next() < 0.05 ? pick([host, branch]) : pick(clients)).catch((error: unknown) => expect(error).toMatchObject({ code: "history-erased" }));
  }
  const everyone = [branch, ...clients];
  const held = new Set((await Promise.all([host, ...everyone].map(async (ledger) => ids(ledger)))).flat());
  for (let round = 0; round < 3; round += 1) {
    for (const client of everyone) {
      const report = await exchange(client, host);
      if (round === 2) expect(report).toMatchObject({ pulled: 0, pushed: 0 });
    }
  }
  const expected = await visible(host);
  for (const client of everyone) {
    const shown = await visible(client);
    // Expiry is each computer's own choice, and never touches records.
    if (!expiring) expect(shown).toEqual(expected);
    expect(shown.records).toEqual(expected.records);
    expect((await eventsOf(client)).filter((event) => client.erasures.matches(event))).toEqual([]);
  }
  for (const ledger of [host, pick(clients)]) {
    const shown = await visible(ledger);
    await ledger.rebuildIndex();
    expect(await visible(ledger)).toEqual(shown);
  }
  if (!expiring) {
    const known = await host.store.known([...held]);
    expect([...held].filter((id) => !known.has(id))).toEqual([]);
  }
  const records = (await host.records({ limit: 500 })).items;
  const labels = records.map((record) => record.label);
  expect(new Set(labels).size).toBe(labels.length);

  const { stats, conflicts } = await host.status();
  coverage.records += records.length;
  coverage.conflicts += conflicts;
  coverage.erased += stats.erased;
  coverage.sharedNumbers += labels.filter((label) => label.includes("-")).length;
  for (const record of records) coverage.statuses.add(record.truth.status);
}

/** `LEDGER_SEEDS=1000-2000` runs a longer search after a change to sync. */
const [from = 1, to = 48] = (process.env.LEDGER_SEEDS ?? "").split("-").filter(Boolean).map(Number);

describe("computers that sync", () => {
  it("show the same history whatever happened to them", { timeout: 120_000 + (to - from) * 3_000 }, async () => {
    const coverage: Coverage = { records: 0, conflicts: 0, erased: 0, expired: 0, compared: 0, bundled: 0, busy: 0, restored: 0, crashed: 0, sharedNumbers: 0, statuses: new Set() };
    for (let seed = from; seed <= to; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
      await cleanUp();
    }
    if (process.env.LEDGER_SEEDS) return void console.log(coverage);
    // An earlier version of this test never created a record and passed. These keep it honest.
    expect(coverage.records).toBeGreaterThan(300);
    expect(coverage.conflicts).toBeGreaterThan(5);
    expect(coverage.erased).toBeGreaterThan(500);
    expect(coverage.expired).toBeGreaterThan(50);
    expect(coverage.compared).toBeGreaterThan(20);
    expect(coverage.bundled).toBeGreaterThan(10);
    expect(coverage.restored).toBeGreaterThan(5);
    expect(coverage.crashed).toBeGreaterThan(20);
    expect(coverage.sharedNumbers).toBeGreaterThan(50);
    expect(coverage.statuses.size).toBe(7);
  });
});
