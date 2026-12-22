import { isCoveragePattern } from "../pathPatterns.js";
import { canonicalJson, compareEvents, compareText } from "./identity.js";
import {
  type LedgerAssessment,
  type LedgerEvent,
  type LedgerKnowledgeFields,
  type LedgerOrigin,
  type LedgerReceiptFields,
  type LedgerRecordFields,
  type LedgerRecordKind,
  type LedgerRelation,
  type LedgerTruthStatus,
} from "./model.js";
import { isObservedField, isSharedList, joinChecks, observedOutcome } from "./receipt.js";
import type { LedgerIndexRow } from "./store.js";
import { tokenize } from "./text.js";

export interface LedgerFieldConflict {
  readonly field: string;
  /** The competing values, latest first. The first one is shown until someone resolves it. */
  readonly values: readonly {
    readonly value: unknown;
    readonly event: string;
    readonly at: string;
    readonly origin: LedgerOrigin;
  }[];
}

export interface LedgerTruth {
  readonly status: LedgerTruthStatus;
  readonly reason: string;
  /** When the status began. */
  readonly since: string;
  readonly by?: LedgerOrigin;
  /** The record whose relation set this status. */
  readonly source?: string;
  readonly scope?: readonly string[];
  /** Records judge each other in a circle here, so none of them came first. */
  readonly circular?: true;
}

interface LedgerRecordBase {
  readonly id: string;
  /** Short human-readable name, for example `R12`. It never names two records. */
  readonly label: string;
  readonly number?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly clock: string;
  readonly revisions: number;
  /** Event ids an update must name as its parents. More than one means concurrent edits. */
  readonly heads: readonly string[];
  readonly conflicts: readonly LedgerFieldConflict[];
  readonly truth: LedgerTruth;
}

export interface LedgerReceipt extends LedgerRecordBase {
  readonly kind: "receipt";
  readonly fields: LedgerReceiptFields;
}

export interface LedgerKnowledge extends LedgerRecordBase {
  readonly kind: "knowledge";
  readonly fields: LedgerKnowledgeFields;
}

export type LedgerRecord = LedgerReceipt | LedgerKnowledge;

/** A record as folded from its own events, before other records affect it. */
export interface FoldedRecord {
  readonly id: string;
  readonly kind: LedgerRecordKind;
  readonly fields: LedgerRecordFields;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly firstClock: string;
  readonly clock: string;
  readonly revisions: number;
  readonly heads: readonly string[];
  readonly conflicts: readonly LedgerFieldConflict[];
  readonly number?: number;
  readonly assessments: readonly { readonly assessment: LedgerAssessment; readonly event: string; readonly clock: string; readonly at: string }[];
  /** Each current relation with the revision that first declared it. */
  readonly relations: readonly {
    readonly relation: LedgerRelation;
    readonly event: string;
    readonly clock: string;
    readonly at: string;
    readonly answers: readonly string[];
  }[];
}

type RevisionEvent = LedgerEvent & {
  readonly body: Extract<LedgerEvent["body"], { readonly kind: "receipt" | "knowledge" }>;
};

function isRevision(event: LedgerEvent): event is RevisionEvent {
  return event.body.kind === "receipt" || event.body.kind === "knowledge";
}

/** Fold every event about one record. The result depends only on the set of events. */
export function foldRecord(id: string, events: readonly LedgerEvent[]): FoldedRecord | undefined {
  const ordered = [...events].sort(compareEvents);
  const kind: LedgerRecordKind = id.startsWith("rcp_") ? "receipt" : "knowledge";
  const revisions = ordered.filter((event): event is RevisionEvent => isRevision(event) && event.body.kind === kind);
  const [first] = revisions;
  if (!first) return undefined;
  const replaced = new Set(revisions.flatMap((event) => event.body.parents));
  const heads = revisions.filter((event) => !replaced.has(event.id));
  const merged = mergeHeads(revisions, heads);
  const latest = revisions.at(-1) as RevisionEvent;
  const [number] = ordered.flatMap((event) => (event.body.kind === "number" ? [event.body.number] : []));
  const relations = (merged.fields.relations ?? []).map((relation) => {
    const key = `${relation.type}\n${relation.target}`;
    const declared =
      revisions.find((event) =>
        event.body.fields.relations?.some((candidate) => `${candidate.type}\n${candidate.target}` === key),
      ) ?? latest;
    return { relation, event: declared.id, clock: declared.clock, at: declared.at, answers: declared.body.answers ?? [] };
  });
  return {
    id,
    kind,
    fields: merged.fields,
    createdAt: first.at,
    updatedAt: latest.at,
    firstClock: first.clock,
    clock: latest.clock,
    revisions: revisions.length,
    heads: heads.map((event) => event.id),
    conflicts: merged.conflicts,
    ...(number === undefined ? {} : { number }),
    assessments: ordered.flatMap((event) =>
      event.body.kind === "assessment" ? [{ assessment: event.body.assessment, event: event.id, clock: event.clock, at: event.at }] : [],
    ),
    relations,
  };
}

/**
 * Facts about the work rather than choices about it. Two computers can each
 * derive one commit's receipt and differ on these, and asking someone to pick
 * would not help, so a fixed rule does.
 */
const settledFields: Readonly<Record<string, (values: readonly unknown[], revisions: readonly RevisionEvent[]) => unknown>> = {
  origin: (_values, revisions) => (revisions[0] as RevisionEvent).body.fields.origin,
  startedAt: (values) => [...(values as readonly string[])].sort()[0],
  completedAt: (values) => [...(values as readonly string[])].sort().at(-1),
  editedAt: (values) => [...(values as readonly string[])].sort().at(-1),
  activity: (values) =>
    (values as readonly Readonly<Record<string, number>>[]).reduce((most, counts) =>
      Object.fromEntries([...new Set([...Object.keys(most), ...Object.keys(counts)])].map((name) => [name, Math.max(Number(most[name]) || 0, Number(counts[name]) || 0)])),
    ),
};

const outcomeOrder: readonly unknown[] = ["attempted", "completed", "landed", "abandoned"];

/**
 * Whether somebody chose the value a revision gives a field. Two computers can
 * each consolidate one conversation, and what Ledger filled in there gives way
 * to what a person or an agent wrote. Between two of its own values the work
 * that got further counts, or the later title.
 */
function isWritten({ body }: RevisionEvent, name: string): boolean {
  return body.kind === "knowledge" || !isObservedField(name) || body.fields.authored?.includes(name) === true;
}

function mergeHeads(
  revisions: readonly RevisionEvent[],
  heads: readonly RevisionEvent[],
  depth = 0,
): { readonly fields: LedgerRecordFields; readonly conflicts: readonly LedgerFieldConflict[] } {
  if (heads.length === 1) return { fields: (heads[0] as RevisionEvent).body.fields, conflicts: [] };
  const valueIn = (event: RevisionEvent, name: string): unknown => (event.body.fields as unknown as Readonly<Record<string, unknown>>)[name];
  const ancestors = commonAncestors(revisions, heads);
  // Computers that merged the same two revisions separately have both in common, so what they started from is those merged.
  const shared = depth < maxMergeDepth && ancestors.length > 0 ? mergeHeads(revisions, ancestors, depth + 1).fields : ancestors.at(-1)?.body.fields;
  const base = shared as unknown as Readonly<Record<string, unknown>> | undefined;
  const chosenBefore = (name: string): boolean => (base?.authored as readonly string[] | undefined)?.includes(name) === true;
  const names = new Set([...heads.map((event) => event.body.fields), ...(base ? [base] : [])].flatMap((fields) => Object.keys(fields)));
  const fields: Record<string, unknown> = {};
  const conflicts: LedgerFieldConflict[] = [];
  for (const name of [...names].sort()) {
    const original = base?.[name];
    const settle = settledFields[name];
    // Saying again what Ledger had filled in makes it theirs.
    const claimed = (head: RevisionEvent): boolean => isObservedField(name) && head.body.kind === "receipt" && isWritten(head, name) && !chosenBefore(name);
    const changed = heads.filter((head) => !same(valueIn(head, name), original) || claimed(head));
    if (settle) {
      const present = (changed.length > 0 ? changed.map((head) => valueIn(head, name)) : [original]).filter((value) => value !== undefined);
      if (present.length > 0) fields[name] = settle(present, revisions);
      continue;
    }
    const written = changed.filter((head) => isWritten(head, name));
    // Someone's own list replaces what Ledger worked out. A list that everyone adds to keeps what each of them added.
    const deciding = written.length > 0 && !isSharedList(name) ? written : changed;
    // Latest first, each value once.
    const choices = new Map<string, RevisionEvent>();
    for (const head of [...deciding].sort((left, right) => compareEvents(right, left))) {
      const value = valueIn(head, name);
      const key = value === undefined ? "" : canonicalJson(value);
      if (!choices.has(key)) choices.set(key, head);
    }
    const distinct = [...choices.values()];
    const lists = deciding.map((head) => valueIn(head, name));
    if (distinct.length === 0) {
      fields[name] = original;
    } else if (lists.every((value) => same(value, lists[0]))) {
      fields[name] = lists[0];
    } else if (lists.every((value) => value === undefined || Array.isArray(value))) {
      fields[name] = mergeLists(original as readonly unknown[] | undefined, [...deciding].sort(compareEvents).map((head) => valueIn(head, name) as readonly unknown[] | undefined));
    } else {
      fields[name] = valueIn(distinct[0], name);
      if (written.length === 0) {
        if (name === "outcome") fields[name] = distinct.map((head) => valueIn(head, name)).sort((left, right) => outcomeOrder.indexOf(right) - outcomeOrder.indexOf(left))[0];
        continue;
      }
      if (distinct.length === 1) continue;
      conflicts.push({
        field: name,
        values: distinct.slice(0, maxShownValues).map((head) => ({
          value: valueIn(head, name) ?? null,
          event: head.id,
          at: head.at,
          origin: head.body.by ?? head.body.fields.origin,
        })),
      });
    }
  }
  if (fields.verification) fields.verification = joinChecks(fields.verification as LedgerReceiptFields["verification"] ?? [], fields.editedAt as string | undefined);
  return {
    fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as unknown as LedgerRecordFields,
    conflicts,
  };
}

/** Merges of merges looked through to find what concurrent revisions started from. Honest histories need one or two. */
const maxMergeDepth = 20;

/** More competing values than anyone would read through. */
const maxShownValues = 20;

/** Three-way list merge: keep what every side kept, plus everything any side added. */
function mergeLists(base: readonly unknown[] | undefined, sides: readonly (readonly unknown[] | undefined)[]): readonly unknown[] {
  const keyed = (items: readonly unknown[] | undefined): Map<string, unknown> =>
    new Map((items ?? []).map((item) => [listKey(item), item]));
  const original = keyed(base);
  const lists = sides.map(keyed);
  const merged = new Map<string, unknown>();
  for (const [key, value] of original) {
    const current = lists.map((list) => list.get(key));
    if (current.some((item) => item === undefined)) continue;
    merged.set(key, current.find((item) => !same(item, value)) ?? value);
  }
  for (const list of lists) {
    for (const [key, value] of list) if (!original.has(key) && !merged.has(key)) merged.set(key, value);
  }
  return [...merged.values()];
}

/** Statements and follow-ups are the same item when their text matches, and activity when its id does, whatever else changed. */
function listKey(item: unknown): string {
  if (item !== null && typeof item === "object") {
    if ("text" in item) return `text:${String(item.text)}`;
    if ("kind" in item && item.kind === "activity" && "ref" in item) return `activity:${String(item.ref)}`;
  }
  return canonicalJson(item);
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * The latest revisions that every head descends from, oldest first. Each
 * revision collects which heads reach it, so the work grows with revisions
 * times heads over 32, and not with every path between them.
 */
function commonAncestors(revisions: readonly RevisionEvent[], heads: readonly RevisionEvent[]): readonly RevisionEvent[] {
  const width = Math.ceil(heads.length / 32);
  const byId = new Map(revisions.map((event) => [event.id, event]));
  const reached = new Map<string, Uint32Array>();
  for (const [index, head] of heads.entries()) {
    const bits = new Uint32Array(width);
    bits[index >> 5] = 1 << (index & 31);
    reached.set(head.id, bits);
  }
  // Only count parents named by revisions the heads descend from: the others never get their turn.
  const waiting = new Map<string, number>();
  const visited = new Set<string>();
  for (const queue = [...heads]; queue.length > 0; ) {
    const event = queue.pop() as RevisionEvent;
    if (visited.has(event.id)) continue;
    visited.add(event.id);
    for (const id of new Set(event.body.parents)) {
      waiting.set(id, (waiting.get(id) ?? 0) + 1);
      const parent = byId.get(id);
      if (parent) queue.push(parent);
    }
  }
  const ready = heads.filter((head) => !waiting.has(head.id));
  // An id is a hash of its parents' ids, so there are no circles and every revision gets its turn.
  for (let event = ready.pop(); event !== undefined; event = ready.pop()) {
    const own = reached.get(event.id) as Uint32Array;
    for (const id of new Set(event.body.parents)) {
      const parent = byId.get(id);
      if (!parent) continue;
      const bits = reached.get(id) ?? new Uint32Array(width);
      for (let word = 0; word < width; word += 1) (bits[word] as number) |= own[word] as number;
      reached.set(id, bits);
      const left = (waiting.get(id) as number) - 1;
      waiting.set(id, left);
      if (left === 0) ready.push(parent);
    }
  }
  const all = new Uint32Array(width);
  for (let index = 0; index < heads.length; index += 1) (all[index >> 5] as number) |= 1 << (index & 31);
  const common = revisions.filter((event) => reached.get(event.id)?.every((word, index) => word === all[index]));
  const older = new Set(common.flatMap((event) => event.body.parents));
  return common.filter((event) => !older.has(event.id));
}

const relationStatus: Partial<Record<LedgerRelation["type"], LedgerTruthStatus>> = {
  absorbs: "superseded",
  supersedes: "superseded",
  "partially-supersedes": "partially-superseded",
  reverts: "reverted",
  invalidates: "invalidated",
  disputes: "disputed",
};

/** Relation types that change whether their target still holds. */
export const truthRelations = Object.keys(relationStatus) as readonly LedgerRelation["type"][];

/** Loads folded records and the records that judge them. */
export interface TruthGraph {
  record(id: string): Promise<FoldedRecord | undefined>;
  /** Records with a truth relation to this one. */
  sources(id: string): Promise<readonly FoldedRecord[]>;
}

interface Judgment {
  readonly event: string;
  readonly clock: string;
  readonly answers: readonly string[];
  /** The record whose relation makes the judgment, if it only counts while that one holds. */
  readonly source?: string;
  readonly truth: LedgerTruth;
}

/**
 * Whether records still hold.
 *
 * A judgment is an assessment, or another record's relation. A relation counts
 * only while the record that declares it holds itself, so reverting a
 * replacement brings back what it replaced. A record that was absorbed is the
 * exception, because its work is described elsewhere now. Of the judgments that count, one
 * that another names in `answers` is out, and the latest of the rest decides.
 * Answers matter because clocks can be wrong: without them, a judgment dated in
 * 2099 could never be overruled.
 *
 * Records can judge each other in a circle. There is no first one to decide
 * then, so every judgment made from inside a circle counts. That rule, like the
 * rest, depends only on the events and not on where the calculation starts, and
 * the work grows with the number of judgments. What it finds is added to `truths`,
 * and what is there already is not worked out again.
 */
export async function resolveTruths(ids: Iterable<string>, graph: TruthGraph, truths: Map<string, LedgerTruth> = new Map()): Promise<ReadonlyMap<string, LedgerTruth>> {
  const judgments = new Map<string, readonly Judgment[]>();
  const records = new Map<string, FoldedRecord>();
  const judged = new Map<string, string[]>();
  for (const queue = [...ids]; queue.length > 0; ) {
    const id = queue.pop() as string;
    if (truths.has(id) || judgments.has(id)) continue;
    const record = await graph.record(id);
    if (!record) {
      judgments.set(id, []);
      continue;
    }
    records.set(id, record);
    const found = judgmentsOf(record, await graph.sources(id));
    judgments.set(id, found);
    for (const source of new Set(found.flatMap((item) => (item.source ? [item.source] : [])))) {
      const targets = judged.get(source);
      if (targets) targets.push(id);
      else judged.set(source, [id]);
      if (!judgments.has(source)) queue.push(source);
    }
  }
  const settled = (id: string): boolean => truths.has(id) && truths.get(id)?.circular !== true;
  const waiting = new Map<string, number>();
  const ready: string[] = [];
  for (const id of records.keys()) {
    const sources = new Set((judgments.get(id) ?? []).flatMap((item) => (item.source && !settled(item.source) ? [item.source] : [])));
    waiting.set(id, sources.size);
    if (sources.size === 0) ready.push(id);
  }
  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    truths.set(id, decide(records.get(id) as FoldedRecord, judgments.get(id) ?? [], truths));
    for (const target of judged.get(id) ?? []) {
      const left = (waiting.get(target) ?? 0) - 1;
      waiting.set(target, left);
      if (left === 0) ready.push(target);
    }
  }
  // What is left is in a circle, or judged from one.
  for (const [id, record] of records) if (!truths.has(id)) truths.set(id, { ...decide(record, judgments.get(id) ?? [], truths), circular: true });
  return truths;
}

function judgmentsOf(record: FoldedRecord, sources: readonly FoldedRecord[]): readonly Judgment[] {
  const judgments = record.assessments.map(({ assessment, clock, at, event }): Judgment => {
    const refused = assessment.status === "confirmed" && !canConfirm(assessment);
    return {
      event,
      clock,
      answers: assessment.answers ?? [],
      truth: {
        status: refused ? "unverified" : assessment.status,
        reason: refused ? "An agent confirmed this without observed evidence." : assessment.reason,
        since: at,
        by: assessment.origin,
        ...(assessment.scope && !refused ? { scope: assessment.scope } : {}),
      },
    };
  });
  for (const source of sources) {
    if (source.id === record.id) continue;
    for (const { relation, clock, at, event, answers } of source.relations) {
      const status = relationStatus[relation.type];
      if (relation.target !== record.id || !status) continue;
      judgments.push({
        event,
        clock,
        answers,
        // What was absorbed lives on in the other record, whatever becomes of the work itself.
        ...(relation.type === "absorbs" ? {} : { source: source.id }),
        truth: { status, reason: relation.note ?? (relation.type === "absorbs" ? `This is part of "${source.fields.title}" now.` : source.fields.title), since: at, by: source.fields.origin, source: source.id },
      });
    }
  }
  return judgments;
}

/** Whether a record no longer holds, so its judgments of others do not count. Nothing inside a circle is decided well enough for that. */
export function isVoid(truth: LedgerTruth | undefined): boolean {
  return (truth?.status === "reverted" || truth?.status === "invalidated") && truth.circular !== true;
}

function decide(record: FoldedRecord, judgments: readonly Judgment[], truths: ReadonlyMap<string, LedgerTruth>): LedgerTruth {
  const counted = judgments.filter(({ source }) => source === undefined || !isVoid(truths.get(source)));
  const answered = new Set(counted.flatMap((item) => item.answers));
  let latest: Judgment | undefined;
  for (const item of counted) {
    if (answered.has(item.event)) continue;
    if (!latest || item.clock > latest.clock || (item.clock === latest.clock && item.event > latest.event)) latest = item;
  }
  return latest?.truth ?? baseTruth(record);
}

/** Judgments of a record that a new one replaces, latest first. */
export async function currentJudgments(id: string, graph: TruthGraph): Promise<readonly string[]> {
  const record = await graph.record(id);
  if (!record) return [];
  const judgments = judgmentsOf(record, await graph.sources(id));
  const answered = new Set(judgments.flatMap((item) => item.answers));
  return [...new Set([...judgments].sort((left, right) => compareText(right.clock, left.clock)).map((item) => item.event))].filter((event) => !answered.has(event));
}

/** A person may confirm anything. An agent needs something a tool observed. */
export function canConfirm(assessment: Pick<LedgerAssessment, "origin" | "evidence">): boolean {
  if (assessment.origin.actor.kind === "human") return true;
  return (assessment.evidence ?? []).some((item) => item.outcome === "passed");
}

function baseTruth(record: FoldedRecord): LedgerTruth {
  const since = record.createdAt;
  const by = record.fields.origin;
  if (record.kind === "receipt") {
    const fields = record.fields as LedgerReceiptFields;
    if (fields.outcome === "completed" || fields.outcome === "landed") {
      const checks = observedOutcome(fields);
      if (checks === "failed") return { status: "unverified", reason: "Its latest recorded checks include a failure.", since, by };
      if (checks === "passed") return { status: "confirmed", reason: "Its checks were observed passing.", since, by };
    }
    return { status: "unverified", reason: "No passing check was observed for this work.", since, by };
  }
  if (by.actor.kind === "human") return { status: "confirmed", reason: "Written by a person.", since, by };
  const reason = by.actor.kind === "agent" ? "Written by an agent and not confirmed yet." : "Not confirmed yet.";
  return { status: "unverified", reason, since, by };
}

/** Whether a record can still guide new work. */
export function isInForce(status: LedgerTruthStatus): boolean {
  return status === "confirmed" || status === "unverified" || status === "partially-superseded" || status === "disputed";
}

const labelPrefix: Readonly<Record<LedgerRecordKind, string>> = { receipt: "R", knowledge: "K" };

/**
 * Two computers can both hand out one number while offline. The first claim
 * keeps it and later ones show a suffix, so a label never becomes ambiguous.
 */
export function recordLabel(record: FoldedRecord, holder: string | undefined): string {
  const suffix = record.id.slice(-4);
  const prefix = labelPrefix[record.kind];
  if (record.number === undefined) return `${prefix}-${suffix}`;
  return holder === record.id ? `${prefix}${record.number}` : `${prefix}${record.number}-${suffix}`;
}

export function toRecord(record: FoldedRecord, truth: LedgerTruth, label: string): LedgerRecord {
  return {
    id: record.id,
    kind: record.kind,
    label,
    ...(record.number === undefined ? {} : { number: record.number }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    clock: record.clock,
    revisions: record.revisions,
    heads: record.heads,
    conflicts: record.conflicts,
    truth,
    fields: record.fields,
  } as LedgerRecord;
}

export function recordIndexRow(record: LedgerRecord): LedgerIndexRow {
  const { fields } = record;
  const origin = fields.origin;
  const terms = new Set<string>([
    `kind:${record.kind}`,
    `status:${record.truth.status}`,
    ...(isInForce(record.truth.status) ? ["in-force"] : []),
    ...(record.conflicts.length > 0 ? ["conflict"] : []),
    ...(record.number === undefined ? ["unnumbered"] : []),
    `label:${record.label.toLowerCase()}`,
    ...(fields.areas ?? []).map((area) => `area:${area}`),
    ...(fields.symbols ?? []).map((symbol) => `symbol:${symbol}`),
    ...(fields.tags ?? []).map((tag) => `tag:${tag}`),
    ...(fields.files ?? []).flatMap((file) => (isCoveragePattern(file) ? [`pattern:${file}`] : pathTerms(file))),
    ...(fields.relations ?? []).flatMap((relation) => [
      `link:${relation.target}`,
      ...(relationStatus[relation.type] ? [`judges:${relation.target}`] : []),
    ]),
    ...originTerms(origin),
  ]);
  if (record.kind === "receipt") {
    const receipt = record.fields;
    terms.add(`outcome:${receipt.outcome}`);
    if (receipt.release) terms.add(`release:${receipt.release}`);
    for (const commit of receipt.commits ?? []) terms.add(`commit:${commit}`);
    if ((receipt.followUps ?? []).some((item) => !item.done)) terms.add("open-work");
    if ((receipt.failedApproaches ?? []).length > 0) terms.add("has-failed-approach");
  } else {
    terms.add(`type:${record.fields.type}`);
  }
  return {
    scope: "record",
    id: record.id,
    clock: record.clock,
    terms: [...terms],
    tokens: tokenize(recordText(record)),
    doc: JSON.stringify(record),
  };
}

/** Everything about a record worth searching, in reading order. */
export function recordText(record: LedgerRecord): string {
  const { fields } = record;
  const statements =
    record.kind === "receipt"
      ? [
          record.fields.request ?? "",
          ...[record.fields.summary, record.fields.why, record.fields.decisions, record.fields.invariants, record.fields.failedApproaches].flatMap(
            (items) => (items ?? []).map((item) => item.text),
          ),
          ...(record.fields.alternatives ?? []).flatMap((item) => [item.option, item.reason]),
          ...(record.fields.followUps ?? []).map((item) => item.text),
        ]
      : [
          ...record.fields.body.map((item) => item.text),
          ...(record.fields.alternatives ?? []).flatMap((item) => [item.option, item.reason]),
        ];
  return [
    record.label,
    fields.title,
    ...(fields.areas ?? []),
    ...(fields.tags ?? []),
    ...(fields.symbols ?? []),
    ...statements,
    ...(fields.files ?? []).slice(0, 200),
  ].join("\n");
}

/** `path:` for the file, and `dir:` for each directory above it. */
export function pathTerms(path: string): readonly string[] {
  const parts = path.split("/");
  const terms = [`path:${path}`];
  for (let index = 1; index < parts.length && index <= 12; index += 1) terms.push(`dir:${parts.slice(0, index).join("/")}`);
  return terms;
}

export function originTerms(origin: LedgerOrigin): readonly string[] {
  return [
    `actor:${origin.actor.kind}`,
    ...(origin.thread ? [`thread:${origin.thread}`] : []),
    ...(origin.session ? [`session:${origin.session}`] : []),
    ...(origin.run ? [`run:${origin.run}`] : []),
    ...(origin.computer ? [`computer:${origin.computer}`] : []),
    ...(origin.branch ? [`branch:${origin.branch}`] : []),
    ...(origin.worktree ? [`worktree:${origin.worktree}`] : []),
    ...(origin.actor.model ? [`model:${origin.actor.model}`] : []),
    ...(origin.repository ? [`repository:${origin.repository}`] : []),
  ];
}
