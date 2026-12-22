import { describe, expect, it } from "vitest";
import { consolidateSession } from "../../src/embedded/consolidate.js";
import type { LedgerFileChange } from "../../src/embedded/model.js";
import { LedgerRecorder } from "../../src/embedded/recorder.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import { cleanUp, openTestLedger, random } from "./support.js";

const changed = (paths: readonly string[]): readonly LedgerFileChange[] => paths.map((path) => ({ path, kind: "modified", additions: 1 }));

/**
 * Two computers work on one conversation or two, see each other's commits,
 * expire activity at different times, and sum up whenever they like. Whatever
 * they saw, they must agree in the end and then have nothing left to write.
 */
async function simulate(seed: number, coverage: { commits: number; shared: number; expired: number }): Promise<void> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  let time = Date.parse("2026-12-01T10:00:00Z");
  const now = (): number => time;
  const host = await openTestLedger({ now });
  const computers = [await openTestLedger({ now, numbering: false }), await openTestLedger({ now, numbering: false })] as const;
  const oneConversation = next() < 0.5;
  const session = (index: number): string => (oneConversation ? "shared" : `own-${index}`);
  const recorder = (index: 0 | 1, run: string): LedgerRecorder =>
    new LedgerRecorder(computers[index], { origin: { actor: { kind: "agent" }, session: session(index), run, branch: "topic" } });
  const sync = async (): Promise<void> => {
    for (const ledger of [...computers, computers[0]]) await syncLedger(ledger, localTransport(host));
  };
  const consolidate = (index: 0 | 1): Promise<unknown> => consolidateSession(computers[index], { session: session(index) });
  const edited = new Set<string>();
  let commits = 0;
  for (let step = 0; step < 40; step += 1) {
    time += Math.floor(next() * 90_000);
    const index = next() < 0.5 ? 0 : 1;
    const work = recorder(index, pick(["run-1", "run-2"]));
    const choice = next();
    if (choice < 0.45) {
      const path = `src/${pick(["a", "b", "c", "d"])}/${pick(["x", "y", "z"])}.ts`;
      edited.add(path);
      await work.edit({ files: changed([path]) });
    } else if (choice < 0.55) {
      await work.command({ text: pick(["npm test", "npm run build"]), exitCode: next() < 0.6 ? 0 : 1, durationMs: Math.floor(next() * 60_000) });
    } else if (choice < 0.6) {
      await work.request(`Request ${step}`);
    } else if (choice < 0.7 && edited.size > 0) {
      const files = changed([...edited].slice(0, 1 + Math.floor(next() * 3)));
      const commit = { sha: (commits += 1).toString(16).padStart(40, "0"), subject: `Commit ${commits}`, files, at: new Date(Math.floor(time / 1_000) * 1_000).toISOString() };
      await work.commits([commit]);
      if (next() < 0.5) await recorder(index === 0 ? 1 : 0, "run-3").commits([commit]);
    } else if (choice < 0.85) {
      await consolidate(index);
    } else if (choice < 0.88) {
      coverage.expired += (await maintainLedger(computers[index], { activityDays: 0.005 })).expiredActivity;
    } else {
      await sync();
    }
  }
  const settle = async (): Promise<void> => {
    await sync();
    for (const index of [0, 1] as const) {
      await consolidate(index);
      await sync();
    }
  };
  for (let round = 0; round < 6; round += 1) await settle();
  const last = await host.store.last();
  for (let round = 0; round < 2; round += 1) await settle();
  expect(await host.store.last()).toBe(last);

  const { items } = await host.records({ limit: 500 });
  // Nobody wrote anything by hand, so there is nothing to choose between.
  expect(items.filter((record) => record.conflicts.length > 0)).toEqual([]);
  // A commit has one receipt from each conversation that worked on it, and one in all when nobody did.
  for (let commit = 1; commit <= commits; commit += 1) {
    const receipts = (await host.recordsForCommit(commit.toString(16).padStart(40, "0"))).filter((receipt) => receipt.truth.status !== "superseded");
    const sessions = receipts.map((receipt) => receipt.fields.origin.session);
    expect(new Set(sessions).size).toBe(sessions.length);
    if (receipts.length > 1) coverage.shared += 1;
  }
  coverage.commits += commits;
}

/** `CONSOLIDATE_SEEDS=1-2000` runs a longer search after a change to consolidation. */
const [from = 1, to = 40] = (process.env.CONSOLIDATE_SEEDS ?? "").split("-").filter(Boolean).map(Number);

describe("consolidation on several computers", () => {
  it("settles on the same receipts, whatever each one saw", { timeout: 60_000 + (to - from) * 1_000 }, async () => {
    const coverage = { commits: 0, shared: 0, expired: 0 };
    for (let seed = from; seed <= to; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
      await cleanUp();
    }
    if (process.env.CONSOLIDATE_SEEDS) return;
    expect(coverage.commits).toBeGreaterThan(60);
    expect(coverage.shared).toBeGreaterThan(0);
    expect(coverage.expired).toBeGreaterThan(50);
  });
});
