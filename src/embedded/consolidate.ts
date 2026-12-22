import { LedgerError } from "../machine.js";
import { canonicalJson, compareText, stableId } from "./identity.js";
import { yieldToHost } from "./indexing.js";
import type { Ledger, LedgerActivityRecord } from "./ledger.js";
import type {
  LedgerAlternative,
  LedgerEvidenceRef,
  LedgerFollowUp,
  LedgerOrigin,
  LedgerReceiptActivity,
  LedgerReceiptFields,
  LedgerReceiptOutcome,
  LedgerRelation,
  LedgerStatement,
  LedgerVerificationResult,
} from "./model.js";
import { isInForce, type LedgerReceipt } from "./project.js";
import { consolidator, isConsolidator, joinChecks, observedOutcome } from "./receipt.js";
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
  readonly commit?: LedgerActivityRecord;
  readonly edits: readonly LedgerActivityRecord[];
  readonly files: readonly string[];
  /** The commit names all of its files, so nobody can know better which ones they are. */
  readonly exact?: boolean;
}

/** Most activity one run looks at. What is older has receipts already. */
const maxActivity = 20_000;

/**
 * Turn a session's activity into receipts, without calling a model. A commit
 * closes a unit of work, and edits that are not committed are grouped by the
 * part of the project they touch. Running it again updates the same receipts,
 * and it only ever replaces what it observed, never what someone wrote.
 *
 * Receipts are kept for good, so a revision has to earn its place: one is
 * written when the receipt would say something else, and a receipt that keeps
 * changing is brought up to date less and less often.
 */
export async function consolidateSession(ledger: Ledger, options: ConsolidateOptions): Promise<readonly LedgerReceipt[]> {
  const view = new SessionView(await sessionActivity(ledger, options.session), options);
  const units = workUnits(view.items, options.maxOpenReceipts ?? 6);
  const existing = await sessionReceipts(ledger, options.session);
  const assigned = await assignReceipts(ledger, view, units, existing);
  // Uncommitted work is grouped together, so work that expired here can change what belongs to what.
  let grouped = true;
  for (const { fields } of existing) if (grouped && (fields.commits ?? []).length === 0) grouped = await view.holds(ledger, fields);
  const taken = new Set([...existing, ...assigned].flatMap((receipt) => receipt?.id ?? []));
  const receipts: LedgerReceipt[] = [];
  /** The receipt each edit is part of now. */
  const owners = new Map<string, LedgerReceipt>();
  // One receipt that cannot be written must not keep the others from it.
  const problems: unknown[] = [];
  const attempt = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof LedgerError && error.code === "history-erased")) problems.push(error);
    }
  };
  for (const [index, unit] of units.entries()) {
    if (index % 50 === 49) await yieldToHost();
    await attempt(async () => {
      let receipt = assigned[index];
      if (receipt) receipt = await refresh(ledger, view, receipt.id, unit, unit.commit !== undefined || grouped);
      else if (!isErased(ledger, view, unit) && (unit.commit || grouped || !isCovered(view, unit, existing))) {
        const id = newReceiptId(options.session, unit, taken);
        taken.add(id);
        receipt = (await ledger.record(id)) ? await refresh(ledger, view, id, unit, false) : await create(ledger, id, await view.observe(ledger, unit));
      }
      if (!receipt) return;
      receipts.push(receipt);
      for (const edit of unit.edits) owners.set(edit.id, receipt);
    });
  }
  const used = new Set(assigned.flatMap((receipt) => receipt?.id ?? []));
  const left = existing.filter((receipt) => (receipt.fields.commits ?? []).length === 0 && isInForce(receipt.truth.status) && !used.has(receipt.id));
  for (const receipt of left) await attempt(() => settleLeftover(ledger, view, receipt, grouped, owners));
  const seen = new Set<string>();
  const shared = new Set(units.flatMap((unit) => unit.commit?.activity.commit?.sha ?? []));
  for (const { fields, truth } of existing) {
    if (!isInForce(truth.status)) continue;
    for (const sha of fields.commits ?? []) (seen.has(sha) ? shared : seen).add(sha);
  }
  for (const sha of shared) await attempt(() => retireDuplicates(ledger, sha));
  if (problems.length > 0) throw problems[0];
  return receipts;
}

const commitReceiptId = (sha: string): string => stableId("rcp", ["commit", sha]);
const editReceiptId = (session: string, edit: string | undefined, attempt = 0): string =>
  stableId("rcp", ["session", session, edit ?? "", ...(attempt > 0 ? [String(attempt)] : [])]);
const annotatedReceiptId = (session: string | undefined, scope: string, attempt = 0): string =>
  stableId("rcp", ["annotated", session ?? "", scope, ...(attempt > 0 ? [String(attempt)] : [])]);

/** Computers that see the same work give its receipt the same id. Two units of work never share one. */
function newReceiptId(session: string, unit: WorkUnit, taken: ReadonlySet<string>): string {
  const sha = unit.commit?.activity.commit?.sha;
  if (sha && !taken.has(commitReceiptId(sha))) return commitReceiptId(sha);
  for (let attempt = 0; ; attempt += 1) {
    const id = editReceiptId(session, unit.edits[0]?.id, attempt);
    if (!taken.has(id)) return id;
  }
}

/** Whether someone erased the receipt of this work. It must not come back under another id. */
function isErased(ledger: Ledger, view: SessionView, unit: WorkUnit): boolean {
  const { records } = ledger.erasures;
  if (records.size === 0) return false;
  const sha = unit.commit?.activity.commit?.sha;
  if (sha && records.has(commitReceiptId(sha))) return true;
  if (unit.edits.some((edit) => records.has(editReceiptId(view.session, edit.id)))) return true;
  // One that an agent wrote stands for the first work of its run.
  return unit.edits.some(({ id, activity: { origin } }) => origin.run !== undefined && view.firstEditOf(origin.run) === id && records.has(annotatedReceiptId(origin.session, origin.run)));
}

/**
 * Whether receipts already say what this uncommitted work does. A computer
 * that lost part of the activity can group it in a way they do not match.
 */
function isCovered(view: SessionView, unit: WorkUnit, receipts: readonly LedgerReceipt[]): boolean {
  return unit.files.every((file) => {
    const edited = view.lastEditOf([file])?.at ?? "";
    return receipts.some(({ fields }) => (fields.editedAt ?? "") >= edited && fields.files?.includes(file));
  });
}

/**
 * One commit can end up with several receipts: a computer that pulls it can
 * write one before it hears of the conversation that made it, and two computers
 * can sum up one conversation differently. Keep the one that knows most, and
 * say that it took the place of the others.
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
    if (!isInForce(other.truth.status)) continue;
    // One that no longer holds cannot replace anything.
    const [kept] = receipts.filter((one) => isBetter(one, other) && isInForce(one.truth.status)).sort((left, right) => compareText(left.id, right.id));
    if (kept) await replaceReceipt(ledger, kept.id, other, "Both describe one commit.");
  }
}

const mergedNote = "Its edits are part of this work.";

/**
 * Work that had a receipt of its own can become part of other work, once it is
 * committed or grouped together. The old receipt would go on saying that it is
 * unfinished, or that its checks passed.
 */
async function settleLeftover(ledger: Ledger, view: SessionView, { id, conflicts }: LedgerReceipt, grouped: boolean, owners: ReadonlyMap<string, LedgerReceipt>): Promise<void> {
  if (conflicts.length > 0) return;
  const receipt = (await ledger.record(id)) as LedgerReceipt;
  const { fields } = receipt;
  const edits = view.editsBehind(fields);
  const found = edits.map((edit) => owners.get(edit)?.id);
  if (grouped && edits.length > 0 && (await view.holds(ledger, fields)) && !found.includes(undefined)) {
    const count = (owner: string | undefined): number => found.filter((other) => other === owner).length;
    const [owner] = [...new Set(found)].sort((left, right) => count(right) - count(left) || compareText(left ?? "", right ?? ""));
    return replaceReceipt(ledger, owner as string, receipt, mergedNote);
  }
  await withoutStaleChecks(ledger, receipt, view.lastEditOf(fields.files ?? [])?.at);
}

/** Say that one receipt took another one's place. What someone wrote in it still holds. */
async function replaceReceipt(ledger: Ledger, id: string, other: LedgerReceipt, note: string): Promise<void> {
  const kept = (await ledger.record(id)) as LedgerReceipt;
  const relations = kept.fields.relations ?? [];
  // Someone may have judged the other one since. Saying it again would not change that.
  const said = relations.some((relation) => (relation.type === "supersedes" || relation.type === "partially-supersedes") && relation.target === other.id);
  if (said || relations.length >= maxRelations || kept.conflicts.length > 0 || !isInForce(kept.truth.status) || kept.fields.authored?.includes("relations")) return;
  await ledger.revise(id, { relations: [...relations, { type: isUntouched(other) ? "supersedes" : "partially-supersedes", target: other.id, note }] }, { origin: consolidator });
}

/** Whether consolidation wrote all of a receipt. */
function isUntouched({ fields }: LedgerReceipt): boolean {
  const written = [fields.authored, fields.summary, fields.why, fields.decisions, fields.invariants, fields.failedApproaches, fields.followUps, fields.alternatives];
  return written.every((items) => (items ?? []).length === 0);
}

/** What the activity of one unit of work says about it. */
interface Observation {
  readonly origin: LedgerOrigin;
  readonly request?: string;
  readonly subject?: string;
  /** The files the receipt is about, which its checks have to come after. */
  readonly files: readonly string[];
  readonly symbols: readonly string[];
  readonly commits: readonly string[];
  readonly pullRequests: readonly string[];
  readonly relations: readonly LedgerRelation[];
  readonly landed: boolean;
  readonly verification: readonly LedgerVerificationResult[];
  readonly startedAt: string;
  readonly editedAt?: string;
  readonly completedAt: string;
  readonly activity: LedgerReceiptActivity;
  /** The activity it rests on. */
  readonly evidence: readonly string[];
}

const maxRelations = 200;
const maxEvidence = 200;
/** Edits a receipt points to, besides the first. */
const shownEdits = 10;

async function create(ledger: Ledger, id: string, seen: Observation): Promise<LedgerReceipt> {
  const fields = combine({ title: "", outcome: "attempted", origin: seen.origin }, seen, { replace: true, several: false });
  return ledger.addReceipt({ ...present(fields), authored: [] }, { id, at: seen.completedAt });
}

/** A list without anything in it is left out. */
function present<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, Array.isArray(value) && value.length === 0 ? undefined : value])) as T;
}

/**
 * Bring a receipt up to date with what this conversation did. Part of its
 * activity can have expired here, and another conversation can have worked on
 * the same commit. Whoever still sees everything behind the receipt says what
 * is in it. Anyone else only adds to it, and only when they have news, so
 * computers that kept different things do not keep correcting each other. A
 * receipt that stands for several commits only grows as well.
 */
async function refresh(ledger: Ledger, view: SessionView, id: string, unit: WorkUnit, grouped: boolean): Promise<LedgerReceipt> {
  const receipt = (await ledger.record(id)) as LedgerReceipt;
  // Someone has to settle concurrent edits first; the next run picks the changes up.
  if (receipt.conflicts.length > 0) return receipt;
  const { fields } = receipt;
  const theirs = fields.origin.session !== view.session;
  // Having seen someone else's commit adds nothing to what they wrote about it.
  if (theirs && unit.edits.length === 0) return receipt;
  const several = (fields.commits?.length ?? 0) > 1;
  const replace = !theirs && !several && grouped && (await view.holds(ledger, fields));
  const files = fields.authored?.includes("files") ? (fields.files ?? []) : replace || (unit.exact && !several) ? unit.files : union(fields.files, unit.files);
  const seen = await view.observe(ledger, unit, files);
  if (!replace && !theirs && !several && !hasNews(fields, seen)) return withoutStaleChecks(ledger, receipt, view.lastEditOf(fields.files ?? [], unit.commit)?.at);

  const next = ledger.sanitize(combine(fields, seen, { replace, several, view }));
  if (fields.authored?.includes("outcome")) next.outcome = await authoredOutcome(ledger, receipt, seen);
  const changed = (Object.keys(next) as (keyof LedgerReceiptFields)[]).filter((name) => !isSame(name, next[name], fields[name]));
  if (!(await isWorthWriting(ledger, receipt, next, changed))) return receipt;
  const patch = present(Object.fromEntries(changed.map((name) => [name, next[name]])));
  const { thread, session, run } = seen.origin;
  return (await ledger.revise(receipt.id, patch, { origin: { ...consolidator, thread, session, run }, at: seen.completedAt })) as LedgerReceipt;
}

/** Whether a computer that no longer sees everything behind a receipt has something to add to it. */
function hasNews(fields: LedgerReceiptFields, seen: Observation): boolean {
  return (
    seen.completedAt > (fields.completedAt ?? "") ||
    (seen.landed && fields.outcome !== "landed") ||
    seen.commits.some((sha) => !fields.commits?.includes(sha)) ||
    seen.pullRequests.some((url) => !fields.pullRequests?.includes(url))
  );
}

/** Take back that work was checked when it was edited since. This needs no more than that one edit, so anyone can do it. */
async function withoutStaleChecks(ledger: Ledger, receipt: LedgerReceipt, edited: string | undefined): Promise<LedgerReceipt> {
  const { fields } = receipt;
  const editedAt = latest(fields.editedAt, edited);
  const verification = joinChecks(fields.verification ?? [], editedAt);
  if (observedOutcome(fields) !== "passed" || observedOutcome({ ...fields, verification, editedAt }) === "passed") return receipt;
  const unfinished = fields.outcome === "completed" && !fields.commits?.length && !fields.authored?.includes("outcome");
  const patch = { editedAt, verification: verification.length > 0 ? verification : undefined, ...(unfinished ? { outcome: "attempted" as const } : {}) };
  return (await ledger.revise(receipt.id, patch, { origin: consolidator })) as LedgerReceipt;
}

/** What a receipt should say. Everything here gives the same result when it is done again, in any order. */
function combine(
  fields: LedgerReceiptFields,
  seen: Observation,
  { replace, several, view }: { readonly replace: boolean; readonly several: boolean; readonly view?: SessionView },
): { -readonly [Name in keyof LedgerReceiptFields]: LedgerReceiptFields[Name] } {
  const keeps = (name: keyof LedgerReceiptFields): boolean => fields.authored?.includes(name) === true;
  const files = keeps("files") ? (fields.files ?? []) : withinLimits(seen.files);
  const editedAt = replace ? seen.editedAt : latest(fields.editedAt, seen.editedAt);
  const earlier = (fields.verification ?? []).filter((item) => !replace || item.activity === undefined);
  const verification = joinChecks([...earlier, ...seen.verification], editedAt);
  const commits = keeps("commits") ? (fields.commits ?? []) : union(fields.commits, seen.commits);
  const request = keeps("request") ? fields.request : replace ? seen.request : (fields.request ?? seen.request);
  const areas = keeps("areas") ? (fields.areas ?? []) : areasOf(files).map((area) => area.slice(0, 200));
  const relations = new Map([...(fields.relations ?? []), ...(keeps("relations") ? [] : seen.relations)].map((relation) => [`${relation.type}:${relation.target}`, relation]));
  const evidence = (fields.evidence ?? []).filter((item) => item.kind !== "activity" || !view?.sees(item.ref));
  const refs = new Map([...evidence, ...seen.evidence.map((ref): LedgerEvidenceRef => ({ kind: "activity", ref }))].map((item) => [canonicalJson(item), item]));
  const landed = seen.landed || (fields.outcome === "landed" && !keeps("outcome"));
  const verified = observedOutcome({ ...fields, verification, editedAt }) === "passed";
  const counts = [fields.activity, seen.activity].filter((item) => item !== undefined);
  const most = (name: keyof LedgerReceiptActivity): number => Math.max(...counts.map((item) => item[name] ?? 0));
  const title = seen.subject ?? (request ? clip(request, 100) : `Changes to ${areas.slice(0, 3).join(", ") || "the project"}`);
  return {
    title: keeps("title") || several ? fields.title : title,
    outcome: keeps("outcome") ? fields.outcome : landed ? "landed" : commits.length > 0 || verified ? "completed" : "attempted",
    origin: fields.origin,
    request,
    areas,
    files,
    symbols: keeps("symbols") ? fields.symbols : (replace ? seen.symbols : union(fields.symbols, seen.symbols)).slice(0, 200),
    verification,
    commits,
    pullRequests: keeps("pullRequests") ? fields.pullRequests : union(fields.pullRequests, seen.pullRequests).slice(0, 200),
    relations: [...relations.values()].slice(0, Math.max(maxRelations, fields.relations?.length ?? 0)),
    evidence: [...refs.values()].slice(0, Math.max(maxEvidence, evidence.length)),
    startedAt: replace ? seen.startedAt : [fields.startedAt, seen.startedAt].filter((value) => value !== undefined).sort()[0],
    editedAt,
    completedAt: latest(fields.completedAt, seen.completedAt),
    activity: replace ? seen.activity : { edits: most("edits"), commands: most("commands"), files: most("files"), additions: most("additions"), deletions: most("deletions") },
  };
}

/**
 * Only the person or agent who said how far the work got can take it back.
 * That it reached the main branch later is news and no contradiction, unless
 * they had already seen it there.
 */
async function authoredOutcome(ledger: Ledger, { id, fields: { outcome } }: LedgerReceipt, seen: Observation): Promise<LedgerReceiptOutcome> {
  if (!seen.landed || outcome === "landed" || outcome === "abandoned") return outcome;
  const known = (await ledger.revisions(id)).some(({ fields }) => "outcome" in fields && fields.outcome === "landed");
  return known ? outcome : "landed";
}

const listFields: readonly string[] = ["files", "areas", "symbols", "commits", "pullRequests", "relations", "evidence"];

function isSame(name: string, left: unknown, right: unknown): boolean {
  const text = (value: unknown): string => {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) return "";
    // The order of a list says nothing, and two computers can have built it in another one.
    return listFields.includes(name) ? [...(value as readonly unknown[])].map((item) => canonicalJson(item)).sort().join("\n") : canonicalJson(value);
  };
  return text(left) === text(right);
}

/** Fields whose change alone is not worth a revision that is kept for good. */
const quietFields: readonly string[] = ["activity", "evidence", "startedAt", "editedAt", "completedAt"];

const dayMs = 86_400_000;
/** What revising one receipt may add up to: this much, and a few times what it says now. */
const freeBytes = 24 * 1024;
const revisionsWorth = 4;

async function isWorthWriting(ledger: Ledger, { id, fields }: LedgerReceipt, next: LedgerReceiptFields, changed: readonly string[]): Promise<boolean> {
  if (changed.length === 0) return false;
  // What would mislead is corrected at once, and what happens to a receipt only a few times is always written.
  if (observedOutcome(fields) === "passed" && observedOutcome(next) !== "passed") return true;
  if (changed.includes("commits") || (changed.includes("outcome") && next.outcome === "landed")) return true;
  if (Date.parse(next.completedAt ?? "") - Date.parse(fields.completedAt ?? "") >= dayMs) return true;
  const results = ({ verification = [] }: LedgerReceiptFields): string => verification.map((item) => `${item.command}\n${item.outcome}`).sort().join("\n");
  const tells = changed.some((name) => !quietFields.includes(name) && (name !== "verification" || results(fields) !== results(next)));
  if (!tells && (next.activity?.edits ?? 0) < 2 * (fields.activity?.edits ?? 0)) return false;
  const size = JSON.stringify(next).length;
  const spent = (await ledger.revisions(id)).reduce((sum, revision) => sum + (isConsolidator(revision.by) ? JSON.stringify(revision.fields).length : 0), 0);
  return spent + size <= freeBytes + revisionsWorth * size;
}

function latest(left: string | undefined, right: string | undefined): string | undefined {
  return (left ?? "") > (right ?? "") ? left : right;
}

function union(left: readonly string[] | undefined, right: readonly string[]): readonly string[] {
  return [...new Set([...(left ?? []), ...right])];
}

/** A change can touch more files than one receipt should list. */
function withinLimits(files: readonly string[]): readonly string[] {
  let bytes = 0;
  const end = files.findIndex((file, index) => index >= 1_000 || (bytes += Buffer.byteLength(file) + 3) > 100_000);
  return end < 0 ? files : files.slice(0, end);
}

async function sessionActivity(ledger: Ledger, session: string): Promise<readonly LedgerActivityRecord[]> {
  const items: LedgerActivityRecord[] = [];
  for (let cursor: string | undefined; items.length < maxActivity; ) {
    const page = await ledger.activity({ session, limit: 500, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
    await yieldToHost();
  }
  // A host can report a turn's edits and commands after the fact, so go by when they happened.
  return items.sort((left, right) => compareText(happened(left), happened(right)) || compareText(left.clock, right.clock));
}

async function sessionReceipts(ledger: Ledger, session: string): Promise<readonly LedgerReceipt[]> {
  const receipts: LedgerReceipt[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await ledger.records({ kind: "receipt", session, limit: 500, order: "oldest", ...(cursor ? { cursor } : {}) });
    receipts.push(...(page.items as readonly LedgerReceipt[]));
    if (!page.next) return receipts;
    cursor = page.next;
    await yieldToHost();
  }
}

/** Git dates commits in whole seconds, so one comes after whatever else happened in its second. */
function happened({ at, activity }: LedgerActivityRecord): string {
  return activity.commit ? at.replace(/\.000Z$/, ".999Z") : at;
}

/** The activity of one conversation that this computer still has, in the order it happened. */
class SessionView {
  readonly session: string;
  private readonly position: ReadonlyMap<string, number>;
  /** Events that recorded something another one in this view shows. */
  private readonly hidden = new Set<string>();
  private readonly keys: ReadonlySet<string>;
  private readonly landedBranches: readonly string[];
  /** For each position, how many commands came before it, and the last request that did. */
  private readonly commands: readonly number[];
  private readonly requests: readonly (LedgerActivityRecord | undefined)[];
  private readonly pullRequests: readonly PullRequestStory[];
  private readonly firstEdits = new Map<string, string>();

  constructor(
    readonly items: readonly LedgerActivityRecord[],
    options: ConsolidateOptions,
  ) {
    this.session = options.session;
    this.landedBranches = options.landedBranches ?? ["main", "master"];
    this.position = new Map(items.map((item, index) => [item.id, index]));
    this.keys = new Set(items.flatMap((item) => item.activity.key ?? []));
    const commands: number[] = [];
    const requests: (LedgerActivityRecord | undefined)[] = [];
    let count = 0;
    let request: LedgerActivityRecord | undefined;
    for (const item of items) {
      commands.push(count);
      requests.push(request);
      if (item.activity.command) count += 1;
      if (item.activity.type === "request") request = item;
      const { run } = item.activity.origin;
      if (item.activity.type === "edit" && run !== undefined && !this.firstEdits.has(run)) this.firstEdits.set(run, item.id);
    }
    this.commands = [...commands, count];
    this.requests = [...requests, request];
    this.pullRequests = pullRequestStories(items);
  }

  /** The first edit of a run. */
  firstEditOf(run: string): string | undefined {
    return this.firstEdits.get(run);
  }

  sees(id: string): boolean {
    return this.position.has(id) || this.hidden.has(id);
  }

  /** Whether all the activity behind a receipt is here. */
  async holds(ledger: Ledger, { evidence = [], verification = [] }: LedgerReceiptFields): Promise<boolean> {
    if (evidence.length >= maxEvidence) return false;
    for (const id of [...evidence.flatMap((item) => (item.kind === "activity" ? [item.ref] : [])), ...verification.flatMap((item) => item.activity ?? [])]) {
      if (this.sees(id)) continue;
      // Two computers can record one commit, and a receipt can point to the record that is not shown.
      const activity = (await ledger.activityById(id))?.activity;
      if (!activity?.key || activity.origin.session !== this.session || !this.keys.has(activity.key)) return false;
      this.hidden.add(id);
    }
    return true;
  }

  /** The edits a receipt points to, as far as they are here. */
  editsBehind({ evidence = [] }: LedgerReceiptFields): readonly string[] {
    return evidence.flatMap(({ kind, ref }) => (kind === "activity" && this.items[this.position.get(ref) ?? -1]?.activity.type === "edit" ? [ref] : []));
  }

  /** The last edit to any of these files, up to a commit if there is one. */
  lastEditOf(files: Iterable<string>, commit?: LedgerActivityRecord): LedgerActivityRecord | undefined {
    const names = new Set(files);
    for (let index = (commit ? this.at(commit) : this.items.length) - 1; index >= 0; index -= 1) {
      const item = this.items[index] as LedgerActivityRecord;
      if (item.activity.type === "edit" && item.activity.files?.some((file) => names.has(file.path))) return item;
    }
    return undefined;
  }

  private at(item: LedgerActivityRecord): number {
    return this.position.get(item.id) ?? 0;
  }

  /** What happened for one unit of work, in a receipt that is about these files. */
  async observe(ledger: Ledger, unit: WorkUnit, about: readonly string[] = unit.files): Promise<Observation> {
    const files = new Set(unit.files);
    // They can have been edited for an earlier commit too, which a check has to come after as well.
    const edited = this.lastEditOf(about, unit.commit);
    const last = edited ?? unit.commit ?? unit.edits.at(-1);
    const first = unit.edits[0] ?? unit.commit;
    if (!last || !first) throw new LedgerError("operational-error", "A unit of work has no activity");
    const commit = unit.commit?.activity.commit;
    const end = this.windowEnd(unit);
    const checks = this.checks(unit, first, last, end);
    const request = this.requests[this.at(first)] ?? this.requests[this.at(last)];
    const story = unit.commit ? this.pullRequestOf(unit.commit) : undefined;
    const branch = unit.commit?.activity.origin.branch;
    const relations: LedgerRelation[] = [];
    for (const sha of commit?.reverts ?? []) {
      for (const reverted of await ledger.recordsForCommit(sha)) relations.push({ type: "reverts", target: reverted.id, note: clip(commit?.subject ?? "", 500) });
    }
    const symbols = new Set(unit.edits.flatMap((edit) => (edit.activity.files ?? []).filter((file) => files.has(file.path)).flatMap((file) => file.symbols ?? [])));
    // What was recorded first is the first to expire, so while that is here all of it is.
    const earliest = unit.edits.reduce((one, other) => (other.clock < one.clock ? other : one), first);
    const evidence = [request, first, earliest, ...unit.edits.slice(-shownEdits), edited, unit.commit];
    const times = [first.at, last.at, unit.commit?.at, ...checks.map((item) => item.at)].filter((value) => value !== undefined);
    return {
      origin: (unit.edits.at(-1) ?? first).activity.origin,
      ...(request ? { request: request.activity.summary } : {}),
      ...(commit ? { subject: clip(commit.subject, 200) || `Commit ${commit.sha.slice(0, 10)}` } : {}),
      files: about,
      symbols: [...symbols],
      commits: commit ? [commit.sha] : [],
      pullRequests: story ? [story.url] : [],
      relations,
      landed: commit !== undefined && ((branch !== undefined && this.landedBranches.includes(branch)) || story?.mergedAt !== undefined),
      verification: checks.map((item) => this.result(item, unit, first)),
      startedAt: first.at,
      ...(edited ? { editedAt: edited.at } : {}),
      completedAt: times.sort().at(-1) as string,
      activity: { edits: unit.edits.length, commands: (this.commands[end] as number) - (this.commands[this.at(first)] as number), files: unit.files.length, ...lineCounts(unit, files) },
      evidence: [...new Set(evidence.flatMap((item) => item?.id ?? []))],
    };
  }

  /** Where the checks of a unit of work end. Once it is committed, what runs after the next edit tests other work as well. */
  private windowEnd({ commit }: WorkUnit): number {
    if (!commit) return this.items.length;
    let end = this.at(commit) + 1;
    while (end < this.items.length && this.items[end]?.activity.type !== "edit") end += 1;
    return end;
  }

  /** The latest run of each check that began after the last edit. */
  private checks(unit: WorkUnit, first: LedgerActivityRecord, last: LedgerActivityRecord, end: number): readonly LedgerActivityRecord[] {
    const latest = new Map<string, LedgerActivityRecord>();
    for (const item of this.items.slice(this.at(last) + 1, end)) {
      if (isCheck(item) && begun(item) >= Date.parse(last.at)) latest.set(item.activity.command?.text ?? "", item);
    }
    return [...latest.values()];
  }

  private result(item: LedgerActivityRecord, unit: WorkUnit, first: LedgerActivityRecord): LedgerVerificationResult {
    const { text = "", outcome = "unknown" } = item.activity.command ?? {};
    const failed =
      outcome === "passed"
        ? this.items.slice(this.at(first), this.at(item)).filter((other) => isCheck(other) && other.activity.command?.text === text && other.activity.command.outcome === "failed")
        : [];
    // It was fixed by an edit, or it is just unreliable.
    const edited = failed[0] !== undefined && unit.edits.some((edit) => this.at(edit) > this.at(failed[0] as LedgerActivityRecord));
    const sha = unit.commit?.activity.commit?.sha;
    return {
      command: text,
      outcome,
      at: new Date(begun(item)).toISOString(),
      activity: item.id,
      ...(sha ? { commit: sha } : {}),
      ...(edited ? { failures: failed.length } : {}),
    };
  }

  /** The pull request a commit went into: one that was open then, or the next one opened from its branch. */
  private pullRequestOf(commit: LedgerActivityRecord): PullRequestStory | undefined {
    const position = this.at(commit);
    const { branch } = commit.activity.origin;
    const matches = this.pullRequests.filter((story) => branch === undefined || story.branch === undefined || story.branch === branch);
    const open = matches.filter((story) => story.openedAt < position && (story.closedAt ?? Infinity) > position);
    if (open.length > 0) return open.at(-1);
    return branch !== undefined && this.landedBranches.includes(branch) ? undefined : matches.find((story) => story.openedAt > position);
  }
}

interface PullRequestStory {
  readonly url: string;
  readonly branch?: string;
  /** Positions in the conversation. */
  readonly openedAt: number;
  closedAt?: number;
  mergedAt?: number;
}

function pullRequestStories(items: readonly LedgerActivityRecord[]): readonly PullRequestStory[] {
  const stories = new Map<string, PullRequestStory>();
  for (const [index, { activity }] of items.entries()) {
    if (!activity.pullRequest) continue;
    const { url, state } = activity.pullRequest;
    const { branch } = activity.origin;
    const story = stories.get(url) ?? { url, openedAt: index, ...(branch ? { branch } : {}) };
    stories.set(url, story);
    if (state === "open") delete story.closedAt;
    else story.closedAt = index;
    if (state === "merged") story.mergedAt = index;
  }
  return [...stories.values()];
}

function isCheck({ activity }: LedgerActivityRecord): boolean {
  return (activity.type === "test" || activity.type === "build") && Boolean(activity.command?.text);
}

/** When a check began. It is recorded once it ends, and says how long it took. */
function begun({ at, activity }: LedgerActivityRecord): number {
  return Date.parse(at) - (activity.command?.durationMs ?? 0);
}

function lineCounts(unit: WorkUnit, files: ReadonlySet<string>): Pick<LedgerReceiptActivity, "additions" | "deletions"> {
  let additions = 0;
  let deletions = 0;
  for (const item of unit.commit?.activity.files ? [unit.commit] : unit.edits) {
    for (const file of item.activity.files ?? []) {
      if (!files.has(file.path)) continue;
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
  }
  return { additions, deletions };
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
      units.push({ commit: item, edits, files: type === "merge" ? claimed.filter((file) => open.has(file)) : claimed, exact: type === "commit" && !cut });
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
  return [...groups.values()].map((files) => ({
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
  view: SessionView,
  units: readonly WorkUnit[],
  existing: readonly LedgerReceipt[],
): Promise<readonly (LedgerReceipt | undefined)[]> {
  const assigned: (LedgerReceipt | undefined)[] = units.map(() => undefined);
  const used = new Set<string>();
  const take = (index: number, receipt: LedgerReceipt | undefined): void => {
    if (!receipt || used.has(receipt.id)) return;
    assigned[index] = receipt;
    used.add(receipt.id);
  };
  const own = new Map<string, LedgerReceipt[]>();
  for (const receipt of existing) for (const sha of receipt.fields.commits ?? []) own.set(sha, [...(own.get(sha) ?? []), receipt]);
  for (const [index, unit] of units.entries()) {
    const found = own.get(unit.commit?.activity.commit?.sha ?? "") ?? [];
    const free = found.filter((receipt) => !used.has(receipt.id));
    // Two computers can have put two commits into one receipt. Then it stands for both.
    assigned[index] = free.find((receipt) => isInForce(receipt.truth.status)) ?? free[0] ?? found[0];
    if (assigned[index]) used.add(assigned[index].id);
  }
  // What became part of other work stays there. If the rest of that work is committed first, this gets a new receipt.
  const merged = new Set(existing.flatMap((receipt) => (receipt.fields.relations ?? []).flatMap((relation) => (relation.type === "supersedes" && relation.note === mergedNote ? [relation.target] : []))));
  const open = existing
    .filter((receipt) => (receipt.fields.commits ?? []).length === 0 && !(merged.has(receipt.id) && receipt.truth.status === "superseded"))
    .map((receipt) => ({
      receipt,
      files: new Set(receipt.fields.files),
      edits: new Set(view.editsBehind(receipt.fields)),
      written: !isUntouched(receipt),
    }));
  const pairs = units.flatMap((unit, index) => {
    if (assigned[index]) return [];
    return open.flatMap(({ receipt, files, edits, written }) => {
      // A commit can be recorded late, after newer edits to the same files already have a receipt.
      if (edits.size > 0 && !unit.edits.some((edit) => edits.has(edit.id))) return [];
      const shared = unit.files.filter((file) => files.has(file)).length;
      const { run } = receipt.fields.origin;
      const annotated = files.size === 0 && run !== undefined && unit.edits.some((edit) => edit.activity.origin.run === run);
      const score = shared > 0 ? 1 + shared : annotated ? unit.files.length / 10_000 : 0;
      return score > 0 ? [{ index, receipt, score, written }] : [];
    });
  });
  // Of several receipts for one unit, the one that explains something goes on.
  for (const { index, receipt } of pairs.sort((left, right) => Number(right.written) - Number(left.written) || right.score - left.score || left.index - right.index || compareText(left.receipt.id, right.receipt.id))) {
    if (!assigned[index]) take(index, receipt);
  }
  for (const [index, unit] of units.entries()) {
    const sha = unit.commit?.activity.commit?.sha;
    if (!sha || assigned[index]) continue;
    take(index, (await ledger.recordsForCommit(sha)).find((receipt) => receipt.fields.origin.session !== view.session));
  }
  return assigned;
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
  let attempt = 0;
  // An erased receipt stays erased, and what is written now goes into another one.
  while (!ref && ledger.erasures.records.has(annotatedReceiptId(origin.session, scope as string, attempt))) attempt += 1;
  const id = ref ?? annotatedReceiptId(origin.session, scope as string, attempt);
  let receipt = (await ledger.record(id)) ?? (ref ? undefined : await latestInRun(ledger, origin));
  if (ref && receipt?.kind !== "receipt") throw new LedgerError("record-not-found", `No receipt ${ref}`, { record: ref });
  receipt ??= await ledger.addReceipt(
    {
      title: input.title ?? "Work in progress", outcome: input.outcome ?? "attempted", origin,
      authored: [...(input.title ? ["title"] : []), ...(input.outcome ? ["outcome"] : [])],
    },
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
