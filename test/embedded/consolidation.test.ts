import { describe, expect, it } from "vitest";
import { consolidateSession } from "../../src/embedded/consolidate.js";
import type { LedgerFileChange } from "../../src/embedded/model.js";
import { LedgerRecorder } from "../../src/embedded/recorder.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import type { LedgerReceipt } from "../../src/embedded/project.js";
import { countedChecks } from "../../src/embedded/receipt.js";
import { cleanUp, human, openTestLedger, random } from "./support.js";

const changed = (paths: readonly string[]): readonly LedgerFileChange[] => paths.map((path) => ({ path, kind: "modified", additions: 1 }));

interface Coverage {
  commits: number;
  shared: number;
  expired: number;
  said: number;
  confirmed: number;
  landed: number;
}

/**
 * Two computers work on one conversation or two, see each other's commits,
 * expire activity at different times, and sum up whenever they like, while a
 * person corrects what they read. Whatever the computers saw, they must agree
 * in the end and then have nothing left to write, nothing the person said may
 * be gone, and no check may count for work that was edited after it.
 */
async function simulate(seed: number, coverage: Coverage): Promise<void> {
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
  let pullRequests = 0;
  const expiring = seed % 2 === 0;
  /** What the person said last, by record and field. */
  const said = new Map<string, Map<string, unknown>>();
  const correct = async (): Promise<void> => {
    const { items } = await computers[0].records({ limit: 500 });
    if (items.length === 0) return;
    const { id, fields } = pick(items);
    const known = said.get(id) ?? new Map<string, unknown>();
    const [name, value] = pick<readonly [string, unknown]>([
      ["title", `Title ${time}`],
      ["request", `Asked ${time}`],
      ["areas", [`area-${time}`]],
      ["files", (fields.files ?? []).slice(1)],
      ...(known.has("outcome") ? [] : [["outcome", pick(["attempted", "completed", "abandoned"])] as const]),
    ]);
    if (Array.isArray(value) && value.length === (fields.files?.length ?? 0) && name === "files") return;
    await computers[0].revise(id, { [name]: value }, { origin: human });
    said.set(id, known.set(name, value));
    coverage.said += 1;
  };
  for (let step = 0; step < 40; step += 1) {
    time += Math.floor(next() * 90_000);
    const index = next() < 0.5 ? 0 : 1;
    const work = recorder(index, pick(["run-1", "run-2"]));
    // A host can tell of something only after it happened.
    const late = next() < 0.1 ? { at: new Date(time - Math.floor(next() * 300_000)).toISOString() } : {};
    const choice = next();
    if (choice < 0.45) {
      const path = `src/${pick(["a", "b", "c", "d"])}/${pick(["x", "y", "z"])}.ts`;
      edited.add(path);
      await work.edit({ files: changed([path]), ...late });
    } else if (choice < 0.55) {
      await work.command({ text: pick(["npm test", "npm run build"]), exitCode: next() < 0.6 ? 0 : 1, durationMs: Math.floor(next() * 60_000), ...late });
    } else if (choice < 0.6) {
      await work.request(`Request ${step}`);
    } else if (choice < 0.7 && edited.size > 0) {
      const files = changed([...edited].slice(0, 1 + Math.floor(next() * 3)));
      const commit = { sha: (commits += 1).toString(16).padStart(40, "0"), subject: `Commit ${commits}`, files, at: new Date(Math.floor(time / 1_000) * 1_000).toISOString() };
      await work.commits([commit]);
      if (next() < 0.5) await recorder(index === 0 ? 1 : 0, "run-3").commits([commit]);
    } else if (choice < 0.74) {
      const state = pullRequests === 0 || next() < 0.5 ? "open" : "merged";
      if (state === "open") pullRequests += 1;
      await work.pullRequest({ url: `https://example.com/pull/${pullRequests}`, state });
    } else if (choice < 0.77) {
      await correct();
    } else if (choice < 0.87) {
      await consolidate(index);
    } else if (choice < 0.9 && expiring) {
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
    const receipts = (await host.recordsForCommit(commit.toString(16).padStart(40, "0"))).filter((receipt) => !["superseded", "partially-superseded"].includes(receipt.truth.status));
    const sessions = receipts.map((receipt) => receipt.fields.origin.session);
    expect(new Set(sessions).size).toBe(sessions.length);
    if (receipts.length > 1) coverage.shared += 1;
  }
  coverage.commits += commits;

  for (const [id, values] of said) {
    const { fields } = items.find((record) => record.id === id)!;
    for (const [name, value] of values) {
      const shown = (fields as unknown as Readonly<Record<string, unknown>>)[name] ?? [];
      // Reaching the main branch later is news, and nothing that contradicts them.
      if (name === "outcome" && value !== "abandoned" && shown === "landed") continue;
      expect([id, name, shown]).toEqual([id, name, value]);
    }
  }
  // Nobody can take back a check for an edit that expired before anyone summed it up.
  const known = await Promise.all(computers.map(async (ledger) => (await ledger.activity({ types: ["edit"], limit: 500 })).items.filter(({ activity }) => [session(0), session(1)][computers.indexOf(ledger)] === activity.origin.session)));
  const edits = known.flat();
  const runs = (await host.activity({ types: ["test", "build"], limit: 500 })).items;
  const made = new Map((await host.activity({ types: ["commit"], limit: 500 })).items.map((item) => [item.activity.commit?.sha, item.at.replace(".000Z", ".999Z")]));
  for (const { fields, truth } of items as readonly LedgerReceipt[]) {
    if (fields.outcome === "landed") coverage.landed += 1;
    if (truth.status !== "confirmed" || fields.authored?.includes("files")) continue;
    coverage.confirmed += 1;
    const committed = made.get(fields.commits?.[0]) ?? "9";
    // A receipt may name an earlier run, as long as the command passed again after the last edit.
    for (const check of countedChecks(fields)) {
      const run = await host.activityById(check.activity!);
      const later = edits.filter(
        ({ at, activity }) => activity.origin.session === run?.activity.origin.session && at > check.at! && at < committed && activity.files?.some((file) => fields.files?.includes(file.path)),
      );
      const last = later[0]?.at;
      const again = runs.some(({ at, activity: { command, origin } }) => last !== undefined && command?.text === check.command && command.outcome === "passed" && origin.session === run?.activity.origin.session && Date.parse(at) - (command.durationMs ?? 0) >= Date.parse(last));
      if (!again) expect([fields.title, check.command, later.map((item) => item.at)]).toEqual([fields.title, check.command, []]);
    }
  }
}

/** `CONSOLIDATE_SEEDS=1-2000` runs a longer search after a change to consolidation. */
const [from = 1, to = 60] = (process.env.CONSOLIDATE_SEEDS ?? "").split("-").filter(Boolean).map(Number);

describe("consolidation on several computers", () => {
  it("settles on the same receipts, whatever each one saw", { timeout: 60_000 + (to - from) * 1_000 }, async () => {
    const coverage: Coverage = { commits: 0, shared: 0, expired: 0, said: 0, confirmed: 0, landed: 0 };
    for (let seed = from; seed <= to; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
      await cleanUp();
    }
    if (process.env.CONSOLIDATE_SEEDS) return void console.log(coverage);
    expect(coverage.commits).toBeGreaterThan(60);
    expect(coverage.shared).toBeGreaterThan(0);
    expect(coverage.expired).toBeGreaterThan(50);
    expect(coverage.said).toBeGreaterThan(20);
    expect(coverage.confirmed).toBeGreaterThan(10);
    expect(coverage.landed).toBeGreaterThan(10);
  });
});
