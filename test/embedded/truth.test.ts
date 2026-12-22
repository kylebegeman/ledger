import { describe, expect, it } from "vitest";
import { applyPage } from "../../src/embedded/exchange.js";
import { createId, eventId, stableId } from "../../src/embedded/identity.js";
import type { LedgerEvent, LedgerEventBody, LedgerRelation } from "../../src/embedded/model.js";
import { agent, cleanUp, human, openStore, openTestLedger, random, sharedLedger, storeKinds, visible } from "./support.js";

interface Coverage {
  circular: number;
  void: number;
  freed: number;
  unspread: number;
}

/**
 * A few records judge each other at random, also in circles, and their events
 * arrive in any order. After every page the index must be the one that would be
 * built from nothing, although only what a page changes is worked out again.
 */
async function simulate(seed: number, coverage: Coverage): Promise<void> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const records = Array.from({ length: 3 + Math.floor(next() * 5) }, (_, index) => stableId("rcp", [String(index)]));
  const events: LedgerEvent[] = [];
  const revisions = new Map<string, string[]>();
  const declared = new Map<string, readonly LedgerRelation[]>();
  const add = (body: LedgerEventBody): string => {
    const wall = 1_760_000_000_000 + Math.floor(next() * 50);
    const content = { v: 1 as const, clock: `${String(wall).padStart(15, "0")}-0000-${createId("rep").slice(4)}`, at: new Date(wall).toISOString(), body };
    const event = { ...content, id: eventId(content) };
    events.push(event);
    return event.id;
  };
  const answers = (): { readonly answers?: readonly string[] } => (events.length > 0 && next() < 0.3 ? { answers: [pick(events).id] } : {});
  for (let index = 0; index < 30; index += 1) {
    const record = pick(records);
    if (next() < 0.3) {
      add({ kind: "assessment", assessment: { target: record, status: pick(["reverted", "invalidated", "confirmed", "disputed"] as const), reason: `Reason ${index}`, origin: human, ...answers() } });
      continue;
    }
    const known = revisions.get(record) ?? [];
    // An edit usually keeps the relations that were there.
    const kept = next() < 0.5 ? declared.get(record) : undefined;
    const relations = kept ?? Array.from({ length: Math.floor(next() * 3) }, () => ({ type: pick(["reverts", "supersedes", "invalidates", "disputes", "related"] as const), target: pick(records), ...(next() < 0.3 ? { note: `Note ${index}` } : {}) }));
    declared.set(record, relations);
    const id = add({
      kind: "receipt", record, parents: known.length > 0 && next() < 0.8 ? [pick(known)] : [],
      fields: { title: `Title ${Math.floor(next() * 3)}`, outcome: "completed", origin: pick([agent, human]), relations }, ...answers(),
    });
    revisions.set(record, [...known, id]);
  }
  const ledger = await openTestLedger({ store: await openStore(pick(storeKinds)) });
  const waiting = events.map((event) => ({ event, order: next() })).sort((left, right) => left.order - right.order).map(({ event }) => event);
  const arrived: string[] = [];
  while (waiting.length > 0) {
    const page = waiting.splice(0, 1 + Math.floor(next() * 4));
    const erased = arrived.length > 0 && next() < 0.15 ? [pick(arrived)] : [];
    arrived.push(...page.map((event) => event.id));
    const before = new Map((await ledger.records()).items.map((record) => [record.id, record.truth]));
    let indexed = 0;
    const stop = ledger.subscribe((notice) => (indexed = notice.records.length));
    await applyPage(ledger, { protocol: 1, ledger: sharedLedger, events: page, erased, blobs: [] });
    stop();
    const shown = await visible(ledger);
    await ledger.rebuildIndex();
    expect(await visible(ledger)).toEqual(shown);
    const after = (await ledger.records()).items;
    if (after.length > indexed) coverage.unspread += 1;
    for (const { id, truth } of after) {
      if (truth.circular) coverage.circular += 1;
      if (["reverted", "invalidated"].includes(truth.status)) coverage.void += 1;
      if (["reverted", "invalidated"].includes(before.get(id)?.status ?? "") && !["reverted", "invalidated"].includes(truth.status)) coverage.freed += 1;
    }
  }
}

/** `TRUTH_SEEDS=1000-2000` runs a longer search after a change to how records judge each other. */
const [from = 1, to = 60] = (process.env.TRUTH_SEEDS ?? "").split("-").filter(Boolean).map(Number);

describe("records that judge each other", () => {
  it("are shown the same however their events arrived", { timeout: 60_000 + (to - from) * 1_000 }, async () => {
    const coverage: Coverage = { circular: 0, void: 0, freed: 0, unspread: 0 };
    for (let seed = from; seed <= to; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
      await cleanUp();
    }
    if (process.env.TRUTH_SEEDS) return void console.log(coverage);
    expect(coverage.circular).toBeGreaterThan(200);
    expect(coverage.void).toBeGreaterThan(500);
    expect(coverage.freed).toBeGreaterThan(50);
    expect(coverage.unspread).toBeGreaterThan(300);
  });
});
