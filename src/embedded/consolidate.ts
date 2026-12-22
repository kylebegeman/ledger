import { LedgerError } from "../machine.js";
import { canonicalJson, clockAt, compareText } from "./identity.js";
import { yieldToHost } from "./indexing.js";
import type { Ledger, LedgerActivityRecord } from "./ledger.js";
import type {
  LedgerEvidenceRef,
  LedgerExplanation,
  LedgerOrigin,
  LedgerReceiptActivity,
  LedgerReceiptFields,
  LedgerReceiptOutcome,
  LedgerRelation,
  LedgerStatement,
  LedgerVerificationResult,
} from "./model.js";
import { isInForce, type LedgerReceipt } from "./project.js";
import { authoredFields, consolidator, isConsolidator, joinChecks, observedOutcome, receiptIds, withAuthored } from "./receipt.js";
import { areasOf } from "./recorder.js";
import { clip } from "./text.js";
import { Timeline, type WorkUnit } from "./timeline.js";

export interface ConsolidateOptions {
  /** The conversation whose activity to turn into receipts. */
  readonly session: string;
  /** Branches whose commits count as landed. */
  readonly landedBranches?: readonly string[];
  /** The run that is still going. What it explained waits until all of its work is recorded. */
  readonly activeRun?: string;
}

/** Most activity one run looks at. What is older has receipts already. */
const maxActivity = 20_000;

/**
 * Turn a session's activity into receipts, without calling a model. Each commit
 * is one change, with all of its amended and rebased versions, and what is not
 * committed yet is one more. Running it again updates the same receipts. It
 * replaces what it observed, and only ever adds to what someone wrote.
 *
 * Receipts are kept for good, so a revision has to earn its place: one is
 * written when the receipt would say something else, and a receipt that keeps
 * changing is brought up to date less and less often.
 */
export async function consolidateSession(ledger: Ledger, options: ConsolidateOptions): Promise<readonly LedgerReceipt[]> {
  const view = await SessionView.open(ledger, options);
  const existing = await sessionReceipts(ledger, options.session);
  const assigned = assignReceipts(view, existing);
  const receipts: LedgerReceipt[] = [];
  const written = new Map<WorkUnit, string>();
  // One receipt that cannot be written must not keep the others from it.
  const problems: unknown[] = [];
  const attempt = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof LedgerError && error.code === "history-erased")) problems.push(error);
    }
  };
  const applied = new Set(existing.flatMap(({ fields }) => (fields.evidence ?? []).map((item) => item.ref)));
  for (const [index, unit] of view.timeline.units.entries()) {
    if (index % 10 === 9) await yieldToHost();
    await attempt(async () => {
      const notes = unit.notes.filter((note) => !applied.has(note.id));
      const known = assigned.get(unit) ?? [];
      const receipt = known[0] ? await refresh(ledger, view, known[0].id, unit, notes) : await create(ledger, view, unit, notes);
      if (!receipt) return;
      for (const other of known.slice(1)) await absorb(ledger, receipt.id, other.id);
      for (const commit of unit.commits) await settleCopies(ledger, unit, receipt.id, commit.activity.commit?.sha as string);
      receipts.push((await ledger.record(receipt.id)) as LedgerReceipt);
      written.set(unit, receipt.id);
    });
  }
  const used = new Set([...assigned].flatMap(([unit, found]) => (unit.edits.length + unit.commits.length > 0 ? found.map((receipt) => receipt.id) : [])));
  for (const receipt of existing) {
    if (!used.has(receipt.id) && isInForce(receipt.truth.status)) await attempt(() => settleLeftover(ledger, view, receipt.id, written));
  }
  // People can still write in a receipt after another one took it in.
  for (const receipt of existing) for (const target of absorbedIds(receipt)) await attempt(() => absorb(ledger, receipt.id, target, true));
  if (problems.length > 0) throw problems[0];
  return receipts;
}

/** Files a conversation changed in this checkout and did not commit, as far as the Ledger knows. */
export async function uncommittedFiles(ledger: Ledger, origin: LedgerOrigin): Promise<{ readonly paths: readonly string[]; readonly since?: string }> {
  if (origin.session === undefined) return { paths: [] };
  return (await SessionView.open(ledger, { session: origin.session })).timeline.uncommittedIn(origin);
}

/** Whether a receipt is about work that is not committed. */
function isOpen({ fields }: LedgerReceipt): boolean {
  return (fields.commits ?? []).length === 0 && (fields.activity?.edits ?? 0) + (fields.files ?? []).length > 0;
}

function absorbedIds({ fields }: LedgerReceipt): readonly string[] {
  return (fields.relations ?? []).flatMap((relation) => (relation.type === "absorbs" ? [relation.target] : []));
}

/**
 * Match the changes to the receipts this conversation has. A commit goes by its
 * hash. There is one receipt for what is not committed, and once nothing it was
 * made from is left there, the commit that took most of it takes it over. Two
 * computers can have written several for one change; the first one goes on.
 */
function assignReceipts(view: SessionView, existing: readonly LedgerReceipt[]): ReadonlyMap<WorkUnit, readonly LedgerReceipt[]> {
  const { units, open } = view.timeline;
  const assigned = new Map<WorkUnit, LedgerReceipt[]>();
  const used = new Set<string>();
  const absorbed = new Set(existing.flatMap(absorbedIds));
  const byId = (left: LedgerReceipt, right: LedgerReceipt): number => compareText(left.id, right.id);
  const bySha = new Map<string, LedgerReceipt[]>();
  for (const receipt of existing) for (const sha of receipt.fields.commits ?? []) bySha.set(sha, [...(bySha.get(sha) ?? []), receipt]);
  for (const unit of units) {
    const found = [...new Set(unit.commits.flatMap((commit) => bySha.get(commit.activity.commit?.sha ?? "") ?? []))].filter((receipt) => !used.has(receipt.id));
    // A receipt that was absorbed while another computer committed its work is needed again.
    const free = found.filter((receipt) => !absorbed.has(receipt.id));
    const chosen = (free.length > 0 ? free : found.slice(0, 1)).sort(byId);
    if (chosen.length > 0) assigned.set(unit, chosen);
    for (const receipt of chosen) used.add(receipt.id);
  }
  const owner = new Map<string, WorkUnit>();
  for (const unit of units) for (const edit of unit.edits) if (!owner.has(edit.id) || unit === open) owner.set(edit.id, unit);
  const waiting: LedgerReceipt[] = [];
  for (const receipt of existing.filter((item) => isOpen(item) && !absorbed.has(item.id)).sort(byId)) {
    const edits = view.editsBehind(receipt.fields);
    const files = new Set(receipt.fields.files);
    const shares = (unit: WorkUnit): number => (edits.length > 0 ? edits.filter((id) => owner.get(id) === unit).length : unit.files.filter((file) => files.has(file)).length);
    if (open && shares(open) > 0) {
      waiting.push(receipt);
      continue;
    }
    const [unit] = units.filter((item) => item !== open && item.commits.length > 0 && shares(item) > 0).sort((left, right) => shares(right) - shares(left));
    if (!unit) continue;
    assigned.set(unit, [...(assigned.get(unit) ?? []), receipt]);
  }
  if (open && waiting.length > 0) assigned.set(open, waiting);
  for (const unit of units.filter((item) => item.edits.length + item.commits.length === 0)) {
    const notes = new Set(unit.notes.map((note) => note.id));
    const receipt = existing.find(({ fields }) => fields.evidence?.some((item) => notes.has(item.ref)));
    if (receipt) assigned.set(unit, [receipt]);
  }
  return assigned;
}

/** What the activity of one change says about it. */
interface Observation {
  readonly origin: LedgerOrigin;
  readonly request?: string;
  readonly subject?: string;
  /** The files the receipt is about, which its checks have to come after. */
  readonly files: readonly string[];
  readonly moreFiles: number;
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

type Fields = { -readonly [Name in keyof LedgerReceiptFields]: LedgerReceiptFields[Name] };

const maxRelations = 200;
/** Most activity a receipt points to, apart from explanations. */
const maxEvidence = 100;
/** Edits it points to, besides the first. */
const shownEdits = 10;

async function create(ledger: Ledger, view: SessionView, unit: WorkUnit, notes: readonly LedgerActivityRecord[]): Promise<LedgerReceipt | undefined> {
  const sha = unit.commits[0]?.activity.commit?.sha;
  const id = sha === undefined ? await freeId(ledger, view.session, [...unit.edits, ...notes]) : unit.edits.length === 0 ? receiptIds.commit(sha) : receiptIds.committed(view.session, sha);
  if (id === undefined || ledger.erasures.records.has(id)) return undefined;
  const same = (await ledger.record(id)) as LedgerReceipt | undefined;
  if (same && same.fields.origin.session === view.session) return refresh(ledger, view, id, unit, notes);
  if (unit.edits.length + unit.commits.length === 0) return ledger.addReceipt(view.withoutWork(notes), { id, at: notes.at(-1)?.at });
  // Another conversation that made the edits says more about a commit than one that only saw it.
  const current = unit.commits.at(-1)?.activity.commit?.sha;
  const other = current !== undefined && unit.edits.length === 0 ? ((await ledger.recordsForCommit(current)).find((receipt) => (receipt.fields.activity?.edits ?? 0) > 0) ?? same) : same;
  if (other) {
    // It can know fewer versions of the commit.
    const versions = unit.commits.flatMap((commit) => commit.activity.commit?.sha ?? []);
    const news = ({ commits, authored }: LedgerReceiptFields): boolean => !authored?.includes("commits") && versions.some((version) => !commits?.includes(version));
    if (news(other.fields)) await ledger.update(other.id, async ({ fields }) => ({ commits: union((fields as LedgerReceiptFields).commits, versions) }), { origin: consolidator });
    return notes.length > 0 ? refresh(ledger, view, other.id, unit, notes) : undefined;
  }
  const seen = await view.observe(ledger, unit);
  const observed = combine({ title: "", outcome: "attempted", origin: seen.origin }, seen, { replace: true, view });
  const fields = explained(present({ ...observed, authored: [] }), notes, view);
  return ledger.addReceipt({ ...fields, authored: fields.authored ?? [] }, { id, at: seen.completedAt });
}

/** An id for work that is not committed: from the first thing in it that no other receipt is named after. */
async function freeId(ledger: Ledger, session: string, items: readonly LedgerActivityRecord[]): Promise<string | undefined> {
  for (const item of items) {
    const id = receiptIds.open(session, item.id);
    if (((await ledger.record(id)) as LedgerReceipt | undefined)?.fields.commits === undefined) return id;
  }
  return undefined;
}

/** A list without anything in it is left out. */
function present<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, name !== "authored" && Array.isArray(value) && value.length === 0 ? undefined : value])) as T;
}

/**
 * Bring a receipt up to date with what this conversation did. Part of its
 * activity can have expired here. Whoever still has everything since the work
 * began says what is in it. Anyone else only adds to it, and only when they
 * have news, so computers that kept different things do not keep correcting
 * each other.
 */
async function refresh(ledger: Ledger, view: SessionView, id: string, unit: WorkUnit, notes: readonly LedgerActivityRecord[]): Promise<LedgerReceipt> {
  const { origin } = (unit.edits.at(-1) ?? unit.commits.at(-1) ?? unit.notes.at(-1) ?? { activity: { origin: consolidator } }).activity;
  const at = [...unit.edits, ...unit.commits, ...notes].map((item) => item.at).sort().at(-1);
  const { thread, session, run } = origin;
  return (await ledger.update(
    id,
    async (record) => {
      const { fields } = record as LedgerReceipt;
      const fresh = notes.filter((note) => !fields.evidence?.some((item) => item.ref === note.id));
      const observed = await observedChanges(ledger, view, record as LedgerReceipt, unit, record.conflicts.length > 0);
      // An explanation can carry a title of its own, which replaces the one worked out here.
      const patch = fresh.length > 0 ? { ...observed, ...changesBetween(fields, explained({ ...fields, ...observed }, fresh, view, record.conflicts.map((conflict) => conflict.field))) } : observed;
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
    { origin: { ...consolidator, thread, session, run }, ...(at === undefined ? {} : { at }) },
  )) as LedgerReceipt;
}

async function observedChanges(ledger: Ledger, view: SessionView, receipt: LedgerReceipt, unit: WorkUnit, disputed: boolean): Promise<Partial<LedgerReceiptFields>> {
  const { fields } = receipt;
  if (unit.edits.length + unit.commits.length === 0) return {};
  // Several conversations can have seen a commit that none of them made. The first one says what is in it.
  if (fields.origin.session !== view.session) return {};
  // While someone has to choose between two versions, both keep what they have.
  const replace = !disputed && view.holds(fields, unit);
  const files = fields.authored?.includes("files") ? (fields.files ?? []) : replace || unit.exact ? unit.files : union(fields.files, unit.files);
  const seen = await view.observe(ledger, unit, files, (fields.commits ?? []).filter((sha) => !view.commits.has(sha)));
  if (!replace && !hasNews(fields, seen)) return withoutStaleChecks(fields, view.lastEditOf(fields.files ?? [], unit)?.at);
  const next = ledger.sanitize(combine(fields, seen, { replace, view }));
  const changed = changesBetween(fields, next);
  return (await isWorthWriting(ledger, receipt, next, Object.keys(changed))) ? changed : {};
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
function withoutStaleChecks(fields: LedgerReceiptFields, edited: string | undefined): Partial<LedgerReceiptFields> {
  const editedAt = latest(fields.editedAt, edited);
  const verification = joinChecks(fields.verification ?? [], editedAt);
  if (observedOutcome(fields) !== "passed" || observedOutcome({ ...fields, verification, editedAt }) === "passed") return {};
  const unfinished = fields.outcome === "completed" && !fields.commits?.length && !fields.authored?.includes("outcome");
  return { editedAt, verification: verification.length > 0 ? verification : undefined, ...(unfinished ? { outcome: "attempted" as const } : {}) };
}

/** What a receipt should say. Everything here gives the same result when it is done again, in any order. */
function combine(fields: LedgerReceiptFields, seen: Observation, { replace, view }: { readonly replace: boolean; readonly view: SessionView }): Fields {
  const keeps = (name: keyof LedgerReceiptFields): boolean => fields.authored?.includes(name) === true;
  const files = keeps("files") ? (fields.files ?? []) : withinLimits(seen.files);
  const editedAt = replace ? seen.editedAt : latest(fields.editedAt, seen.editedAt);
  const earlier = (fields.verification ?? []).filter((item) => !replace || item.activity === undefined);
  const verification = joinChecks([...earlier, ...seen.verification], editedAt);
  // Two computers can have put two commits into one receipt. Each commit gets its own again.
  const others = replace ? (fields.commits ?? []).filter((sha) => !view.commits.has(sha)) : (fields.commits ?? []);
  const commits = keeps("commits") ? (fields.commits ?? []) : union(others, seen.commits);
  const request = keeps("request") ? fields.request : replace ? seen.request : (fields.request ?? seen.request);
  const areas = keeps("areas") ? (fields.areas ?? []) : areasOf(files).map((area) => area.slice(0, 200));
  const relations = fields.relations ?? [];
  const reverts = keeps("relations") ? [] : seen.relations.filter((relation) => !relations.some((known) => known.type === relation.type && known.target === relation.target));
  // Explanations and absorbed receipts stay listed, because that is how they are known to be in here.
  const kept = (fields.evidence ?? []).filter((item) => !isWork(item) || !view.sees(item.ref));
  const refs = new Map([...kept, ...seen.evidence.map((ref): LedgerEvidenceRef => ({ kind: "activity", ref }))].map((item) => [`${item.kind}:${item.ref}`, item]));
  const verified = observedOutcome({ ...fields, verification, editedAt }) === "passed";
  const counts = [fields.activity, seen.activity].filter((item) => item !== undefined);
  const most = (name: keyof LedgerReceiptActivity): number => Math.max(...counts.map((item) => item[name] ?? 0));
  const title = seen.subject ?? (request ? clip(request, 100) : `Changes to ${areas.slice(0, 3).join(", ") || "the project"}`);
  // Whoever says how far the work got knows better, but not that it reached the main branch since they called it done.
  const said = keeps("outcome") && !(fields.outcome === "completed" && seen.landed);
  const outcome: LedgerReceiptOutcome = seen.landed || fields.outcome === "landed" ? "landed" : commits.length > 0 || verified ? "completed" : "attempted";
  return {
    title: keeps("title") ? fields.title : title,
    outcome: said ? fields.outcome : outcome,
    origin: fields.origin,
    request,
    areas,
    files,
    moreFiles: keeps("files") || keeps("moreFiles") ? fields.moreFiles : seen.moreFiles + seen.files.length - files.length || undefined,
    symbols: keeps("symbols") ? fields.symbols : (replace ? seen.symbols : union(fields.symbols, seen.symbols)).slice(0, 200),
    verification,
    commits,
    pullRequests: keeps("pullRequests") ? fields.pullRequests : union(fields.pullRequests, seen.pullRequests).slice(0, 200),
    relations: [...relations, ...reverts].slice(0, Math.max(maxRelations, relations.length)),
    evidence: [...refs.values()].slice(0, Math.max(maxEvidence, kept.length)),
    startedAt: replace ? seen.startedAt : [fields.startedAt, seen.startedAt].filter((value) => value !== undefined).sort()[0],
    editedAt,
    completedAt: latest(fields.completedAt, seen.completedAt),
    activity: replace ? seen.activity : { edits: most("edits"), commands: most("commands"), files: most("files"), additions: most("additions"), deletions: most("deletions") },
  };
}

/** The fields that would say something else. */
function changesBetween(before: LedgerReceiptFields, after: LedgerReceiptFields): Partial<LedgerReceiptFields> {
  const names = (Object.keys(after) as (keyof LedgerReceiptFields)[]).filter((name) => !isSame(name, after[name], before[name]));
  return present(Object.fromEntries(names.map((name) => [name, after[name]])));
}

const unorderedFields: readonly string[] = ["files", "areas", "symbols", "commits", "pullRequests", "relations", "evidence"];

function isSame(name: string, left: unknown, right: unknown): boolean {
  const text = (value: unknown): string => {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) return "";
    // The order of a list says nothing, and two computers can have built it in another one.
    return unorderedFields.includes(name) ? [...(value as readonly unknown[])].map((item) => canonicalJson(item)).sort().join("\n") : canonicalJson(value);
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

/**
 * A receipt that no longer matches any change. What it was made from is part
 * of another one, because more is known by now or another computer wrote that
 * one's receipt. Or its changes are gone and nothing was committed, and then
 * nobody has to finish it.
 */
async function settleLeftover(ledger: Ledger, view: SessionView, id: string, written: ReadonlyMap<WorkUnit, string>): Promise<void> {
  const receipt = (await ledger.record(id)) as LedgerReceipt;
  const { fields } = receipt;
  const edits = view.editsBehind(fields);
  const units = view.timeline.units.filter((unit) => unit.edits.some((edit) => edits.includes(edit.id)));
  const [owner] = units.flatMap((unit) => written.get(unit) ?? []);
  if (owner !== undefined && owner !== id && view.holds(fields)) return absorb(ledger, owner, id);
  if (!isOpen(receipt)) return;
  const gone = edits.length > 0 && units.length === 0 && view.holds(fields);
  await ledger.update(
    id,
    async (record) => {
      const { fields: now } = record as LedgerReceipt;
      const patch = {
        ...withoutStaleChecks(now, view.lastEditOf(now.files ?? [])?.at),
        ...(gone && now.outcome !== "abandoned" && !now.authored?.includes("outcome") ? { outcome: "abandoned" as const } : {}),
      };
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
    { origin: consolidator },
  );
}

/**
 * Receipts of one commit from other places. One that only saw the commit has
 * nothing to add to the conversation that made its edits, and one that took
 * over work which has a commit of its own gives it back.
 */
async function settleCopies(ledger: Ledger, unit: WorkUnit, id: string, sha: string): Promise<void> {
  const record = (await ledger.record(id)) as LedgerReceipt;
  if (unit.edits.length > 0 && record.id !== receiptIds.commit(sha)) {
    const spare = (await ledger.record(receiptIds.commit(sha))) as LedgerReceipt | undefined;
    if (spare && isInForce(spare.truth.status) && (spare.fields.activity?.edits ?? 0) === 0) await absorb(ledger, id, spare.id);
  } else if (unit.edits.length === 0 && (record.fields.activity?.edits ?? 0) === 0 && isInForce(record.truth.status)) {
    // Whichever conversation goes on first puts the two together.
    const made = (await ledger.recordsForCommit(sha)).find((other) => other.id !== id && isInForce(other.truth.status) && (other.fields.activity?.edits ?? 0) > 0);
    if (made) return absorb(ledger, made.id, id);
  }
  for (const other of await ledger.linkedFrom(id)) {
    if (other.kind !== "receipt" || !absorbedIds(other).includes(id)) continue;
    // It is in good hands with a receipt of the same commit, unless this conversation has edits of its own to tell about.
    if (other.fields.commits?.includes(sha) && (unit.edits.length === 0 || other.fields.origin.session === record.fields.origin.session)) continue;
    await ledger.update(other.id, async (now) => ({ relations: (now.fields.relations ?? []).filter((relation) => !(relation.type === "absorbs" && relation.target === id)) }), { origin: consolidator });
  }
}

const statementFields = ["summary", "why", "decisions", "invariants", "failedApproaches"] as const;
const maxStatements = 200;

/**
 * Take one receipt into another that describes the same work. Whatever someone
 * wrote there is copied, also when they write it later, so nothing is only in a
 * record that no longer holds.
 */
async function absorb(ledger: Ledger, id: string, target: string, again = false): Promise<void> {
  if (id === target) return;
  const other = (await ledger.record(target)) as LedgerReceipt | undefined;
  // What was erased is not there any more.
  if (!other) return;
  const revisions = await ledger.revisions(target);
  await ledger.update(
    id,
    async (record) => {
      const { fields } = record as LedgerReceipt;
      const mark = other.heads.join(" ").slice(0, 2_000);
      // Two versions that nobody chose between can each say how far they copied.
      const before = (fields.evidence ?? []).filter((item) => item.kind === "record" && item.ref === target);
      const listed = (fields.relations ?? []).some((relation) => relation.type === "absorbs" && relation.target === target);
      if (before.some((item) => item.note === mark) && listed) return undefined;
      // It can have been given back since.
      if (again && !listed) return undefined;
      // What was copied before and then removed here stays removed.
      const copied = revisions.filter((revision) => before.some((item) => item.note?.includes(revision.event))).map((revision) => revision.fields as LedgerReceiptFields);
      const words = wordsOf(other.fields, copied, other.conflicts.map((conflict) => conflict.field));
      const merged = {
        ...fields,
        ...words(fields),
        // Another conversation can know of later versions of the commit.
        ...(fields.commits?.some((sha) => other.fields.commits?.includes(sha)) ? { commits: union(fields.commits, other.fields.commits ?? []) } : {}),
        relations: [...(words(fields).relations ?? fields.relations ?? []).filter((relation) => relation.target !== id), ...(listed ? [] : [{ type: "absorbs" as const, target }])],
        evidence: [...(fields.evidence ?? []).filter((item) => !before.includes(item)), { kind: "record" as const, ref: target, note: mark }],
      };
      // A receipt that is full cannot take another one in. Both go on then.
      if (merged.relations.length > maxRelations || statementFields.some((name) => (merged[name]?.length ?? 0) > maxStatements)) return undefined;
      return withAuthored(changesBetween(fields, merged) as LedgerReceiptFields, merged.authored ?? fields.authored ?? []);
    },
    { origin: consolidator },
  );
}

/** Everything a person or agent wrote in a receipt that is not in these earlier versions of it, and that nobody disputes. */
function wordsOf(from: LedgerReceiptFields, copied: readonly LedgerReceiptFields[], disputed: readonly string[]): (into: LedgerReceiptFields) => Partial<Fields> {
  const add = <T>(name: keyof LedgerReceiptFields, key: (item: T) => string, wanted: (item: T) => boolean = () => true) => (into: LedgerReceiptFields): Partial<Fields> => {
    const list = (fields: LedgerReceiptFields): readonly T[] => (fields[name] ?? []) as unknown as readonly T[];
    const known = new Set([into, ...copied].flatMap((fields) => list(fields).map(key)));
    const fresh = list(from).filter((item) => wanted(item) && !known.has(key(item)));
    return fresh.length > 0 ? { [name]: [...list(into), ...fresh] } : {};
  };
  const text = (item: { readonly text: string }): string => item.text;
  const same = (item: unknown): string => canonicalJson(item);
  const lists = [
    ...statementFields.map((name) => add<LedgerStatement>(name, text)),
    add<{ readonly text: string }>("followUps", text),
    add<{ readonly option: string }>("alternatives", (item) => item.option),
    add<string>("tags", same),
    add<string>("docs", same),
    add<LedgerRelation>("relations", same),
    add<LedgerVerificationResult>("verification", same, (item) => item.activity === undefined),
  ];
  return (into) => {
    const said = (["title", "request"] as const).filter((name) => !disputed.includes(name) && from.authored?.includes(name) && from[name] !== into[name] && copied.every((fields) => fields[name] !== from[name]));
    const chosen = said.filter((name) => !into.authored?.includes(name));
    // Two people can have named the same work. One name stays, and the other is still something they said about it.
    const spare = said.filter((name) => into.authored?.includes(name)).map((name): LedgerStatement => ({ text: from[name] as string, basis: "authored" }));
    const result = Object.assign(
      {},
      ...lists.map((list) => list(into)),
      ...chosen.map((name) => ({ [name]: from[name] })),
      from.release !== undefined && into.release === undefined ? { release: from.release } : {},
      chosen.length > 0 ? { authored: [...new Set([...(into.authored ?? []), ...chosen])].sort() } : {},
    ) as Partial<Fields>;
    return spare.length > 0 ? { ...result, summary: [...(result.summary ?? into.summary ?? []), ...spare] } : result;
  };
}

const explanationNote = "explanation";

/** Whether evidence is something the work was made of, and not words that were put into the receipt. */
function isWork({ kind, note }: LedgerEvidenceRef): boolean {
  return kind === "activity" && note !== explanationNote;
}

/** Put explanations into a receipt. Each is applied once, and the receipt lists it from then on. */
function explained(fields: LedgerReceiptFields, notes: readonly LedgerActivityRecord[], view: SessionView, disputed: readonly string[] = []): LedgerReceiptFields {
  let result = fields;
  for (const note of notes) {
    const explanation = note.activity.explanation as LedgerExplanation;
    // A later title from the same conversation replaces its earlier one, and never one that someone chose since.
    const own = (name: "title" | "outcome"): boolean => !disputed.includes(name) && (!result.authored?.includes(name) || (result.evidence ?? []).some((item) => view.explanation(item.ref)?.[name] === result[name]));
    const { title, outcome, ...words } = explanation;
    const patch = withExplanation(result, { ...words, ...(title && own("title") ? { title } : {}), ...(outcome && own("outcome") ? { outcome } : {}) });
    result = { ...result, ...patch, authored: authoredFields(result, patch), evidence: [...(result.evidence ?? []), { kind: "activity", ref: note.id, note: explanationNote }] };
  }
  return result;
}

/** What a receipt says once an explanation is added to it. */
function withExplanation(fields: LedgerReceiptFields, input: LedgerExplanation): Partial<LedgerReceiptFields> {
  const basis = input.basis ?? "authored";
  const add = (current: readonly LedgerStatement[] | undefined, texts: readonly string[] | undefined): readonly LedgerStatement[] | undefined => {
    const fresh = [...new Set((texts ?? []).map((text) => text.trim()))].filter((text) => text && !current?.some((item) => item.text === text));
    return fresh.length > 0 ? [...(current ?? []), ...fresh.map((text) => ({ text, basis }))].slice(0, maxStatements) : current;
  };
  const followUps = new Map([...(fields.followUps ?? []), ...(input.followUps ?? [])].map((item) => [item.text, item]));
  const relations = new Map([...(fields.relations ?? []), ...(input.relations ?? [])].map((item) => [canonicalJson(item), item]));
  const alternatives = new Map([...(fields.alternatives ?? []), ...(input.alternatives ?? [])].map((item) => [item.option, item]));
  const patch = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...Object.fromEntries(statementFields.map((name) => [name, add(fields[name], input[name])])),
    ...(followUps.size > 0 ? { followUps: [...followUps.values()].slice(0, maxStatements) } : {}),
    ...(relations.size > 0 ? { relations: [...relations.values()].slice(0, maxRelations) } : {}),
    ...(alternatives.size > 0 ? { alternatives: [...alternatives.values()].slice(0, maxStatements) } : {}),
  };
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
}

/**
 * Add an explanation to one receipt. To explain the work at hand, before it has
 * a receipt, use `LedgerRecorder.explain`.
 */
export async function annotateReceipt(ledger: Ledger, ref: string, explanation: LedgerExplanation, options: { readonly origin: LedgerOrigin; readonly at?: string }): Promise<LedgerReceipt> {
  const receipt = await ledger.record(ref);
  if (receipt?.kind !== "receipt") throw new LedgerError("record-not-found", `No receipt ${ref}`, { record: ref });
  return (await ledger.update(receipt.id, async (record) => withExplanation(record.fields as LedgerReceiptFields, explanation), options)) as LedgerReceipt;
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

const isoAt = (clock: string): string => new Date(Number(clock.slice(0, clockAt(0).length))).toISOString();

/** What one conversation did, as far as this computer still has it, in the order it happened. */
class SessionView {
  readonly session: string;
  readonly timeline: Timeline;
  /** Hashes of the commits this conversation worked on. */
  readonly commits: ReadonlySet<string>;
  private readonly landedBranches: readonly string[];
  /** For each position, how many commands came before it, and the last request that did. */
  private readonly commands: readonly number[];
  private readonly requests: readonly (LedgerActivityRecord | undefined)[];
  private readonly requestOf = new Map<string, LedgerActivityRecord>();
  private readonly pullRequests: readonly PullRequestStory[];

  private constructor(
    items: readonly LedgerActivityRecord[],
    outside: ReadonlySet<string>,
    /** Nothing that happened before this is here, though it may have happened. */
    private readonly since: string,
    options: ConsolidateOptions,
  ) {
    this.session = options.session;
    this.landedBranches = options.landedBranches ?? ["main", "master"];
    this.timeline = new Timeline(items, outside, options.activeRun);
    this.commits = new Set(this.timeline.units.flatMap((unit) => unit.commits.flatMap((commit) => commit.activity.commit?.sha ?? [])));
    const commands: number[] = [];
    const requests: (LedgerActivityRecord | undefined)[] = [];
    let count = 0;
    let request: LedgerActivityRecord | undefined;
    for (const item of items) {
      commands.push(count);
      requests.push(request);
      if (item.activity.command) count += 1;
      if (item.activity.type !== "request") continue;
      request = item;
      const { run } = item.activity.origin;
      if (run !== undefined && !this.requestOf.has(run)) this.requestOf.set(run, item);
    }
    this.commands = [...commands, count];
    this.requests = [...requests, request];
    this.pullRequests = pullRequestStories(items);
  }

  static async open(ledger: Ledger, options: ConsolidateOptions): Promise<SessionView> {
    const horizon = await ledger.horizon();
    const { session } = options;
    const own = await pages(async (cursor) => ledger.activity({ session, limit: 500, ...cursor }), maxActivity);
    // What was recorded late can be about a time that expired, when nobody knows any more what else happened.
    const since = own.length >= maxActivity ? isoAt((own.at(-1) as LedgerActivityRecord).clock) : horizon ? isoAt(horizon) : "";
    const items = own.filter((item) => item.at >= since);
    const places = new Map(items.flatMap(({ activity: { type, origin } }) => (type === "edit" && origin.worktree !== undefined ? [[`${origin.computer ?? ""}\n${origin.worktree}`, origin] as const] : [])));
    const known = new Set(items.map((item) => item.id));
    const first = items.reduce((earliest, item) => (item.at < earliest ? item.at : earliest), "~");
    const outside: LedgerActivityRecord[] = [];
    for (const { worktree, computer } of places.values()) {
      const made = await pages(async (cursor) => ledger.activity({ types: ["commit", "merge"], worktree: worktree as string, since: first, limit: 500, ...cursor }), 2_000);
      outside.push(...made.filter((item) => !known.has(item.id) && item.at >= first && item.activity.origin.computer === computer));
    }
    // A host can report a turn's edits and commands after the fact, so go by when they happened.
    const all = [...items, ...outside].sort((left, right) => compareText(happened(left), happened(right)) || compareText(left.clock, right.clock));
    return new SessionView(all, new Set(outside.map((item) => item.id)), since, options);
  }

  sees(id: string): boolean {
    return this.timeline.position.has(id);
  }

  explanation(id: string): LedgerExplanation | undefined {
    return this.timeline.items[this.timeline.position.get(id) ?? -1]?.activity.explanation;
  }

  /** Whether all the activity behind a receipt is here. */
  holds({ startedAt = "", evidence = [] }: LedgerReceiptFields, unit?: WorkUnit): boolean {
    return startedAt >= this.since && !(this.since !== "" && unit?.unsure) && evidence.every((item) => !isWork(item) || this.sees(item.ref));
  }

  /** The edits a receipt points to, as far as they are here. */
  editsBehind({ evidence = [] }: LedgerReceiptFields): readonly string[] {
    return evidence.flatMap(({ kind, ref }) => (kind === "activity" && this.timeline.items[this.timeline.position.get(ref) ?? -1]?.activity.type === "edit" ? [ref] : []));
  }

  /** The last edit to any of these files, up to the last commit of a change if it has one. */
  lastEditOf(files: Iterable<string>, unit?: WorkUnit): LedgerActivityRecord | undefined {
    const commit = unit?.commits.at(-1);
    return this.timeline.lastEditOf(files, commit ? this.timeline.at(commit) : undefined);
  }

  /** What happened for one change, in a receipt that is about these files and knows of these other versions of its commit. */
  async observe(ledger: Ledger, unit: WorkUnit, about: readonly string[] = unit.files, versions: readonly string[] = []): Promise<Observation> {
    const { timeline } = this;
    const commit = unit.commits.at(-1);
    // They can have been edited for an earlier commit too, which a check has to come after as well.
    const edited = this.lastEditOf(about, unit);
    const first = unit.edits[0] ?? unit.commits[0] ?? unit.notes[0];
    const last = edited ?? commit ?? unit.edits.at(-1) ?? unit.notes.at(-1);
    if (!first || !last) throw new LedgerError("operational-error", "A change has no activity");
    const end = this.windowEnd(commit);
    const checks = this.checks(last, end);
    const request = this.requestFor(first) ?? this.requests[timeline.at(last)];
    const relations: LedgerRelation[] = [];
    for (const { activity } of unit.commits) {
      for (const sha of activity.commit?.reverts ?? []) {
        for (const reverted of await ledger.recordsForCommit(sha)) relations.push({ type: "reverts", target: reverted.id, note: clip(activity.commit?.subject ?? "", 500) });
      }
    }
    const seen = await observationsOf(ledger, [...unit.commits.flatMap((item) => item.activity.commit?.sha ?? []), ...versions]);
    const branches = new Set(seen.flatMap((origin) => origin.branch ?? []));
    // A commit that several conversations saw is shown as the first one recorded it, which can be another one.
    const origin = unit.edits.at(-1)?.activity.origin ?? seen.find(({ session }) => session === this.session) ?? first.activity.origin;
    const story = commit ? this.pullRequestOf(commit, branches) : undefined;
    const files = new Set(unit.files);
    const symbols = new Set(unit.edits.flatMap((edit) => (edit.activity.files ?? []).filter((file) => files.has(file.path)).flatMap((file) => file.symbols ?? [])));
    const evidence = [request, first, ...unit.edits.slice(-shownEdits), edited].filter((item) => item !== undefined && item.activity.commit === undefined && !item.activity.explanation);
    const times = [first.at, last.at, commit?.at, ...checks.map((item) => item.at)].filter((value) => value !== undefined);
    const subject = commit?.activity.commit;
    return {
      origin,
      ...(request ? { request: request.activity.summary } : {}),
      ...(subject ? { subject: clip(subject.subject, 200) || `Commit ${subject.sha.slice(0, 10)}` } : {}),
      files: about,
      moreFiles: unit.moreFiles,
      symbols: [...symbols],
      commits: unit.commits.flatMap((item) => item.activity.commit?.sha ?? []),
      pullRequests: story ? [story.url] : [],
      relations,
      landed: [...branches].some((branch) => this.landedBranches.includes(branch)) || story?.mergedAt !== undefined,
      verification: checks.map((item) => this.result(item, unit, first)),
      startedAt: request && request.at < first.at ? request.at : first.at,
      ...(edited ? { editedAt: edited.at } : {}),
      completedAt: times.sort().at(-1) as string,
      activity: {
        edits: unit.edits.length,
        commands: (this.commands[end] as number) - (this.commands[timeline.at(first)] as number),
        files: unit.files.length + unit.moreFiles,
        ...lineCounts(unit, files),
      },
      evidence: [...new Set(evidence.flatMap((item) => item?.id ?? []))],
    };
  }

  /** What was asked for: the last request before this, or the one that started its run if that was recorded later. */
  private requestFor(item: LedgerActivityRecord): LedgerActivityRecord | undefined {
    const before = this.requests[this.timeline.at(item)];
    const { run } = item.activity.origin;
    return before?.activity.origin.run === run ? before : (this.requestOf.get(run ?? "") ?? before);
  }

  /** The receipt of explanations that belong to no work. There is nothing left to finish. */
  withoutWork(notes: readonly LedgerActivityRecord[]): LedgerReceiptFields {
    const first = notes[0] as LedgerActivityRecord;
    const request = this.requestFor(first);
    const at = first.at;
    const fields: LedgerReceiptFields = {
      title: clip(request?.activity.summary ?? first.activity.summary, 100),
      outcome: "completed",
      origin: first.activity.origin,
      ...(request ? { request: request.activity.summary, evidence: [{ kind: "activity", ref: request.id }] } : {}),
      startedAt: request && request.at < at ? request.at : at,
      completedAt: (notes.at(-1) as LedgerActivityRecord).at,
      authored: [],
    };
    return explained(fields, notes, this);
  }

  /** Where the checks of a change end. Once it is committed, what runs after the next edit tests other work as well. */
  private windowEnd(commit: LedgerActivityRecord | undefined): number {
    const { items } = this.timeline;
    if (!commit) return items.length;
    let end = this.timeline.at(commit) + 1;
    while (end < items.length && items[end]?.activity.type !== "edit") end += 1;
    return end;
  }

  /** The latest run of each check that began after the last edit. */
  private checks(last: LedgerActivityRecord, end: number): readonly LedgerActivityRecord[] {
    const latest = new Map<string, LedgerActivityRecord>();
    for (const item of this.timeline.items.slice(this.timeline.at(last) + 1, end)) {
      if (isCheck(item) && begun(item) >= Date.parse(last.at)) latest.set(item.activity.command?.text ?? "", item);
    }
    return [...latest.values()];
  }

  private result(item: LedgerActivityRecord, unit: WorkUnit, first: LedgerActivityRecord): LedgerVerificationResult {
    const { timeline } = this;
    const { text = "", outcome = "unknown" } = item.activity.command ?? {};
    const failed =
      outcome === "passed"
        ? timeline.items.slice(timeline.at(first), timeline.at(item)).filter((other) => isCheck(other) && other.activity.command?.text === text && other.activity.command.outcome === "failed")
        : [];
    // It was fixed by an edit, or it is just unreliable.
    const edited = failed[0] !== undefined && unit.edits.some((edit) => timeline.at(edit) > timeline.at(failed[0] as LedgerActivityRecord));
    const sha = unit.commits.at(-1)?.activity.commit?.sha;
    return {
      command: text,
      outcome,
      at: new Date(begun(item)).toISOString(),
      activity: item.id,
      ...(sha ? { commit: sha } : {}),
      ...(edited ? { failures: failed.length } : {}),
    };
  }

  /**
   * The pull request a commit went into: one from its branch that was open then,
   * or the next one opened. One without a branch could be anybody's.
   */
  private pullRequestOf(commit: LedgerActivityRecord, branches: ReadonlySet<string>): PullRequestStory | undefined {
    const position = this.timeline.at(commit);
    const matches = this.pullRequests.filter(({ branch }) => branch !== undefined && branches.has(branch) && !this.landedBranches.includes(branch));
    return matches.filter((story) => story.openedAt < position && (story.closedAt ?? Infinity) > position).at(-1) ?? matches.find((story) => story.openedAt > position);
  }
}

/** Everyone who saw any of these commits, and on which branch. */
async function observationsOf(ledger: Ledger, commits: readonly string[]): Promise<readonly LedgerOrigin[]> {
  const events = await Promise.all(commits.map((sha) => ledger.store.named(`key:commit:${sha}`)));
  return events.flat().flatMap(({ body }) => (body.kind === "activity" ? [body.activity.origin] : []));
}

async function pages(read: (cursor: { readonly cursor?: string }) => Promise<{ readonly items: readonly LedgerActivityRecord[]; readonly next?: string }>, most: number): Promise<readonly LedgerActivityRecord[]> {
  const items: LedgerActivityRecord[] = [];
  for (let cursor: string | undefined; items.length < most; ) {
    const page = await read(cursor ? { cursor } : {});
    items.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
    await yieldToHost();
  }
  return items;
}

interface PullRequestStory {
  readonly url: string;
  readonly branch?: string;
  /** Positions in the conversation. */
  readonly openedAt: number;
  readonly closedAt?: number;
  readonly mergedAt?: number;
}

function pullRequestStories(items: readonly LedgerActivityRecord[]): readonly PullRequestStory[] {
  const stories = new Map<string, PullRequestStory>();
  for (const [index, { activity }] of items.entries()) {
    if (!activity.pullRequest) continue;
    const { url, state, branch } = activity.pullRequest;
    const { closedAt, ...known } = stories.get(url) ?? { url, openedAt: index };
    stories.set(url, {
      ...known,
      ...(branch ? { branch } : {}),
      ...(state === "open" ? {} : { closedAt: closedAt ?? index }),
      ...(state === "merged" ? { mergedAt: index } : {}),
    });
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
  const commit = unit.commits.at(-1);
  for (const item of commit?.activity.files ? [commit] : unit.edits) {
    for (const file of item.activity.files ?? []) {
      if (!files.has(file.path)) continue;
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
  }
  return { additions, deletions };
}
