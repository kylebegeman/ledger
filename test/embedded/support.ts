import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { openFileStore } from "../../src/embedded/fileStore.js";
import { openLedger, type Ledger, type OpenLedgerOptions } from "../../src/embedded/ledger.js";
import { MemoryLedgerStore } from "../../src/embedded/memoryStore.js";
import type { LedgerActivity, LedgerOrigin, LedgerReceiptFields } from "../../src/embedded/model.js";
import { openSqliteStore } from "../../src/embedded/sqliteStore.js";
import type { LedgerStore } from "../../src/embedded/store.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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

/** Everything a reader can see, without the parts that name this copy. */
export async function visible(ledger: Ledger): Promise<unknown> {
  const records = await ledger.records({ limit: 500 });
  const activity = await ledger.activity({ limit: 500 });
  const { vector, conflicts, gaps, withheld } = await ledger.status();
  return { records: records.items, activity: activity.items, vector, conflicts, gaps, withheld };
}

export { readFile, writeFile };
