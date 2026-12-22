import { describe, expect, it } from "vitest";
import { annotateReceipt, consolidateSession } from "../../src/embedded/consolidate.js";
import type { Ledger } from "../../src/embedded/ledger.js";
import type { LedgerFileChange } from "../../src/embedded/model.js";
import type { LedgerReceipt } from "../../src/embedded/project.js";
import { countedChecks } from "../../src/embedded/receipt.js";
import { LedgerRecorder, type CommitInput } from "../../src/embedded/recorder.js";
import { maintainLedger } from "../../src/embedded/retention.js";
import { localTransport, syncLedger } from "../../src/embedded/synchronize.js";
import { cleanUp, human, openTestLedger, random, visible } from "./support.js";

const changed = (paths: readonly string[]): readonly LedgerFileChange[] => paths.map((path) => ({ path, kind: "modified", additions: 1 }));

interface Coverage {
  commits: number;
  rewritten: number;
  shared: number;
  expired: number;
  said: number;
  explained: number;
  absorbed: number;
  confirmed: number;
  landed: number;
  conflicts: number;
}

/** Everything in a receipt that a person or agent can have written. */
const wordsIn = ({ fields }: LedgerReceipt): string =>
  JSON.stringify([fields.title, fields.request, fields.summary, fields.why, fields.decisions, fields.failedApproaches, fields.followUps, fields.tags, fields.relations, fields.areas]);

/**
 * Three computers work on one conversation or on several, in one checkout or
 * in their own. They see each other's commits, amend and rebase them, expire
 * activity at different times, and sum up whenever they like, while people
 * write in the receipts at any of them. Whatever the computers saw, they must
 * agree in the end and then have nothing left to write. No word anybody wrote
 * may be gone, every commit must have a receipt that holds, and no check may
 * count for work that was edited after it.
 */
async function simulate(seed: number, coverage: Coverage): Promise<void> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  let time = Date.parse("2026-12-01T10:00:00Z");
  const now = (): number => time;
  const host = await openTestLedger({ now });
  const computers: Ledger[] = [];
  for (let index = 0; index < 3; index += 1) computers.push(await openTestLedger({ now, numbering: false }));
  const conversations = pick([1, 2, 3]);
  const oneCheckout = next() < 0.5;
  const session = (index: number): string => `conversation-${index % conversations}`;
  const recorder = (index: number, run: string): LedgerRecorder =>
    new LedgerRecorder(computers[index]!, {
      origin: { actor: { kind: "agent" }, session: session(index), run: `${session(index)}-${run}`, branch: "topic", computer: oneCheckout ? "shared" : `computer-${index}`, worktree: "checkout" },
    });
  const sync = async (): Promise<void> => {
    for (const ledger of [...computers, ...computers]) await syncLedger(ledger, localTransport(host));
  };
  const consolidate = (index: number): Promise<unknown> => consolidateSession(computers[index]!, { session: session(index) });
  const files = ["a", "b", "c", "d"].flatMap((folder) => ["x", "y"].map((name) => `src/${folder}/${name}.ts`));
  const edited = new Set<string>();
  const expiring = seed % 2 === 0;
  /** Each word is said once, so it can be found again. Taking one out takes it off the list. */
  const words = new Set<string>();
  const say = (kind: string): string => {
    const word = `${kind}-${time}-${words.size}`;
    words.add(word);
    return word;
  };
  const receiptsOf = async (index: number): Promise<readonly LedgerReceipt[]> => (await computers[index]!.records({ kind: "receipt", inForce: true, limit: 500 })).items as readonly LedgerReceipt[];
  const write = async (index: number): Promise<void> => {
    const receipts = (await receiptsOf(index)).filter((receipt) => receipt.conflicts.length === 0);
    if (receipts.length === 0) return;
    const { id, fields } = pick(receipts);
    const ledger = computers[index]!;
    const choice = next();
    if (choice < 0.3) await annotateReceipt(ledger, id, { why: [say("why")], followUps: [{ text: say("later") }] }, { origin: human });
    else if (choice < 0.5) await ledger.revise(id, { tags: [...(fields.tags ?? []), say("tag")] }, { origin: human });
    else if (choice < 0.7) {
      // A title that someone chose before is replaced on purpose.
      if (fields.authored?.includes("title")) words.delete(fields.title);
      await ledger.revise(id, { title: say("title") }, { origin: human });
    } else if (choice < 0.85) {
      const other = pick(receipts);
      if (other.id !== id) await ledger.update(id, async (record) => ({ relations: [...(record.fields.relations ?? []), { type: "related", target: other.id, note: say("link") }] }), { origin: human });
    } else await ledger.revise(id, { files: (fields.files ?? []).slice(1) }, { origin: human });
    coverage.said += 1;
  };
  const made: { readonly index: number; readonly commit: CommitInput }[] = [];
  let shas = 0;
  let pullRequests = 0;
  const commitBy = async (index: number, work: LedgerRecorder, commit: Omit<CommitInput, "sha" | "at">): Promise<void> => {
    const full = { ...commit, sha: (shas += 1).toString(16).padStart(40, "0"), at: new Date(Math.floor(time / 1_000) * 1_000).toISOString() };
    made.push({ index, commit: full });
    await work.commits([full]);
    if (next() < 0.3) await recorder((index + 1) % 3, "run-3").commits([full]);
    if (next() < 0.2) await new LedgerRecorder(computers[pick([0, 1, 2])]!, { origin: { ...human, branch: "main" } }).commits([full]);
  };
  for (let step = 0; step < 45; step += 1) {
    time += Math.floor(next() * 90_000);
    const index = pick([0, 1, 2]);
    const work = recorder(index, pick(["run-1", "run-2"]));
    // A host can tell of something only after it happened.
    const late = next() < 0.1 ? { at: new Date(time - Math.floor(next() * 300_000)).toISOString() } : {};
    const choice = next();
    if (choice < 0.35) {
      const path = pick(files);
      edited.add(path);
      const kind = next();
      if (kind < 0.8) await work.edit({ files: changed([path]), ...late });
      else if (kind < 0.9) await work.edit({ files: [{ path, kind: pick(["added", "deleted"]) }], ...late });
      else await work.edit({ files: [{ path: pick(files), previousPath: path, kind: "renamed" }], ...late });
    } else if (choice < 0.45) {
      await work.command({ text: pick(["npm test", "npm run build"]), exitCode: next() < 0.6 ? 0 : 1, durationMs: Math.floor(next() * 60_000), ...late });
    } else if (choice < 0.48) {
      await work.request(`Request ${step}`);
    } else if (choice < 0.54) {
      await work.explain({ why: [say("because")], ...(next() < 0.3 ? { title: `Explained ${step}` } : {}) });
      coverage.explained += 1;
    } else if (choice < 0.62 && edited.size > 0) {
      const paths = [...edited].sort(() => next() - 0.5).slice(0, 1 + Math.floor(next() * 3));
      await commitBy(index, work, { subject: `Commit ${step}`, files: changed(paths), authoredAt: new Date(time).toISOString() });
    } else if (choice < 0.65 && made.length > 0) {
      // Amended with another file, or rebased as it is.
      const { commit } = made.at(-1)!;
      const more = next() < 0.5 ? changed([pick(files)]) : [];
      await commitBy(index, work, { ...commit, files: [...new Map([...(commit.files ?? []), ...more].map((file) => [file.path, file])).values()] });
      coverage.rewritten += 1;
    } else if (choice < 0.66) {
      await commitBy(index, work, { subject: "Trigger CI", files: [] });
    } else if (choice < 0.68) {
      await new LedgerRecorder(computers[index]!, { origin: { ...human, computer: oneCheckout ? "shared" : `computer-${index}`, worktree: "checkout", branch: "topic" } }).commits([
        { sha: (shas += 1).toString(16).padStart(40, "0"), subject: `By hand ${step}`, files: changed([pick(files), pick(files)]), at: new Date(time).toISOString() },
      ]);
    } else if (choice < 0.7) {
      await work.discard([pick(files)]);
    } else if (choice < 0.73) {
      const state = pullRequests === 0 || next() < 0.5 ? "open" : "merged";
      if (state === "open") pullRequests += 1;
      await work.pullRequest({ url: `https://example.com/pull/${pullRequests}`, state, ...(next() < 0.8 ? { branch: "topic" } : {}) });
    } else if (choice < 0.8) {
      await write(index);
    } else if (choice < 0.9) {
      await consolidate(index);
    } else if (choice < 0.92 && expiring) {
      coverage.expired += (await maintainLedger(computers[index]!, { activityDays: 0.005 })).expiredActivity;
    } else {
      await sync();
    }
  }
  const settle = async (): Promise<number> => {
    await sync();
    for (const index of [0, 1, 2]) {
      await consolidate(index);
      await sync();
    }
    return host.store.last();
  };
  let last = 0;
  for (let round = 0; round < 8; round += 1) last = await settle();
  for (let round = 0; round < 2; round += 1) expect(await settle()).toBe(last);

  const items = (await host.records({ kind: "receipt", limit: 500 })).items as readonly LedgerReceipt[];
  const holding = items.filter((record) => record.truth.status !== "superseded");
  coverage.commits += made.length;
  coverage.absorbed += items.length - holding.length;
  coverage.conflicts += items.filter((record) => record.conflicts.length > 0).length;
  // People can disagree about a title. Nothing that Ledger worked out is ever left for them to choose.
  expect(items.flatMap((record) => record.conflicts.map((conflict) => conflict.field)).filter((field) => field !== "title")).toEqual([]);
  const everything = [...holding.map(wordsIn), JSON.stringify(items.map((record) => record.conflicts))].join("\n");
  // An explanation can expire before anyone summed it up. What stands in a receipt never does.
  // A link between two receipts goes when they turn out to describe one change.
  const linked = items.map(wordsIn).join("\n");
  const lost = [...words].filter((word) => !everything.includes(word) && !(expiring && word.startsWith("because")) && !(word.startsWith("link") && linked.includes(word)));
  expect(lost).toEqual([]);

  // There is one receipt for what each conversation has not committed. Two are put together once nobody disagrees about them.
  const isOpen = ({ fields, conflicts }: LedgerReceipt): boolean => conflicts.length === 0 && !fields.commits && (fields.files ?? []).length > 0 && fields.outcome !== "abandoned";
  if (!expiring) {
    for (let index = 0; index < conversations; index += 1) {
      expect(holding.filter((record) => record.fields.origin.session === `conversation-${index}` && isOpen(record)).length).toBeLessThan(2);
    }
    for (const { index, commit } of made) {
      const receipts = holding.filter((record) => record.fields.commits?.includes(commit.sha));
      const own = receipts.filter((record) => record.fields.origin.session === session(index));
      expect([commit.sha, own.length < 2 || own.some((record) => record.conflicts.length > 0)]).toEqual([commit.sha, true]);
      if ((commit.files ?? []).length > 0) expect([commit.sha, receipts.length > 0]).toEqual([commit.sha, true]);
      if (receipts.length > 1) coverage.shared += 1;
    }
  }
  await checkTests(host, computers, session, holding, coverage);
  const shown = await visible(host);
  await host.rebuildIndex();
  expect(await visible(host)).toEqual(shown);
}

/** No receipt may be confirmed by a check that ran before the last edit to its files. */
async function checkTests(host: Ledger, computers: readonly Ledger[], session: (index: number) => string, holding: readonly LedgerReceipt[], coverage: Coverage): Promise<void> {
  // Nobody can take back a check for an edit that expired before anyone summed it up.
  const known = await Promise.all(computers.map(async (ledger, index) => (await ledger.activity({ types: ["edit"], limit: 500 })).items.filter(({ activity }) => activity.origin.session === session(index))));
  const edits = known.flat();
  const runs = (await host.activity({ types: ["test", "build"], limit: 500 })).items;
  const made = new Map((await host.activity({ types: ["commit"], limit: 500 })).items.map((item) => [item.activity.commit?.sha, item.at.replace(".000Z", ".999Z")]));
  // Other conversations can know of later versions of a commit, which say nothing about the checks of this one.
  const seen = await Promise.all(computers.map(async (ledger, index) => [session(index), new Set((await ledger.activity({ types: ["commit"], session: session(index), limit: 500 })).items.map((item) => item.activity.commit?.sha))] as const));
  for (const { fields, truth } of holding) {
    if (fields.outcome === "landed") coverage.landed += 1;
    if (truth.status !== "confirmed" || fields.authored?.includes("files")) continue;
    coverage.confirmed += 1;
    const own = (fields.commits ?? []).filter((sha) => seen.some(([name, shas]) => name === fields.origin.session && shas.has(sha)));
    // When a commit expired before anyone sent it, nothing here says when it was made.
    if (fields.commits && !fields.commits.some((sha) => made.has(sha))) continue;
    const committed = (own.length > 0 ? own : (fields.commits ?? [])).map((sha) => made.get(sha) ?? "9").sort().at(-1) ?? "9";
    // A receipt may name an earlier run, as long as the command passed again after the last edit.
    for (const check of countedChecks(fields)) {
      const run = await host.activityById(check.activity!);
      const later = edits.filter(
        ({ at, activity }) => activity.origin.session === run?.activity.origin.session && at > check.at! && at < committed && activity.files?.some((file) => fields.files?.includes(file.path)),
      );
      const last = later.map((item) => item.at).sort().at(-1);
      const again = runs.some(({ at, activity: { command, origin } }) => last !== undefined && command?.text === check.command && command.outcome === "passed" && origin.session === run?.activity.origin.session && Date.parse(at) - (command.durationMs ?? 0) >= Date.parse(last));
      if (!again) expect([fields.title, check.command, later.map((item) => item.at)]).toEqual([fields.title, check.command, []]);
    }
  }
}

/** `CONSOLIDATE_SEEDS=1-2000` runs a longer search after a change to consolidation. */
const [from = 1, to = 120] = (process.env.CONSOLIDATE_SEEDS ?? "").split("-").filter(Boolean).map(Number);

describe("consolidation on several computers", () => {
  it("settles on the same receipts and loses nothing, whatever each one saw", { timeout: 60_000 + (to - from) * 1_000 }, async () => {
    const coverage: Coverage = { commits: 0, rewritten: 0, shared: 0, expired: 0, said: 0, explained: 0, absorbed: 0, confirmed: 0, landed: 0, conflicts: 0 };
    for (let seed = from; seed <= to; seed += 1) {
      await simulate(seed, coverage).catch((error: unknown) => {
        throw new Error(`Seed ${seed} differs`, { cause: error });
      });
      await cleanUp();
    }
    if (process.env.CONSOLIDATE_SEEDS) return void console.log(JSON.stringify(coverage));
    const { conflicts, ...rest } = coverage;
    expect(conflicts).toBeGreaterThan(0);
    for (const [name, count] of Object.entries(rest)) expect([name, count > 5]).toEqual([name, true]);
  });
});

