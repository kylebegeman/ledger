import { LedgerError } from "../machine.js";
import { canonicalJson, compareText, stableId } from "./identity.js";
import type { Ledger, LedgerActivityRecord } from "./ledger.js";
import type {
  LedgerAlternative,
  LedgerFollowUp,
  LedgerOrigin,
  LedgerReceiptFields,
  LedgerReceiptOutcome,
  LedgerRelation,
  LedgerStatement,
  LedgerVerificationResult,
} from "./model.js";
import { isInForce, type LedgerReceipt } from "./project.js";
import { areaOf, areasOf } from "./recorder.js";
import { clip } from "./text.js";

export interface ConsolidateOptions {
  /** The conversation whose activity to turn into receipts. */
  readonly session: string;
  /** Branches whose commits count as landed. */
  readonly landedBranches?: readonly string[];
  /** Most receipts to write for work that is not committed yet. */
  readonly maxOpenReceipts?: number;
}

interface WorkUnit {
  readonly key: string;
  readonly commit?: LedgerActivityRecord;
  readonly edits: readonly LedgerActivityRecord[];
  readonly files: readonly string[];
}

const maxActivity = 20_000;

/**
 * Turn a session's activity into receipts, without calling a model. A commit
 * closes a unit of work, and edits that are not committed are grouped by the
 * part of the project they touch. Running it again updates the same receipts,
 * and it only ever replaces what it observed, never what someone wrote.
 */
export async function consolidateSession(ledger: Ledger, options: ConsolidateOptions): Promise<readonly LedgerReceipt[]> {
  const activity = await sessionActivity(ledger, options.session);
  const units = workUnits(activity, options.maxOpenReceipts ?? 6);
  const existing = (await ledger.records({ kind: "receipt", session: options.session, limit: 500, order: "oldest" })).items as readonly LedgerReceipt[];
  const assigned = await assignReceipts(ledger, options.session, units, existing, activity);
  // Some of the activity behind this session's receipts has expired here, so what is left tells less than they do.
  const oldest = activity[0]?.at ?? "";
  const partial = existing.some(({ fields }) => fields.startedAt !== undefined && fields.startedAt < oldest);
  const taken = new Set(assigned.flatMap((receipt) => receipt?.id ?? []));
  const receipts: LedgerReceipt[] = [];
  for (const [index, unit] of units.entries()) {
    const observed = await observedFields(ledger, unit, activity, options);
    const id = assigned[index]?.id ?? newReceiptId(options.session, unit, taken);
    taken.add(id);
    const known = assigned[index] ?? ((await ledger.record(id)) as LedgerReceipt | undefined);
    const { title, ...rest } = observed;
    receipts.push(known ? await refresh(ledger, known, observed, { unit, activity, session: options.session, partial }) : await ledger.addReceipt({ ...rest, title, draftTitle: true }, { id, at: observed.completedAt }));
  }
  const commits = existing.flatMap((receipt) => (isInForce(receipt.truth.status) ? (receipt.fields.commits ?? []) : []));
  const repeated = commits.filter((sha, index) => commits.indexOf(sha) !== index);
  for (const sha of new Set([...units.flatMap((unit) => (unit.commit ? [unit.key] : [])), ...repeated])) await retireDuplicates(ledger, sha);
  return receipts;
}

const commitReceiptId = (sha: string): string => stableId("rcp", ["commit", sha]);

/** Computers that see the same work give its receipt the same id. Two units of work never share one. */
function newReceiptId(session: string, unit: WorkUnit, taken: ReadonlySet<string>): string {
  if (unit.commit && !taken.has(commitReceiptId(unit.key))) return commitReceiptId(unit.key);
  for (let attempt = 0; ; attempt += 1) {
    const id = stableId("rcp", ["session", session, unit.key, unit.edits[0]?.id ?? "", ...(attempt > 0 ? [String(attempt)] : [])]);
    if (!taken.has(id)) return id;
  }
}

/**
 * One commit can end up with several receipts: a computer that pulls it can
 * write one before it hears of the conversation that made it, and two computers
 * can sum up one conversation differently. Keep the one that knows most, and
 * mark the others as replaced, unless someone wrote something there.
 */
async function retireDuplicates(ledger: Ledger, sha: string): Promise<void> {
  const receipts = await ledger.recordsForCommit(sha);
  if (receipts.length < 2) return;
  const spare = commitReceiptId(sha);
  // The order never changes, whichever computer decides, so two receipts cannot replace each other.
  const isBetter = (one: LedgerReceipt, other: LedgerReceipt): boolean => {
    const sameWork = one.fields.origin.session !== undefined && one.fields.origin.session === other.fields.origin.session;
    if (one.id === spare) return false;
    return other.id === spare ? sameWork || (other.fields.activity?.edits ?? 0) === 0 : sameWork && one.id < other.id;
  };
  for (const other of receipts) {
    if (!isUntouched(other) || !isInForce(other.truth.status)) continue;
    const [kept] = receipts.filter((one) => isBetter(one, other)).sort((left, right) => compareText(left.id, right.id));
    if (!kept || kept.conflicts.length > 0) continue;
    const current = (await ledger.record(kept.id)) as LedgerReceipt;
    const relations = [...(current.fields.relations ?? []), { type: "supersedes" as const, target: other.id, note: "Both describe one commit." }];
    await ledger.revise(kept.id, { relations }, { origin: consolidator });
  }
}

const consolidator: LedgerOrigin = { actor: { kind: "tool", name: "ledger" } };

/** Whether consolidation wrote all of a receipt. */
function isUntouched({ fields }: LedgerReceipt): boolean {
  const statements = [fields.summary, fields.why, fields.decisions, fields.invariants, fields.failedApproaches].flatMap((items) => items ?? []);
  return fields.draftTitle === true && statements.every((item) => item.basis === "observed") && (fields.followUps ?? []).length + (fields.alternatives ?? []).length === 0;
}

/**
 * Bring a receipt up to date with what this conversation did. Another one can
 * have seen the same commit, and part of this one's activity can have expired,
 * so it replaces only what rests on activity it can still see.
 */
async function refresh(
  ledger: Ledger,
  receipt: LedgerReceipt,
  observed: LedgerReceiptFields,
  source: { readonly unit: WorkUnit; readonly activity: readonly LedgerActivityRecord[]; readonly session: string; readonly partial: boolean },
): Promise<LedgerReceipt> {
  // Someone has to settle concurrent edits first; the next run picks the changes up.
  if (receipt.conflicts.length > 0) return receipt;
  const { fields } = receipt;
  const theirs = fields.origin.session !== undefined && fields.origin.session !== source.session;
  // Having seen someone else's commit adds nothing to what they wrote about it.
  if (theirs && source.unit.edits.length === 0) return receipt;
  const seen = new Set(source.activity.map((item) => item.id));
  const statements = (fields.summary ?? []).filter((item) => item.basis !== "observed" || item.evidence?.some((id) => !seen.has(id)));
  const checks = (fields.verification ?? []).filter((item) => !item.activity || !seen.has(item.activity));
  const { partial } = source;
  if (partial && !theirs && (observed.completedAt ?? "") <= (fields.completedAt ?? "")) return receipt;
  const shared = theirs || partial || statements.some((item) => item.basis === "observed") || checks.some((item) => item.activity);
  const relations = new Map([...(fields.relations ?? []), ...(observed.relations ?? [])].map((relation) => [`${relation.type}:${relation.target}`, relation]));
  const order: readonly LedgerReceiptOutcome[] = ["attempted", "completed", "landed"];
  const advanced = order.indexOf(observed.outcome) > order.indexOf(fields.outcome);
  const counts = { edits: 0, commands: 0, files: 0, ...fields.activity };
  // Whoever still sees the edits describes them better than someone who only sees the commit.
  const summary = source.unit.edits.length === 0 && counts.edits > 0 ? undefined : observed.summary;
  const patch: Partial<LedgerReceiptFields> = {
    files: shared ? union(fields.files, observed.files) : observed.files,
    symbols: union(fields.symbols, observed.symbols),
    areas: union(fields.areas, observed.areas),
    summary: inPlace(fields.summary, (partial && !theirs) || !summary ? (fields.summary ?? []) : statements, summary, (item) => item.text),
    verification: inPlace(fields.verification, partial && !observed.verification ? (fields.verification ?? []) : checks, observed.verification, (item) => item.activity ?? item.command),
    commits: union(fields.commits, observed.commits),
    pullRequests: union(fields.pullRequests, observed.pullRequests),
    relations: [...relations.values()],
    // These only grow, so computers that kept different amounts of activity do not keep correcting each other.
    activity: {
      edits: Math.max(counts.edits, observed.activity?.edits ?? 0),
      commands: Math.max(counts.commands, observed.activity?.commands ?? 0),
      files: Math.max(counts.files, observed.activity?.files ?? 0),
    },
    startedAt: [fields.startedAt, observed.startedAt].filter((value) => value !== undefined).sort()[0],
    completedAt: [fields.completedAt, observed.completedAt].filter((value) => value !== undefined).sort().at(-1),
    ...(fields.request ? {} : { request: observed.request }),
    // Work can move forward here. Only a person or agent can say it was abandoned.
    ...(advanced && fields.outcome !== "abandoned" ? { outcome: observed.outcome } : {}),
    // The request behind the title can have expired on one computer and not on another.
    ...(fields.draftTitle && !theirs ? { title: source.unit.commit || !fields.request ? observed.title : clip(fields.request, 100), draftTitle: true } : {}),
  };
  const present = Object.fromEntries(
    Object.entries(patch).filter(([name, value]) => name in fields || (value !== undefined && !(Array.isArray(value) && value.length === 0))),
  );
  // Two computers that consolidate one conversation agree without writing down that they do.
  if (Object.entries(present).every(([name, value]) => canonicalJson(value ?? null) === canonicalJson((fields as unknown as Record<string, unknown>)[name] ?? null))) return receipt;
  const { thread, session, run } = observed.origin;
  const origin = { ...consolidator, thread, session, run };
  return (await ledger.revise(receipt.id, present, { origin, at: observed.completedAt })) as LedgerReceipt;
}

/** Replace part of a list and leave the rest where it is, so taking turns does not keep reordering it. */
function inPlace<T>(current: readonly T[] | undefined, kept: readonly T[], fresh: readonly T[] | undefined, key: (item: T) => string): readonly T[] {
  const incoming = new Map((fresh ?? []).map((item) => [key(item), item]));
  const staying = new Set(kept);
  const merged = new Map<string, T>();
  for (const item of current ?? []) {
    const name = key(item);
    if (staying.has(item)) merged.set(name, item);
    else if (incoming.has(name)) merged.set(name, incoming.get(name) as T);
  }
  for (const [name, item] of incoming) if (!merged.has(name)) merged.set(name, item);
  return [...merged.values()];
}

function union(left: readonly string[] | undefined, right: readonly string[] | undefined): readonly string[] {
  return [...new Set([...(left ?? []), ...(right ?? [])])];
}

async function sessionActivity(ledger: Ledger, session: string): Promise<readonly LedgerActivityRecord[]> {
  const items: LedgerActivityRecord[] = [];
  for (let cursor: string | undefined; items.length < maxActivity; ) {
    const page = await ledger.activity({ session, order: "oldest", limit: 500, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
  }
  // A host can report a turn's edits and commands after the fact, so go by when they happened.
  return items.sort((left, right) => compareText(happened(left), happened(right)) || compareText(left.clock, right.clock));
}

/** Git dates commits in whole seconds, so one comes after whatever else happened in its second. */
function happened({ at, activity }: LedgerActivityRecord): string {
  return activity.commit ? at.replace(/\.000Z$/, ".999Z") : at;
}

function workUnits(activity: readonly LedgerActivityRecord[], maxOpen: number): readonly WorkUnit[] {
  const units: WorkUnit[] = [];
  let open = new Map<string, LedgerActivityRecord[]>();
  for (const item of activity) {
    const { type, commit, files = [] } = item.activity;
    if (type === "edit") {
      for (const file of files) {
        const edits = open.get(file.path);
        if (edits) edits.push(item);
        else open.set(file.path, [item]);
      }
    } else if ((type === "commit" || type === "merge") && commit) {
      const named = files.map((file) => file.path);
      // A long list of files is cut, so a commit that says so can hold anything that was open.
      const cut = type === "commit" && (named.length === 0 || (item.activity.moreFiles ?? 0) > 0);
      const claimed = [...new Set([...named, ...(cut ? open.keys() : [])])];
      const edits = distinct(claimed.flatMap((file) => open.get(file) ?? []));
      // What a merge brings in has receipts of its own. Only what was edited to make it is new.
      if (type === "merge" && edits.length === 0) continue;
      units.push({ key: commit.sha, commit: item, edits, files: type === "merge" ? claimed.filter((file) => open.has(file)) : claimed });
      open = new Map([...open].filter(([file]) => !claimed.includes(file)));
    }
  }
  // A lockfile or a credentials file on its own says nothing worth a receipt.
  const described = [...open].some(([path, edits]) => !isOmitted(path, edits));
  return described ? [...units, ...openUnits(open, maxOpen)] : units;
}

/** Whether only the name of this file was recorded, because of what it holds. */
function isOmitted(path: string, edits: readonly LedgerActivityRecord[]): boolean {
  const file = edits.at(-1)?.activity.files?.find((item) => item.path === path);
  return file?.omitted === "secret" || file?.omitted === "generated" || file?.omitted === "binary";
}

function openUnits(open: ReadonlyMap<string, readonly LedgerActivityRecord[]>, maxOpen: number): readonly WorkUnit[] {
  const groups = new Map<string, string[]>();
  for (const file of [...open.keys()].sort()) {
    const area = areaOf(file);
    const files = groups.get(area);
    if (files) files.push(file);
    else groups.set(area, [file]);
  }
  // Tests, docs, and stray files belong with the work they accompany.
  const merge = (from: string, into: string): void => {
    groups.set(into, [...(groups.get(into) ?? []), ...(groups.get(from) ?? [])]);
    groups.delete(from);
  };
  const bySize = (): readonly string[] =>
    [...groups].sort(([leftArea, left], [rightArea, right]) => right.length - left.length || compareText(leftArea, rightArea)).map(([area]) => area);
  for (const area of ["tests", "docs", "root"]) {
    const main = bySize().find((candidate) => !["tests", "docs", "root"].includes(candidate));
    if (main && groups.has(area)) merge(area, main);
  }
  for (const area of [...bySize()].reverse()) {
    if (groups.size === 1) break;
    if ((groups.get(area)?.length ?? 0) > 1 && groups.size <= maxOpen) continue;
    const target = bySize().find((candidate) => candidate !== area) as string;
    if (sharesRun(groups.get(area) ?? [], groups.get(target) ?? [], open) || groups.size > maxOpen) merge(area, target);
  }
  return [...groups].map(([area, files]) => ({
    key: `open:${area}`,
    edits: distinct(files.flatMap((file) => open.get(file) ?? [])),
    files: [...files].sort(),
  }));
}

function sharesRun(left: readonly string[], right: readonly string[], open: ReadonlyMap<string, readonly LedgerActivityRecord[]>): boolean {
  const runs = (files: readonly string[]): ReadonlySet<string> =>
    new Set(files.flatMap((file) => (open.get(file) ?? []).map((edit) => edit.activity.origin.run ?? edit.id)));
  const others = runs(right);
  return [...runs(left)].some((run) => others.has(run));
}

function distinct(items: readonly LedgerActivityRecord[]): readonly LedgerActivityRecord[] {
  return [...new Map(items.map((item) => [item.id, item])).values()].sort((left, right) => compareText(left.at, right.at) || compareText(left.clock, right.clock));
}

/**
 * Match units to receipts this session already has: first by commit, then by
 * the edits a receipt was made from, or its files when those edits expired,
 * then a receipt someone annotated before its first edit was recorded. A commit
 * left over can have a receipt from somewhere else.
 */
async function assignReceipts(
  ledger: Ledger,
  session: string,
  units: readonly WorkUnit[],
  existing: readonly LedgerReceipt[],
  activity: readonly LedgerActivityRecord[],
): Promise<readonly (LedgerReceipt | undefined)[]> {
  const assigned: (LedgerReceipt | undefined)[] = units.map(() => undefined);
  const used = new Set<string>();
  const take = (index: number, receipt: LedgerReceipt | undefined): void => {
    if (!receipt || used.has(receipt.id)) return;
    assigned[index] = receipt;
    used.add(receipt.id);
  };
  for (const [index, unit] of units.entries()) {
    const sha = unit.commit?.activity.commit?.sha;
    if (!sha) continue;
    const own = existing.filter((receipt) => receipt.fields.commits?.includes(sha));
    take(index, own.find((receipt) => isInForce(receipt.truth.status)) ?? own[0]);
  }
  const seen = new Set(activity.map((item) => item.id));
  const open = existing
    .filter((receipt) => (receipt.fields.commits ?? []).length === 0)
    .map((receipt) => ({ receipt, edits: (receipt.fields.summary ?? []).flatMap((item) => (item.basis === "observed" ? (item.evidence ?? []) : [])).filter((id) => seen.has(id)) }));
  const pairs = units.flatMap((unit, index) =>
    open.flatMap(({ receipt, edits }) => {
      const files = receipt.fields.files ?? [];
      // A commit can be recorded late, after newer edits to the same files already have a receipt.
      if (edits.length > 0 && !unit.edits.some((edit) => edits.includes(edit.id))) return [];
      const shared = files.filter((file) => unit.files.includes(file)).length;
      const run = receipt.fields.origin.run;
      const annotated = files.length === 0 && run !== undefined && unit.edits.some((edit) => edit.activity.origin.run === run);
      const score = shared > 0 ? 1 + shared : annotated ? unit.files.length / 10_000 : 0;
      return score > 0 ? [{ index, receipt, score }] : [];
    }),
  );
  for (const { index, receipt } of pairs.sort((left, right) => right.score - left.score || left.index - right.index)) {
    if (!assigned[index]) take(index, receipt);
  }
  for (const [index, unit] of units.entries()) {
    const sha = unit.commit?.activity.commit?.sha;
    if (!sha || assigned[index]) continue;
    take(index, (await ledger.recordsForCommit(sha)).find((receipt) => receipt.fields.origin.session !== session));
  }
  return assigned;
}

/** When a check began. It is recorded once it ends, and says how long it took. */
function begun({ at, activity }: LedgerActivityRecord): number {
  return Date.parse(at) - (activity.command?.durationMs ?? 0);
}

async function observedFields(
  ledger: Ledger,
  unit: WorkUnit,
  activity: readonly LedgerActivityRecord[],
  options: ConsolidateOptions,
): Promise<LedgerReceiptFields> {
  const last = unit.edits.at(-1) ?? unit.commit;
  const first = unit.edits[0] ?? unit.commit;
  if (!last || !first) throw new LedgerError("operational-error", "A unit of work has no activity");
  const files = new Set(unit.files);
  const position = new Map(activity.map((item, index) => [item.id, index]));
  const at = (item: LedgerActivityRecord): number => position.get(item.id) ?? 0;

  // A check counts for this work when all of it ran after the last edit and before the next one.
  const nextEdit = activity.find(
    (item) => at(item) > at(last) && item.activity.type === "edit" && !unit.edits.includes(item) && item.activity.files?.some((file) => files.has(file.path)),
  );
  const checks = activity.filter((item) => (item.activity.type === "test" || item.activity.type === "build") && item.activity.command);
  const relevant = checks.filter((item) => at(item) > at(last) && begun(item) >= Date.parse(last.at) && (!nextEdit || at(item) < at(nextEdit)));
  const latest = new Map(relevant.map((item) => [item.activity.command?.text ?? "", item]));
  const verification = [...latest.values()].map(
    (item): LedgerVerificationResult => ({
      command: item.activity.command?.text ?? "",
      outcome: item.activity.command?.outcome ?? "unknown",
      at: item.at,
      activity: item.id,
      ...(unit.commit?.activity.commit ? { commit: unit.commit.activity.commit.sha } : {}),
    }),
  );

  const evidence = [...unit.edits.slice(-20), ...(unit.commit ? [unit.commit] : [])].map((item) => item.id);
  const summary: LedgerStatement[] = [{ text: describeChange(unit), basis: "observed", evidence }];
  for (const passed of latest.values()) {
    if (passed.activity.command?.outcome !== "passed") continue;
    const failed = checks.filter(
      (item) => item.activity.command?.text === passed.activity.command?.text && item.activity.command?.outcome === "failed" && at(item) >= at(first) && at(item) < at(passed),
    );
    const edited = failed[0] && unit.edits.some((edit) => at(edit) > at(failed[0] as LedgerActivityRecord));
    if (failed.length === 0 || !edited) continue;
    summary.push({
      text: `\`${clip(passed.activity.command.text, 200)}\` failed ${failed.length === 1 ? "once" : `${failed.length} times`} during this work, then passed.`,
      basis: "observed",
      evidence: [...failed.slice(-5).map((item) => item.id), passed.id],
    });
  }

  const requests = activity.filter((item) => item.activity.type === "request" && at(item) < at(first));
  const request = requests.at(-1)?.activity.summary ?? activity.find((item) => item.activity.type === "request" && at(item) < at(last))?.activity.summary;
  const commit = unit.commit?.activity.commit;
  const pullRequests = activity.flatMap((item) => (item.activity.pullRequest && at(item) > at(first) ? [item.activity.pullRequest] : []));
  const branch = unit.commit?.activity.origin.branch;
  const landed =
    commit !== undefined &&
    ((branch !== undefined && (options.landedBranches ?? ["main", "master"]).includes(branch)) || pullRequests.some((item) => item.state === "merged"));
  const verified = verification.some((item) => item.outcome === "passed") && !verification.some((item) => item.outcome === "failed");
  const outcome: LedgerReceiptOutcome = landed ? "landed" : commit || verified ? "completed" : "attempted";
  const areas = areasOf(unit.files);
  const relations: LedgerRelation[] = [];
  for (const sha of commit?.reverts ?? []) {
    for (const reverted of await ledger.recordsForCommit(sha)) relations.push({ type: "reverts", target: reverted.id, note: clip(commit?.subject ?? "", 500) });
  }
  const symbols = [...new Set(unit.edits.flatMap((edit) => (edit.activity.files ?? []).filter((file) => files.has(file.path)).flatMap((file) => file.symbols ?? [])))].slice(0, 200);
  const runs = new Set(unit.edits.map((edit) => edit.activity.origin.run));
  const commands = activity.filter((item) => item.activity.command && (runs.has(item.activity.origin.run) || relevant.includes(item))).length;
  return {
    title: commit ? clip(commit.subject, 200) : request ? clip(request, 100) : `Changes to ${areas.slice(0, 3).join(", ") || "the project"}`,
    outcome,
    origin: last.activity.origin,
    ...(request ? { request } : {}),
    summary,
    areas,
    files: unit.files.slice(0, 1_000),
    ...(symbols.length > 0 ? { symbols } : {}),
    ...(verification.length > 0 ? { verification } : {}),
    ...(commit ? { commits: [commit.sha] } : {}),
    ...(pullRequests.length > 0 ? { pullRequests: [...new Set(pullRequests.map((item) => item.url))] } : {}),
    ...(relations.length > 0 ? { relations } : {}),
    startedAt: first.at,
    completedAt: [unit.commit?.at, last.at, ...verification.map((item) => item.at)].filter((value): value is string => value !== undefined).sort().at(-1),
    activity: { edits: unit.edits.length, commands, files: unit.files.length },
  };
}

function describeChange(unit: WorkUnit): string {
  const files = new Set(unit.files);
  let additions = 0;
  let deletions = 0;
  for (const item of unit.commit?.activity.files ? [unit.commit] : unit.edits) {
    for (const file of item.activity.files ?? []) {
      if (!files.has(file.path)) continue;
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
  }
  const lines = additions + deletions > 0 ? ` (+${additions} -${deletions})` : "";
  const edits = unit.edits.length > 1 ? ` in ${unit.edits.length} edits` : "";
  return `Changed ${unit.files.length} ${unit.files.length === 1 ? "file" : "files"}${lines}${edits}.`;
}

export interface AnnotateInput {
  readonly origin: LedgerOrigin;
  readonly title?: string;
  readonly outcome?: LedgerReceiptOutcome;
  readonly summary?: readonly string[];
  readonly why?: readonly string[];
  readonly decisions?: readonly string[];
  readonly alternatives?: readonly LedgerAlternative[];
  readonly invariants?: readonly string[];
  readonly failedApproaches?: readonly string[];
  readonly followUps?: readonly LedgerFollowUp[];
  readonly relations?: readonly LedgerRelation[];
  /** Statements are the writer's own account by default. */
  readonly basis?: "authored" | "inferred";
}

/**
 * Add an explanation to the receipt of the work in progress. Without a
 * reference it goes to the current run's receipt, creating one that
 * consolidation later fills with what was observed.
 */
export async function annotateReceipt(ledger: Ledger, input: AnnotateInput, ref?: string): Promise<LedgerReceipt> {
  const { origin } = input;
  const scope = origin.run ?? origin.session ?? origin.thread;
  if (!ref && !scope) throw new LedgerError("invalid-argument", "Name a receipt, or a run or session to annotate");
  const id = ref ? undefined : stableId("rcp", ["annotated", origin.session ?? "", scope as string]);
  let receipt = ref
    ? await ledger.record(ref)
    : ((await ledger.record(id as string)) ?? (await latestInRun(ledger, origin)));
  if (ref && receipt?.kind !== "receipt") throw new LedgerError("record-not-found", `No receipt ${ref}`, { record: ref });
  receipt ??= await ledger.addReceipt(
    { title: input.title ?? "Work in progress", outcome: input.outcome ?? "attempted", origin, ...(input.title ? {} : { draftTitle: true }) },
    { id },
  );
  const fields = (receipt as LedgerReceipt).fields;
  const basis = input.basis ?? "authored";
  const add = (current: readonly LedgerStatement[] | undefined, texts: readonly string[] | undefined): readonly LedgerStatement[] | undefined => {
    const fresh = (texts ?? []).map((text) => text.trim()).filter((text) => text && !current?.some((item) => item.text === text));
    return fresh.length > 0 ? [...(current ?? []), ...fresh.map((text) => ({ text, basis }))] : current;
  };
  const followUps = new Map([...(fields.followUps ?? []), ...(input.followUps ?? [])].map((item) => [item.text, item]));
  const relations = new Map([...(fields.relations ?? []), ...(input.relations ?? [])].map((item) => [`${item.type}:${item.target}`, item]));
  const alternatives = new Map([...(fields.alternatives ?? []), ...(input.alternatives ?? [])].map((item) => [item.option, item]));
  const patch = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    summary: add(fields.summary, input.summary),
    why: add(fields.why, input.why),
    decisions: add(fields.decisions, input.decisions),
    invariants: add(fields.invariants, input.invariants),
    failedApproaches: add(fields.failedApproaches, input.failedApproaches),
    ...(followUps.size > 0 ? { followUps: [...followUps.values()] } : {}),
    ...(relations.size > 0 ? { relations: [...relations.values()] } : {}),
    ...(alternatives.size > 0 ? { alternatives: [...alternatives.values()] } : {}),
  };
  const present = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  return (await ledger.revise(receipt.id, present, { origin })) as LedgerReceipt;
}

async function latestInRun(ledger: Ledger, origin: LedgerOrigin): Promise<LedgerReceipt | undefined> {
  if (!origin.run || !origin.session) return undefined;
  const { items } = await ledger.records({ kind: "receipt", session: origin.session, limit: 20 });
  return items.find((item): item is LedgerReceipt => item.kind === "receipt" && item.fields.origin.run === origin.run);
}
