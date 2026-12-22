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
import { consolidator, explanationMark, isConsolidator, isExplanation, joinChecks, observedOutcome, receiptIds, titleMark, withAuthored } from "./receipt.js";
import { areasOf } from "./recorder.js";
import { clip } from "./text.js";
import { emptyUnit, Timeline, type UncommittedFiles, type WorkUnit } from "./timeline.js";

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
  await view.learnErased(ledger, existing);
  const assigned = assignReceipts(view, existing);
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
  const holders = new Map<string, LedgerReceipt[]>();
  for (const receipt of existing) for (const id of explanationsIn(receipt.fields)) holders.set(id, [...(holders.get(id) ?? []), receipt]);
  const absorbed = new Set(existing.flatMap(absorbedIds));
  /** Receipts of work that is still there. */
  const used = new Set([...assigned].flatMap(([unit, found]) => (unit.edits.length + unit.commits.length > 0 ? found.map((receipt) => receipt.id) : [])));
  for (const [index, unit] of view.timeline.units.entries()) {
    if (index % 10 === 9) await yieldToHost();
    await attempt(async () => {
      const known = assigned.get(unit) ?? [];
      const works = unit.edits.length + unit.commits.length > 0;
      // Words that are in a receipt already stay there, unless this computer sees that it is about other work.
      const mayTake = (note: LedgerActivityRecord, receipt: LedgerReceipt): boolean => (works || used.has(receipt.id)) && view.canMove(note, receipt);
      const notes: LedgerActivityRecord[] = [];
      for (const note of [...unit.notes, ...unit.remarks]) {
        const elsewhere = (holders.get(note.id) ?? []).filter((receipt) => receipt.id !== known[0]?.id && !absorbed.has(receipt.id));
        if (!elsewhere.every((receipt) => mayTake(note, receipt))) continue;
        // Somebody who knows more took them out of here, so they are not put back.
        if (elsewhere.length > 0 && known[0] && !view.complete && (await ledger.revisions(known[0].id)).some(({ fields }) => explanationsIn(fields as LedgerReceiptFields).includes(note.id))) continue;
        notes.push(note);
      }
      const receipt = known[0] ? await refresh(ledger, view, known[0].id, unit, notes, holders) : await create(ledger, view, unit, notes, holders, absorbed);
      if (!receipt) return;
      for (const other of known.slice(1)) await absorb(ledger, receipt.id, other.id);
      for (const commit of unit.commits) await settleCopies(ledger, unit, receipt.id, commit.activity.commit?.sha as string);
      written.set(unit, receipt.id);
    });
  }
  for (const receipt of existing) {
    if (!used.has(receipt.id) && isInForce(receipt.truth.status) && !isDetached(receipt)) await attempt(() => settleLeftover(ledger, view, receipt.id, written));
  }
  await attempt(async () => placeWords(ledger, view, await placesOf(ledger, view.timeline.units, written, holders, used), holders, written));
  // People can still write in a receipt after another one took it in.
  for (const receipt of existing) for (const target of absorbedIds(receipt)) await attempt(() => absorb(ledger, receipt.id, target, true));
  if (problems.length > 0) throw problems[0];
  return (await Promise.all([...new Set(written.values())].map((id) => ledger.record(id)))).flatMap((record) => (record ? [record as LedgerReceipt] : []));
}

/** Files a conversation changed in this checkout and did not commit, as far as the Ledger knows. */
export async function uncommittedFiles(ledger: Ledger, origin: LedgerOrigin): Promise<UncommittedFiles> {
  if (origin.session === undefined) return { paths: [] };
  return (await SessionView.open(ledger, { session: origin.session })).timeline.uncommittedIn(origin);
}

/** Whether a receipt is about work that is not committed. */
function isOpen({ fields }: LedgerReceipt): boolean {
  return (fields.commits ?? []).length === 0 && (fields.activity?.edits ?? 0) + (fields.files ?? []).length > 0;
}

/** Whether somebody said which commits a receipt is about. Then nothing here knows better, and other commits get their own. */
function isDetached({ fields }: Pick<LedgerReceipt, "fields">): boolean {
  return fields.authored?.includes("commits") === true;
}

function explanationsIn({ evidence = [] }: LedgerReceiptFields): readonly string[] {
  return evidence.flatMap((item) => (item.kind === "activity" && isExplanation(item.note) ? [item.ref] : []));
}

function absorbedIds({ fields }: LedgerReceipt): readonly string[] {
  return (fields.relations ?? []).flatMap((relation) => (relation.type === "absorbs" ? [relation.target] : []));
}

/**
 * Match the changes to the receipts this conversation has. A commit goes by its
 * hash. The receipt of what was not committed goes to whichever change most of
 * its files went into, so its words stay with the work they are about. Two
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
  const byFiles = (receipt: LedgerReceipt, edits: readonly string[]): WorkUnit | undefined => {
    const files = new Set(receipt.fields.files);
    const shares = (unit: WorkUnit): number => unit.files.filter((file) => files.has(file)).length;
    return open && (shares(open) > 0 || open.edits.some((edit) => edits.includes(edit.id))) ? open : units.filter((unit) => unit.commits.length > 0 && shares(unit) > 0).sort((left, right) => shares(right) - shares(left))[0];
  };
  for (const receipt of existing.filter((item) => isOpen(item) && !isDetached(item) && !absorbed.has(item.id)).sort(byId)) {
    const edits = view.editsBehind(receipt.fields);
    // One that says exactly what is open stays with that, however much of the same edits was committed. Whoever
    // does not know all of its work leaves it with what is open as well, as long as that has any of its work.
    const unit = open && isSame("files", receipt.fields.files, open.files) ? open : edits.length > 0 && view.holds(receipt.fields) ? view.timeline.busiest(edits, receipt.fields.files) : byFiles(receipt, edits);
    if (unit) assigned.set(unit, [...(assigned.get(unit) ?? []), receipt]);
  }
  for (const unit of units.filter((item) => item.edits.length + item.commits.length === 0)) {
    const notes = new Set(unit.notes.map((note) => note.id));
    const receipt = existing.find((item) => !absorbed.has(item.id) && !isOpen(item) && !item.fields.commits && explanationsIn(item.fields).some((id) => notes.has(id)));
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
  /** One of its commits was seen there, and not only in a pull request that was merged. */
  readonly onLandedBranch: boolean;
  readonly verification: readonly LedgerVerificationResult[];
  readonly startedAt: string;
  readonly editedAt?: string;
  readonly completedAt: string;
  readonly activity: LedgerReceiptActivity;
  /** The activity it rests on. */
  readonly evidence: readonly LedgerEvidenceRef[];
}

type Fields = { -readonly [Name in keyof LedgerReceiptFields]: LedgerReceiptFields[Name] };

const maxRelations = 200;
/** Most activity a receipt points to, apart from explanations. */
const maxEvidence = 100;
/** Edits it points to, besides the first. */
const shownEdits = 10;
/** Marks an edit to the same files that is part of another change. A check has to come after it as well. */
const otherMark = "part of another change";

async function create(ledger: Ledger, view: SessionView, unit: WorkUnit, notes: readonly LedgerActivityRecord[], holders: Holders, absorbed: ReadonlySet<string>): Promise<LedgerReceipt | undefined> {
  const [edit] = unit.edits;
  const sha = unit.commits[0]?.activity.commit?.sha;
  if (sha === undefined && edit === undefined) return writeAlone(ledger, view, notes, holders);
  const known =
    sha === undefined
      ? await freeId(ledger, (times) => receiptIds.open(view.session, `${edit?.id}${times}`), (same) => same.fields.commits === undefined && !absorbed.has(same.id))
      : await freeId(ledger, (times) => (edit === undefined && times === "" ? receiptIds.commit(sha) : receiptIds.committed(view.session, `${sha}${times}`)), () => true, false);
  // Its receipt was erased. What was explained since then is still worth keeping.
  if (known === undefined) return writeAlone(ledger, view, notes, holders);
  const { id, same } = known;
  if (same && same.fields.origin.session === view.session) return refresh(ledger, view, id, unit, notes, holders);
  // Another conversation that made the edits says more about a commit than one that only saw it.
  const current = unit.commits.at(-1)?.activity.commit?.sha;
  const other = current !== undefined && unit.edits.length === 0 ? ((await ledger.recordsForCommit(current)).find((receipt) => (receipt.fields.activity?.edits ?? 0) > 0) ?? same) : same;
  if (other) {
    // It can know fewer versions of the commit.
    const versions = unit.commits.flatMap((commit) => commit.activity.commit?.sha ?? []);
    const news = ({ commits, authored }: LedgerReceiptFields): boolean => !authored?.includes("commits") && versions.some((version) => !commits?.includes(version));
    if (news(other.fields)) await ledger.update(other.id, async ({ fields }) => ({ commits: union((fields as LedgerReceiptFields).commits, versions) }), { origin: consolidator });
    return notes.length > 0 ? refresh(ledger, view, other.id, unit, notes, holders) : undefined;
  }
  const seen = await view.observe(ledger, unit);
  const words = withWords({ title: "", outcome: "attempted", origin: seen.origin }, notes, holders);
  const fields = { ...words.fields, ...combine(words.fields, seen, { replace: true, view, unit }) };
  const receipt = await ledger.addReceipt({ ...present(fields), authored: [] }, { id, at: seen.completedAt });
  await writeAlone(ledger, view, words.rest.filter(isNowhere(holders)), holders);
  return receipt;
}

/** Explanations that belong to no work, or that a receipt has no room for, get a receipt of their own. */
async function writeAlone(ledger: Ledger, view: SessionView, notes: readonly LedgerActivityRecord[], holders: Holders): Promise<LedgerReceipt | undefined> {
  let written: LedgerReceipt | undefined;
  for (let left: readonly LedgerActivityRecord[] = notes; left.length > 0; ) {
    const first = left[0] as LedgerActivityRecord;
    const id = receiptIds.open(view.session, first.id);
    // It was written down before, and somebody erased it or took it out since.
    if (ledger.erasures.records.has(id) || (await ledger.record(id))) {
      left = left.slice(1);
      continue;
    }
    const { fields, rest } = withWords(view.withoutWork(left), left, holders);
    const receipt = await ledger.addReceipt({ ...fields, ...said(fields, view, { ...emptyUnit(), notes: [...left] }), authored: [] }, { id, at: left.at(-1)?.at });
    written ??= receipt;
    left = rest;
  }
  return written;
}

/** What the explanations in a receipt that is about no work call it, and how they say it ended. */
function said(fields: LedgerReceiptFields, view: SessionView, unit: WorkUnit): Partial<LedgerReceiptFields> {
  const keeps = (name: string): boolean => fields.authored?.includes(name) === true;
  const named = keeps("title") ? undefined : view.lastSaid(fields, unit, "title");
  const ended = keeps("outcome") ? undefined : view.lastSaid(fields, unit, "outcome");
  return {
    ...(named ? { title: named.activity.explanation?.title as string, evidence: (fields.evidence ?? []).map((item) => markedFor(item, named.id)) } : {}),
    ...(ended ? { outcome: ended.activity.explanation?.outcome as LedgerReceiptOutcome } : {}),
  };
}

/** Which explanation gave a receipt its name is noted, so the name can stay when that explanation expires. */
function markedFor(item: LedgerEvidenceRef, named: string | undefined): LedgerEvidenceRef {
  return item.kind === "activity" && isExplanation(item.note) ? { ...item, note: item.ref === named ? titleMark : explanationMark } : item;
}

/** Most receipts that can have begun with the same edit or commit. */
const maxNamesakes = 100;

/**
 * The id a change gets a receipt under, and the receipt that has it already.
 * One that went on with another part of the same work, or that somebody moved to
 * other commits, is not in the way. A commit whose receipt was erased gets none.
 */
async function freeId(ledger: Ledger, idFor: (times: string) => string, fits: (same: LedgerReceipt) => boolean, afterErasing = true): Promise<{ readonly id: string; readonly same?: LedgerReceipt } | undefined> {
  for (let times = 0; times < maxNamesakes; times += 1) {
    const id = idFor(times === 0 ? "" : ` ${times}`);
    if (ledger.erasures.records.has(id)) {
      if (!afterErasing) return undefined;
      continue;
    }
    const same = (await ledger.record(id)) as LedgerReceipt | undefined;
    if (!same) return { id };
    if (!isDetached(same) && fits(same)) return { id, same };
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
async function refresh(ledger: Ledger, view: SessionView, id: string, unit: WorkUnit, notes: readonly LedgerActivityRecord[], holders: Holders): Promise<LedgerReceipt> {
  const { origin } = (unit.edits.at(-1) ?? unit.commits.at(-1) ?? unit.notes.at(-1) ?? { activity: { origin: consolidator } }).activity;
  const at = [...unit.edits, ...unit.commits, ...notes].map((item) => item.at).sort().at(-1);
  const { thread, session, run } = origin;
  let left: readonly LedgerActivityRecord[] = [];
  const receipt = (await ledger.update(
    id,
    async (record) => {
      const { fields } = record as LedgerReceipt;
      const words = withWords(fields, notes, holders);
      left = words.rest;
      const added = changesBetween(fields, words.fields);
      // When there is something to write anyway, everything else is brought up to date with it.
      const patch = { ...added, ...(await observedChanges(ledger, view, { ...(record as LedgerReceipt), fields: words.fields }, unit, record.conflicts.length > 0, Object.keys(added).length > 0)) };
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
    { origin: { ...consolidator, thread, session, run }, ...(at === undefined ? {} : { at }) },
  )) as LedgerReceipt;
  await writeAlone(ledger, view, left.filter(isNowhere(holders)), holders);
  return receipt;
}

async function observedChanges(ledger: Ledger, view: SessionView, receipt: LedgerReceipt, unit: WorkUnit, disputed: boolean, anyway = false): Promise<Partial<LedgerReceiptFields>> {
  const { fields } = receipt;
  if (unit.edits.length + unit.commits.length === 0) return changesBetween(fields, { ...fields, ...said(fields, view, unit) });
  // Several conversations can have seen a commit that none of them made. The first one says what is in it.
  if (fields.origin.session !== view.session) return {};
  // While someone has to choose between two versions, both keep what they have.
  const replace = !disputed && view.holds(fields, unit);
  const files = fields.authored?.includes("files") ? (fields.files ?? []) : replace || unit.exact ? unit.files : union(fields.files, unit.files);
  const observed = await view.observe(ledger, unit, files, (fields.commits ?? []).filter((sha) => !view.commits.has(sha)));
  // Somebody who knows more took back that it landed. It takes seeing it on the main branch to say so again.
  const takenBack = observed.landed && !observed.onLandedBranch && !view.complete && fields.outcome !== "landed" && (await wasLanded(ledger, receipt.id));
  const seen = takenBack ? { ...observed, landed: false } : observed;
  if (!replace && !anyway && !hasNews(fields, seen)) return withoutStaleChecks(fields, view.lastEditOf(fields.files ?? [], unit)?.at);
  const next = ledger.sanitize(combine(fields, seen, { replace, view, unit }));
  const changed = changesBetween(fields, next);
  return anyway || (await isWorthWriting(ledger, receipt, next, Object.keys(changed))) ? changed : {};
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
function combine(fields: LedgerReceiptFields, seen: Observation, { replace, view, unit }: { readonly replace: boolean; readonly view: SessionView; readonly unit: WorkUnit }): Fields {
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
  // Explanations and absorbed receipts stay listed, because that is how their words are known to be in here.
  const kept = (fields.evidence ?? []).filter((item) => !isWork(item) || !(view.sees(item.ref) || view.erased.has(item.ref)));
  // The latest name an explanation gave it. One that expired here is still on the receipt.
  const named = keeps("title") ? undefined : view.lastSaid(fields, unit, "title");
  const before = named ? undefined : kept.find((item) => item.note === titleMark && (!replace || !view.sees(item.ref)));
  const marked = kept.map((item) => markedFor(item, named?.id ?? before?.ref));
  const refs = new Map([...marked, ...seen.evidence].map((item) => [`${item.kind}:${item.ref}`, item]));
  const verified = observedOutcome({ ...fields, verification, editedAt }) === "passed";
  const counts = [fields.activity, seen.activity].filter((item) => item !== undefined);
  const most = (name: keyof LedgerReceiptActivity): number => Math.max(...counts.map((item) => item[name] ?? 0));
  const title = named?.activity.explanation?.title ?? (before ? fields.title : undefined) ?? seen.subject ?? plainTitle(request, areas);
  // Whoever says how far the work got knows better, but not that it reached the main branch since they called it done.
  const said = keeps("outcome") && !(fields.outcome === "completed" && seen.landed);
  // How far an explanation says it got holds until the work goes on.
  const told = view.lastSaid(fields, unit, "outcome")?.activity.explanation?.outcome;
  const landed = seen.landed || (fields.outcome === "landed" && !(replace && view.complete));
  const outcome: LedgerReceiptOutcome = landed ? "landed" : (told ?? (commits.length > 0 || verified ? "completed" : "attempted"));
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

/** What a commit calls its work. */
function subjectOf({ commits }: WorkUnit): string | undefined {
  const commit = commits.at(-1)?.activity.commit;
  return commit && (clip(commit.subject, 200) || `Commit ${commit.sha.slice(0, 10)}`);
}

/** What work is called that nobody named. */
function plainTitle(request: string | undefined, areas: readonly string[] = []): string {
  return request ? clip(request, 100) : `Changes to ${areas.slice(0, 3).join(", ") || "the project"}`;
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
  if (changed.includes("commits") || (changed.includes("outcome") && next.outcome === "landed" && !(await wasLanded(ledger, id)))) return true;
  if (Date.parse(next.completedAt ?? "") - Date.parse(fields.completedAt ?? "") >= dayMs) return true;
  const results = ({ verification = [] }: LedgerReceiptFields): string => verification.map((item) => `${item.command}\n${item.outcome}`).sort().join("\n");
  const tells = changed.some((name) => !quietFields.includes(name) && (name !== "verification" || results(fields) !== results(next)));
  if (!tells && (next.activity?.edits ?? 0) < 2 * (fields.activity?.edits ?? 0)) return false;
  const size = JSON.stringify(next).length;
  const spent = (await ledger.revisions(id)).reduce((sum, revision) => sum + (isConsolidator(revision.by) ? JSON.stringify(revision.fields).length : 0), 0);
  return spent + size <= freeBytes + revisionsWorth * size;
}

async function wasLanded(ledger: Ledger, id: string): Promise<boolean> {
  return (await ledger.revisions(id)).some(({ fields }) => "outcome" in fields && fields.outcome === "landed");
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
  const unit = view.timeline.busiest(edits, fields.files);
  const owner = unit && written.get(unit);
  const whole = view.holds(fields) && !(fields.evidence ?? []).some((item) => view.erased.has(item.ref));
  if (owner !== undefined && owner !== id && whole) return absorb(ledger, owner, id);
  if (!isOpen(receipt)) return;
  const gone = edits.length > 0 && !unit && whole;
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
  if (!record.fields.commits?.includes(sha)) return;
  if (unit.edits.length > 0 && record.id !== receiptIds.commit(sha)) {
    const spare = (await ledger.record(receiptIds.commit(sha))) as LedgerReceipt | undefined;
    if (spare && !isDetached(spare) && isInForce(spare.truth.status) && (spare.fields.activity?.edits ?? 0) === 0) await absorb(ledger, id, spare.id);
  } else if (unit.edits.length === 0 && (record.fields.activity?.edits ?? 0) === 0 && isInForce(record.truth.status)) {
    // Whichever conversation goes on first puts the two together.
    const made = (await ledger.recordsForCommit(sha)).find((other) => other.id !== id && !isDetached(other) && isInForce(other.truth.status) && (other.fields.activity?.edits ?? 0) > 0);
    if (made) return absorb(ledger, made.id, id);
  }
  for (const other of await ledger.linkedFrom(id)) {
    if (other.kind !== "receipt" || !absorbedIds(other).includes(id)) continue;
    // It is in good hands with a receipt of the same commit, unless this conversation has edits of its own to tell about.
    if (other.fields.commits?.includes(sha) && ((record.fields.activity?.edits ?? 0) === 0 || other.fields.origin.session === record.fields.origin.session)) continue;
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
        evidence: [...(words(fields).evidence ?? fields.evidence ?? []).filter((item) => !before.includes(item)), { kind: "record" as const, ref: target, note: mark }],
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
    add<LedgerRelation>("relations", withoutSource),
    // Where the words of an explanation are, it must not be put in again.
    add<LedgerEvidenceRef>("evidence", (item) => `${item.kind}:${item.ref}`, (item) => isExplanation(item.note) || (item.kind !== "activity" && item.kind !== "record")),
    add<LedgerVerificationResult>("verification", same, (item) => item.activity === undefined),
  ];
  return (into) => {
    const said = (["title", "request"] as const).filter((name) => !disputed.includes(name) && from.authored?.includes(name) && from[name] !== into[name] && copied.every((fields) => fields[name] !== from[name]));
    const chosen = said.filter((name) => !into.authored?.includes(name));
    // Two people can have named the same work. One name stays, and the other is still something they said about it.
    const spare = said.filter((name) => into.authored?.includes(name)).map((name): LedgerStatement => ({ text: from[name] as string, basis: "authored" }));
    // An explanation names the work of its own conversation. Elsewhere that name is one more thing it said.
    const source = from.origin.session === into.origin.session || copied.length > 0 ? undefined : from.evidence?.find((item) => item.note === titleMark);
    if (source && from.title !== into.title) spare.push({ text: from.title, basis: "authored", evidence: [source.ref] });
    const own = (["outcome", "areas", "symbols"] as const).filter((name) => !disputed.includes(name) && from.authored?.includes(name) && !into.authored?.includes(name) && copied.length === 0);
    const result = Object.assign(
      {},
      ...lists.map((list) => list(into)),
      ...[...chosen, ...own].map((name) => ({ [name]: from[name] })),
      from.release !== undefined && into.release === undefined ? { release: from.release } : {},
      chosen.length + own.length > 0 ? { authored: [...new Set([...(into.authored ?? []), ...chosen, ...own])].sort() } : {},
    ) as Partial<Fields>;
    return spare.length > 0 ? { ...result, summary: [...(result.summary ?? into.summary ?? []), ...spare] } : result;
  };
}

/** Whether evidence is something the work was made of, and not words that were put into the receipt. */
function isWork({ kind, note }: LedgerEvidenceRef): boolean {
  return kind === "activity" && !isExplanation(note);
}

/** The receipts each explanation was in when consolidation began. */
type Holders = ReadonlyMap<string, readonly LedgerReceipt[]>;

/** Words that a receipt has no room for stay in the one they were in. */
function isNowhere(holders: Holders): (note: LedgerActivityRecord) => boolean {
  return (note) => !(holders.get(note.id) ?? []).some((receipt) => isInForce(receipt.truth.status));
}

/** Largest receipt that takes in more words, as JSON. An event may be twice that. */
const maxWordBytes = 120 * 1024;

/**
 * Put explanations into a receipt. Each is put in once, and the receipt lists
 * it from then on, so what someone takes out stays out. What comes from another
 * receipt comes the way it was there. `rest` is what there is no room for.
 */
function withWords(fields: LedgerReceiptFields, notes: readonly LedgerActivityRecord[], holders: Holders): { readonly fields: LedgerReceiptFields; readonly rest: readonly LedgerActivityRecord[] } {
  let result = fields;
  const rest: LedgerActivityRecord[] = [];
  for (const note of notes) {
    if (explanationsIn(result).includes(note.id)) continue;
    const from = (holders.get(note.id) ?? []).find((receipt) => isInForce(receipt.truth.status));
    const next: LedgerReceiptFields = {
      ...result,
      ...withExplanation(result, from ? wordsFrom(from.fields, note.id) : wordsOfExplanation(note.activity.explanation as LedgerExplanation, note.id)),
      evidence: [...(result.evidence ?? []), { kind: "activity", ref: note.id, note: explanationMark }],
    };
    // One always fits into a receipt of its own, because it was an event itself.
    const alone = explanationsIn(result).length === 0 && wordLists.every((name) => listIn(result, name).length === 0);
    if (alone || (JSON.stringify(next).length <= maxWordBytes && wordLists.every((name) => listIn(next, name).length <= maxStatements))) result = next;
    else rest.push(note);
  }
  return { fields: result, rest };
}

const wordLists = [...statementFields, "followUps", "alternatives", "relations"] as const;

type Sourced = { readonly evidence?: readonly string[] };

function listIn(fields: Partial<LedgerReceiptFields>, name: (typeof wordLists)[number]): readonly Sourced[] {
  return fields[name] ?? [];
}

/** The words of an explanation, each with the activity it comes from if there is any. */
function wordsOfExplanation(explanation: LedgerExplanation, id?: string): Words {
  const basis = explanation.basis ?? "authored";
  const from = id === undefined ? {} : { evidence: [id] };
  const statements = (texts: readonly string[] | undefined): readonly LedgerStatement[] => [...new Set((texts ?? []).map((text) => text.trim()).filter(Boolean))].map((text) => ({ text, basis, ...from }));
  return {
    ...Object.fromEntries(statementFields.map((name) => [name, statements(explanation[name])])),
    followUps: (explanation.followUps ?? []).map((item) => ({ ...item, ...from })),
    alternatives: (explanation.alternatives ?? []).map((item) => ({ ...item, ...from })),
    // Only consolidation says that one receipt is part of another.
    relations: (explanation.relations ?? []).filter((relation) => relation.type !== "absorbs").map((item) => ({ ...item, ...from })),
  };
}

/** What a receipt still says of the words of one explanation. */
function wordsFrom(fields: LedgerReceiptFields, id: string): Words {
  return Object.fromEntries(wordLists.map((name) => [name, listIn(fields, name).flatMap((item) => (item.evidence?.includes(id) ? [{ ...item, evidence: [id] }] : []))]));
}

/** What changes in a receipt when the words of these explanations go. What others said as well stays. */
function withoutWords(fields: LedgerReceiptFields, ids: ReadonlySet<string>, subject?: string): Partial<LedgerReceiptFields> {
  const left = (item: Sourced): readonly Sourced[] => {
    const evidence = item.evidence?.filter((id) => !ids.has(id));
    if (!evidence || evidence.length === item.evidence?.length) return [item];
    return evidence.length > 0 ? [{ ...item, evidence }] : [];
  };
  const named = !fields.authored?.includes("title") && (fields.evidence ?? []).some((item) => item.note === titleMark && ids.has(item.ref));
  return changesBetween(fields, {
    ...fields,
    ...(named ? { title: subject ?? plainTitle(fields.request, fields.areas) } : {}),
    ...Object.fromEntries(wordLists.map((name) => [name, listIn(fields, name).flatMap(left)])),
    evidence: (fields.evidence ?? []).filter((item) => !(isExplanation(item.note) && ids.has(item.ref))),
  });
}

/**
 * Take words out of receipts they do not belong to. Work that was explained
 * together can be committed apart, and only then is it known which is which.
 * They are in the right one already, so nothing is lost on the way.
 */
async function placeWords(ledger: Ledger, view: SessionView, places: ReadonlyMap<LedgerActivityRecord, string>, holders: Holders, written: ReadonlyMap<WorkUnit, string>): Promise<void> {
  const subjects = new Map([...written].flatMap(([unit, id]) => (unit.commits.length > 0 ? [[id, subjectOf(unit)] as const] : [])));
  const misplaced = new Map<string, { readonly target: string; readonly notes: Set<string> }>();
  for (const [note, target] of places) {
    for (const receipt of holders.get(note.id) ?? []) {
      if (receipt.id === target || !isInForce(receipt.truth.status) || !view.canMove(note, receipt)) continue;
      const { notes } = misplaced.get(receipt.id) ?? { notes: new Set<string>() };
      misplaced.set(receipt.id, { target, notes: notes.add(note.id) });
    }
  }
  for (const [id, { target, notes }] of misplaced) {
    const { fields } = (await ledger.record(id)) as LedgerReceipt;
    // A receipt that was about nothing else is part of the other one now.
    const rest = explanationsIn(fields).some((note) => !notes.has(note));
    if (!rest && !fields.commits?.length && !fields.files?.length && !fields.activity?.edits) {
      await absorb(ledger, target, id);
      continue;
    }
    await ledger.update(
      id,
      async (record) => {
        const patch = withoutWords(record.fields as LedgerReceiptFields, notes, subjects.get(id));
        return Object.keys(patch).length > 0 ? patch : undefined;
      },
      { origin: consolidator },
    );
  }
}

/** The receipt each explanation belongs in, as far as it is in there. */
async function placesOf(ledger: Ledger, units: readonly WorkUnit[], written: ReadonlyMap<WorkUnit, string>, holders: Holders, used: ReadonlySet<string>): Promise<ReadonlyMap<LedgerActivityRecord, string>> {
  const places = new Map<LedgerActivityRecord, string>();
  for (const unit of units) {
    const id = written.get(unit);
    const receipt = id === undefined ? undefined : ((await ledger.record(id)) as LedgerReceipt);
    const here = new Set(receipt ? explanationsIn(receipt.fields) : []);
    for (const note of [...unit.notes, ...unit.remarks]) {
      // Words about work that is gone belong in the receipt it had.
      const homes = unit.edits.length + unit.commits.length > 0 ? [] : (holders.get(note.id) ?? []).filter((holder) => !used.has(holder.id) && isInForce(holder.truth.status));
      const [home = here.has(note.id) ? id : undefined] = homes.map((holder) => holder.id).sort(compareText);
      if (home !== undefined) places.set(note, home);
    }
  }
  return places;
}

type Words = Pick<LedgerReceiptFields, (typeof wordLists)[number]>;

/** What a receipt says once these words are added to it. */
function withExplanation(fields: LedgerReceiptFields, input: Words): Words {
  const merge = <T extends Sourced>(current: readonly T[] | undefined, fresh: readonly T[] | undefined, key: (item: T) => string): readonly T[] | undefined => {
    if (!fresh?.length) return current;
    const items = new Map((current ?? []).map((item) => [key(item), item]));
    for (const item of fresh) {
      const known = items.get(key(item));
      // Saying something again does not undo what became of it since. What a person said has no source.
      if (!known) items.set(key(item), item);
      else if (known.evidence?.length && item.evidence) items.set(key(item), { ...known, evidence: [...new Set([...known.evidence, ...item.evidence])].slice(0, maxStatements) });
    }
    return [...items.values()];
  };
  return {
    ...Object.fromEntries(statementFields.map((name) => [name, merge(fields[name], input[name], (item) => item.text)])),
    followUps: merge(fields.followUps, input.followUps, (item) => item.text),
    alternatives: merge(fields.alternatives, input.alternatives, (item) => item.option),
    relations: merge(fields.relations, input.relations, withoutSource),
  };
}

function withoutSource(item: Sourced): string {
  const { evidence: _evidence, ...words } = item;
  return canonicalJson(words);
}

/**
 * Add an explanation to one receipt. To explain the work at hand, before it has
 * a receipt, use `LedgerRecorder.explain`.
 */
export async function annotateReceipt(ledger: Ledger, ref: string, explanation: LedgerExplanation, options: { readonly origin: LedgerOrigin; readonly at?: string }): Promise<LedgerReceipt> {
  const receipt = await ledger.record(ref);
  if (receipt?.kind !== "receipt") throw new LedgerError("record-not-found", `No receipt ${ref}`, { record: ref });
  const { title, outcome } = explanation;
  const done = new Set((explanation.followUps ?? []).filter((item) => item.done).map((item) => item.text));
  return (await ledger.update(
    receipt.id,
    async (record) => {
      const words = withExplanation(record.fields as LedgerReceiptFields, wordsOfExplanation(explanation));
      const followUps = words.followUps?.map((item) => (done.has(item.text) ? { ...item, done: true } : item));
      const patch = { ...words, followUps, ...(title ? { title } : {}), ...(outcome ? { outcome } : {}) };
      return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    },
    options,
  )) as LedgerReceipt;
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
  /** Activity that receipts rest on and that somebody erased. Nobody knows more about it. */
  readonly erased = new Set<string>();
  private readonly landedBranches: readonly string[];
  /** For each position, how many commands came before it, and the last request that did. */
  private readonly commands: readonly number[];
  private readonly requests: readonly (LedgerActivityRecord | undefined)[];
  private readonly requestOf = new Map<string, LedgerActivityRecord>();
  private readonly pullRequests: readonly PullRequestStep[];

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
    this.pullRequests = pullRequestSteps(items);
  }

  static async open(ledger: Ledger, options: ConsolidateOptions): Promise<SessionView> {
    const horizon = await ledger.horizon();
    const { session } = options;
    const own = await pages(async (cursor) => ledger.activity({ session, limit: 500, ...cursor }), maxActivity);
    // What was recorded late can be about a time that expired, when nobody knows any more what else happened.
    const since = own.length >= maxActivity ? isoAt((own.at(-1) as LedgerActivityRecord).clock) : horizon ? isoAt(horizon) : "";
    const items = await Promise.all(own.filter((item) => item.at >= since).map(async (item) => seenBy(ledger, session, item)));
    const places = new Map(items.flatMap(({ activity: { type, origin } }) => (type === "edit" && origin.worktree !== undefined ? [[`${origin.computer ?? ""}\n${origin.worktree}`, origin] as const] : [])));
    const known = new Set(items.map(factOf));
    const first = items.reduce((earliest, item) => (item.at < earliest ? item.at : earliest), "~");
    const outside: LedgerActivityRecord[] = [];
    for (const { worktree, computer } of places.values()) {
      const made = await pages(async (cursor) => ledger.activity({ types: ["commit", "merge"], worktree: worktree as string, since: first, limit: 500, ...cursor }), 2_000);
      outside.push(...made.filter((item) => !known.has(factOf(item)) && item.at >= first && item.activity.origin.computer === computer));
    }
    // A host can report a turn's edits and commands after the fact, so go by when they happened.
    const all = [...items, ...outside].sort((left, right) => compareText(happened(left), happened(right)) || compareText(left.clock, right.clock));
    return new SessionView(all, new Set(outside.map((item) => item.id)), since, options);
  }

  async learnErased(ledger: Ledger, receipts: readonly LedgerReceipt[]): Promise<void> {
    const missing = new Set(receipts.flatMap(({ fields }) => (fields.evidence ?? []).flatMap((item) => (isWork(item) && !this.sees(item.ref) ? [item.ref] : []))));
    if (missing.size === 0) return;
    for (const [id, state] of await ledger.store.known([...missing])) if (state === "erased") this.erased.add(id);
  }

  /** Whether nothing this conversation did has expired here. */
  get complete(): boolean {
    return this.since === "";
  }

  sees(id: string): boolean {
    return this.timeline.position.has(id);
  }

  /** Whether this computer knows all that an explanation can be about, and all the work of the receipt it is in. */
  canMove(note: LedgerActivityRecord, { fields }: Pick<LedgerReceipt, "fields">): boolean {
    return (this.complete || this.timeline.placed.has(note.id)) && fields.origin.session === this.session && !isDetached({ fields }) && this.holds(fields);
  }

  /** The latest explanation in a receipt that gives it a name, or that says how it ended and was not followed by more work. */
  lastSaid(fields: LedgerReceiptFields, { notes, remarks, edits, commits }: WorkUnit, name: "title" | "outcome"): LedgerActivityRecord | undefined {
    const { timeline } = this;
    const here = new Set(notes);
    const said = explanationsIn(fields)
      .flatMap((id) => timeline.items[timeline.position.get(id) ?? -1] ?? [])
      // One that belongs elsewhere still counts as long as this computer cannot move it there.
      .filter((note) => note.activity.explanation?.[name] !== undefined && !remarks.includes(note) && (here.has(note) || !this.canMove(note, { fields })))
      .sort((left, right) => timeline.at(left) - timeline.at(right))
      .at(-1);
    return said && name === "outcome" && [...edits, ...commits].some((item) => timeline.at(item) > timeline.at(said)) ? undefined : said;
  }

  /** Whether all the activity behind a receipt is here. */
  holds({ startedAt = "", evidence = [] }: LedgerReceiptFields, unit?: WorkUnit): boolean {
    return startedAt >= this.since && !(this.since !== "" && unit?.unsure) && evidence.every((item) => !isWork(item) || this.sees(item.ref) || this.erased.has(item.ref));
  }

  /** The edits a receipt points to, as far as they are here. */
  editsBehind({ evidence = [] }: LedgerReceiptFields): readonly string[] {
    return evidence.flatMap(({ kind, ref, note }) => (kind === "activity" && note !== otherMark && this.timeline.items[this.timeline.position.get(ref) ?? -1]?.activity.type === "edit" ? [ref] : []));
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
    const onLandedBranch = [...branches].some((branch) => this.landedBranches.includes(branch));
    const pulls = commit ? this.pullRequestsOf(commit, branches) : [];
    const files = new Set(unit.files);
    const symbols = new Set(unit.edits.flatMap((edit) => (edit.activity.files ?? []).filter((file) => files.has(file.path)).flatMap((file) => file.symbols ?? [])));
    const evidence = [request, first, ...unit.edits.slice(-shownEdits), edited].flatMap((item): readonly LedgerEvidenceRef[] =>
      item === undefined || item.activity.commit || item.activity.explanation ? [] : [{ kind: "activity", ref: item.id, ...(item === edited && !unit.edits.includes(item) ? { note: otherMark } : {}) }],
    );
    const times = [first.at, last.at, commit?.at, ...checks.map((item) => item.at)].filter((value) => value !== undefined);
    const subject = subjectOf(unit);
    return {
      origin,
      ...(request ? { request: request.activity.summary } : {}),
      ...(subject ? { subject } : {}),
      files: about,
      moreFiles: unit.moreFiles,
      symbols: [...symbols],
      commits: unit.commits.flatMap((item) => item.activity.commit?.sha ?? []),
      pullRequests: [...new Set(pulls.map((step) => step.url))],
      relations,
      onLandedBranch,
      landed: onLandedBranch || pulls.some((step) => step.merged && step.base !== undefined && this.landedBranches.includes(step.base)),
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
      evidence: [...new Map(evidence.map((item) => [item.ref, item])).values()],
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
    return {
      title: clip(request?.activity.summary ?? first.activity.summary, 100),
      outcome: "completed",
      origin: first.activity.origin,
      ...(request ? { request: request.activity.summary, evidence: [{ kind: "activity", ref: request.id }] } : {}),
      startedAt: request && request.at < at ? request.at : at,
      completedAt: (notes.at(-1) as LedgerActivityRecord).at,
    };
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
   * The pull requests a commit went into: those from its branch that were merged
   * with it, or else the one that was open then, or the next one opened. One
   * without a branch could be anybody's.
   */
  private pullRequestsOf(commit: LedgerActivityRecord, branches: ReadonlySet<string>): readonly PullRequestStep[] {
    const position = this.timeline.at(commit);
    const matches = this.pullRequests.filter(({ branch }) => branch !== undefined && branches.has(branch) && !this.landedBranches.includes(branch));
    const contains = ({ branch, head, closedAt = Infinity }: PullRequestStep): boolean | undefined => {
      const last = head ?? this.timeline.items.filter(({ activity }, index) => index < closedAt && activity.type === "commit" && activity.origin.branch === branch).at(-1)?.activity.commit?.sha;
      if (last === undefined) return undefined;
      // Even when nobody knows what it was built on, one that was made after the last one pushed is not in there.
      return this.timeline.leadsTo(commit.activity.commit?.sha ?? "", last) ?? (position > this.timeline.madeAt(last) ? false : undefined);
    };
    const open = matches.filter((step) => !step.merged);
    const merged = matches.filter((step) => step.merged && contains(step));
    // When nobody knows what it was built on, it went along with the first merge after it.
    const next = matches.find((step) => step.merged && position < (step.closedAt ?? Infinity) && contains(step) === undefined);
    if (merged.length > 0 || next) return merged.length > 0 ? merged : [next as PullRequestStep];
    const current = open.filter((step) => step.openedAt < position && (step.closedAt ?? Infinity) > position).at(-1) ?? open.find((step) => step.openedAt > position);
    return current ? [current] : [];
  }
}

/** What a conversation saw for itself, when several saw the same and another one is shown. It says which run it belongs to. */
async function seenBy(ledger: Ledger, session: string, item: LedgerActivityRecord): Promise<LedgerActivityRecord> {
  const { key, origin } = item.activity;
  if (key === undefined || origin.session === session) return item;
  for (const { id, at, clock, body } of await ledger.store.named(`key:${key}`)) {
    if (body.kind === "activity" && body.activity.origin.session === session) return { id, at, clock, activity: body.activity };
  }
  return item;
}

function factOf({ id, activity }: LedgerActivityRecord): string {
  return activity.commit?.sha ?? id;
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

/** A pull request from when it was opened until it was merged or closed. Opening it again begins another one. */
interface PullRequestStep {
  readonly url: string;
  readonly branch?: string;
  readonly base?: string;
  readonly head?: string;
  /** Positions in the conversation. */
  readonly openedAt: number;
  readonly closedAt?: number;
  readonly merged: boolean;
}

function pullRequestSteps(items: readonly LedgerActivityRecord[]): readonly PullRequestStep[] {
  const steps: PullRequestStep[] = [];
  for (const [index, { activity }] of items.entries()) {
    if (!activity.pullRequest) continue;
    const { url, state, branch, base, head } = activity.pullRequest;
    const last = steps.map((step) => step.url).lastIndexOf(url);
    const known = steps[last];
    const facts = { ...(branch ? { branch } : {}), ...(base ? { base } : {}), ...(head ? { head } : {}) };
    // Anything else about one that is closed is news of how that ended, or the same news again.
    if (known && (known.closedAt === undefined || state !== "open")) {
      steps[last] = { ...known, ...facts, ...(state === "open" ? {} : { closedAt: known.closedAt ?? index, merged: known.merged || state === "merged" }) };
    } else {
      const { branch: from, base: into } = known ?? {};
      steps.push({ url, ...(from ? { branch: from } : {}), ...(into ? { base: into } : {}), ...facts, openedAt: index, ...(state === "open" ? {} : { closedAt: index }), merged: state === "merged" });
    }
  }
  return steps;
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
