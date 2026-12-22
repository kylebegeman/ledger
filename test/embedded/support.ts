import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { openFileStore } from "../../src/embedded/fileStore.js";
import { digestOf, partSums } from "../../src/embedded/exchange.js";
import { openLedger, type Ledger, type OpenLedgerOptions } from "../../src/embedded/ledger.js";
import { MemoryLedgerStore } from "../../src/embedded/memoryStore.js";
import type { LedgerActivity, LedgerEvent, LedgerOrigin, LedgerReceiptFields } from "../../src/embedded/model.js";
import { openSqliteStore } from "../../src/embedded/sqliteStore.js";
import type { LedgerEntry, LedgerStore } from "../../src/embedded/store.js";

const cleanups: (() => Promise<void>)[] = [];

/** Close and remove everything opened so far. */
export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

afterEach(cleanUp);

export async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ledger-embedded-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export const hasSqlite = (() => {
  try {
    return Boolean(process.getBuiltinModule("node:sqlite"));
  } catch {
    return false;
  }
})();

export const storeKinds = ["memory", "file", ...(hasSqlite ? ["sqlite"] : [])] as readonly ("memory" | "file" | "sqlite")[];

export async function openStore(kind: "memory" | "file" | "sqlite", file?: string): Promise<LedgerStore> {
  if (kind === "memory") return new MemoryLedgerStore();
  const target = file ?? path.join(await temporaryDirectory(), kind === "file" ? "ledger.jsonl" : "ledger.sqlite");
  return kind === "file" ? openFileStore({ path: target }) : openSqliteStore({ path: target });
}

/** A clock that tests move by hand. */
export class TestTime {
  constructor(public value = Date.parse("2026-12-01T09:00:00Z")) {}
  now = (): number => this.value;
  advance(ms: number): void {
    this.value += ms;
  }
}

export const sharedLedger = "led_00000000000000000000000000";

export async function openTestLedger(options: Partial<OpenLedgerOptions> = {}): Promise<Ledger> {
  const ledger = await openLedger({ store: new MemoryLedgerStore(), ledger: sharedLedger, ...options });
  cleanups.push(() => ledger.close());
  return ledger;
}

class CopiedStore extends MemoryLedgerStore {
  restore(entries: readonly LedgerEntry[]): void {
    for (const { id, event, position } of entries) this.put(id, event, position);
  }
}

/** Every entry of a store, in the order they arrived. */
export async function entriesOf(ledger: Ledger): Promise<readonly LedgerEntry[]> {
  return ledger.store.entries(0, 1_000_000);
}

export async function eventsOf(ledger: Ledger): Promise<readonly LedgerEvent[]> {
  return (await entriesOf(ledger)).flatMap(({ event }) => event ?? []);
}

/** What a store adds up to. Two that hold the same events give the same answer. */
export async function digest(ledger: Ledger, horizon = ""): Promise<string> {
  return digestOf(await partSums(ledger.store, horizon));
}

/**
 * A second copy of a computer's Ledger, as a cloned disk or a restored backup
 * leaves it. In a store of another kind, its positions no longer mean the same
 * to its clients, and it has forgotten how far it got with its own host.
 */
export async function copyOf(ledger: Ledger, options: { readonly upTo?: number; readonly now?: () => number; readonly store?: LedgerStore } = {}): Promise<Ledger> {
  const { upTo = Infinity, store = new CopiedStore() } = options;
  const entries = (await entriesOf(ledger)).filter(({ position }) => position <= upTo);
  const blobs = await Promise.all((await ledger.store.blobs()).map(async ({ hash, clock }) => ({ hash, clock, data: (await ledger.store.blob(hash))! })));
  const host = store instanceof CopiedStore ? await ledger.store.meta("host") : undefined;
  const keys = ["ledger", "replica", "numbering", "clock", "last-number:receipt", "last-number:knowledge", "horizon", ...(host ? ["host", `peer:${host}`] : [])];
  const meta = Object.fromEntries(await Promise.all(keys.map(async (key) => [key, (await ledger.store.meta(key)) ?? null])));
  if (store instanceof CopiedStore) store.restore(entries);
  await store.commit({
    generation: 0,
    ...(store instanceof CopiedStore ? {} : { events: entries.flatMap(({ event }) => event ?? []), erase: entries.flatMap(({ id, event }) => (event ? [] : [id])) }),
    blobs,
    meta,
  });
  return openTestLedger({ store, ...(options.now ? { now: options.now } : {}) });
}

/** Mulberry32: small, seeded, and evenly spread. */
export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

export const human: LedgerOrigin = { actor: { kind: "human", name: "Sam" }, computer: "studio" };
export const agent: LedgerOrigin = {
  actor: { kind: "agent", name: "coder", provider: "claude", model: "opus" },
  computer: "laptop",
  thread: "thread-1",
  session: "session-1",
  run: "run-1",
};

export function edit(paths: readonly string[], origin = agent, extra: Partial<LedgerActivity> = {}): LedgerActivity {
  return {
    type: "edit",
    summary: `Edited ${paths.join(", ")}`,
    origin,
    basis: "observed",
    files: paths.map((file) => ({ path: file, kind: "modified", additions: 3, deletions: 1 })),
    ...extra,
  };
}

export function check(command: string, outcome: "passed" | "failed", origin = agent): LedgerActivity {
  return {
    type: "test",
    summary: `${command} ${outcome}`,
    origin,
    basis: "observed",
    command: { text: command, outcome, exitCode: outcome === "passed" ? 0 : 1 },
  };
}

export function receipt(title: string, extra: Partial<LedgerReceiptFields> = {}): LedgerReceiptFields {
  return { title, outcome: "completed", origin: agent, ...extra };
}

/** Everything a reader can see, and what the history adds up to. */
export async function visible(ledger: Ledger): Promise<Readonly<Record<string, unknown>>> {
  const records = await ledger.records({ limit: 500 });
  const activity = await ledger.activity({ limit: 500 });
  const { conflicts, gaps, stats } = await ledger.status();
  return { records: records.items, activity: activity.items, conflicts, gaps, erased: stats.erased, digest: await digest(ledger) };
}

export { readFile, writeFile };
