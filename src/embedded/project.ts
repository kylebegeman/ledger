import { isCoveragePattern } from "../pathPatterns.js";
import { canonicalJson, compareText } from "./identity.js";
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
  readonly number?: { readonly value: number; readonly clock: string };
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
  const ordered = [...events].sort((left, right) => compareText(left.clock, right.clock));
  const first = ordered.find(isRevision);
  if (!first) return undefined;
  const kind = first.body.kind;
  const revisions = ordered.filter((event): event is RevisionEvent => isRevision(event) && event.body.kind === kind);
  const replaced = new Set(revisions.flatMap((event) => event.body.parents));
  const heads = revisions.filter((event) => !replaced.has(event.id));
  const merged = mergeHeads(revisions, heads);
  const latest = revisions.at(-1) as RevisionEvent;
  const numbers = ordered.flatMap((event) =>
    event.body.kind === "number" ? [{ value: event.body.number, clock: event.clock }] : [],
  );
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
    ...(numbers[0] ? { number: numbers[0] } : {}),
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
};

interface Side {
  readonly fields: LedgerRecordFields;
  readonly event: RevisionEvent;
}

function mergeHeads(
  revisions: readonly RevisionEvent[],
  heads: readonly RevisionEvent[],
): { readonly fields: LedgerRecordFields; readonly conflicts: readonly LedgerFieldConflict[] } {
  const [firstHead, ...others] = heads;
  if (!firstHead) return { fields: (revisions.at(-1) as RevisionEvent).body.fields, conflicts: [] };
  if (others.length === 0) return { fields: firstHead.body.fields, conflicts: [] };
  const base = (commonAncestor(revisions, heads)?.body.fields ?? {}) as Record<string, unknown>;
  const sides: readonly Side[] = heads.map((event) => ({ fields: event.body.fields, event }));
  const names = new Set(sides.flatMap((side) => Object.keys(side.fields)).concat(Object.keys(base)));
  const fields: Record<string, unknown> = {};
  const conflicts: LedgerFieldConflict[] = [];
  for (const name of [...names].sort()) {
    const settle = settledFields[name];
    if (settle) {
      const present = [base[name], ...sides.map((side) => (side.fields as unknown as Record<string, unknown>)[name])].filter((value) => value !== undefined);
      if (present.length > 0) fields[name] = settle(present, revisions);
      continue;
    }
    const values = sides.map((side) => ({ value: (side.fields as unknown as Record<string, unknown>)[name], event: side.event }));
    const changed = values.filter((item) => !same(item.value, base[name]));
    const distinct = changed.filter((item, index) => changed.findIndex((other) => same(other.value, item.value)) === index);
    if (distinct.length === 0) {
      fields[name] = base[name];
    } else if (distinct.length === 1) {
      fields[name] = distinct[0]?.value;
    } else if (distinct.every((item) => item.value === undefined || Array.isArray(item.value))) {
      fields[name] = mergeLists(base[name] as readonly unknown[] | undefined, distinct.map((item) => item.value as readonly unknown[] | undefined));
    } else {
      // Counts and the draft marker follow the observed work and are not a disagreement.
      const latestFirst = [...changed].sort((left, right) => compareText(right.event.clock, left.event.clock));
      fields[name] = latestFirst[0]?.value;
      if (name === "activity" || name === "draftTitle") continue;
      conflicts.push({
        field: name,
        values: latestFirst
          .filter((item, index) => latestFirst.findIndex((other) => same(other.value, item.value)) === index)
          .map((item) => ({
            value: item.value ?? null,
            event: item.event.id,
            at: item.event.at,
            origin: item.event.body.by ?? item.event.body.fields.origin,
          })),
      });
    }
  }
  return {
    fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as unknown as LedgerRecordFields,
    conflicts,
  };
}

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

/** Statements and follow-ups are the same item when their text matches, whatever else changed. */
function listKey(item: unknown): string {
  if (item !== null && typeof item === "object" && "text" in item) {
    return `text:${String((item as { readonly text: unknown }).text)}`;
  }
  return canonicalJson(item);
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return canonicalJson(left) === canonicalJson(right);
}

/** The latest revision that every head descends from. */
function commonAncestor(revisions: readonly RevisionEvent[], heads: readonly RevisionEvent[]): RevisionEvent | undefined {
  const byId = new Map(revisions.map((event) => [event.id, event]));
  const ancestors = heads.map((head) => {
    const seen = new Set<string>();
    const queue = [...head.body.parents];
    while (queue.length > 0) {
      const id = queue.pop() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(...(byId.get(id)?.body.parents ?? []));
    }
    return seen;
  });
  return [...revisions].reverse().find((event) => ancestors.every((seen) => seen.has(event.id)));
}

const relationStatus: Partial<Record<LedgerRelation["type"], LedgerTruthStatus>> = {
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
  /** The record whose relation makes the judgment. An assessment stands on its own. */
  readonly source?: string;
  readonly truth: LedgerTruth;
}

/**
 * Whether records still hold.
 *
 * A judgment is an assessment, or another record's relation. A relation counts
 * only while the record that declares it holds itself, so reverting a
 * replacement brings back what it replaced. Of the judgments that count, one
 * that another names in `answers` is out, and the latest of the rest decides.
 * Answers matter because clocks can be wrong: without them, a judgment dated in
 * 2099 could never be overruled.
 *
 * Records can judge each other in a circle. There is no first one to decide
 * then, so every judgment made from inside a circle counts. That rule, like the
 * rest, depends only on the events and not on where the calculation starts, and
 * the work grows with the number of judgments.
 */
export async function resolveTruths(ids: Iterable<string>, graph: TruthGraph): Promise<ReadonlyMap<string, LedgerTruth>> {
  const wanted = [...new Set(ids)];
  const judgments = new Map<string, readonly Judgment[]>();
  const records = new Map<string, FoldedRecord>();
  const judged = new Map<string, string[]>();
  for (const queue = [...wanted]; queue.length > 0; ) {
    const id = queue.pop() as string;
    if (judgments.has(id)) continue;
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
  const truths = new Map<string, LedgerTruth>();
  const waiting = new Map<string, number>();
  const ready: string[] = [];
  for (const id of records.keys()) {
    const sources = new Set((judgments.get(id) ?? []).flatMap((item) => (item.source ? [item.source] : [])));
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
  // What is left is in a circle, or judged from one. Decide each against the settled truths alone.
  const settled = new Map(truths);
  for (const [id, record] of records) if (!settled.has(id)) truths.set(id, decide(record, judgments.get(id) ?? [], settled));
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
        source: source.id,
        truth: { status, reason: relation.note ?? source.fields.title, since: at, by: source.fields.origin, source: source.id },
      });
    }
  }
  return judgments;
}

function decide(record: FoldedRecord, judgments: readonly Judgment[], truths: ReadonlyMap<string, LedgerTruth>): LedgerTruth {
  const counted = judgments.filter(({ source }) => {
    const status = source ? truths.get(source)?.status : undefined;
    return status !== "reverted" && status !== "invalidated";
  });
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
    const observed = (fields.verification ?? []).filter((item) => item.activity !== undefined);
    if (fields.outcome === "completed" || fields.outcome === "landed") {
      if (observed.some((item) => item.outcome === "failed")) {
        return { status: "unverified", reason: "Its latest recorded checks include a failure.", since, by };
      }
      if (observed.some((item) => item.outcome === "passed")) {
        return { status: "confirmed", reason: "Its checks were observed passing.", since, by };
      }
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

export function numberTerm(kind: LedgerRecordKind, number: number): string {
  return `number:${labelPrefix[kind]}${number}`;
}

/**
 * Two computers can both hand out one number while offline. The earliest claim
 * keeps it and later ones show a suffix, so a label never becomes ambiguous.
 */
export function recordLabel(record: FoldedRecord, claims: readonly FoldedRecord[]): string {
  const suffix = record.id.slice(-4);
  if (!record.number) return `${labelPrefix[record.kind]}-${suffix}`;
  const { value, clock } = record.number;
  const label = `${labelPrefix[record.kind]}${value}`;
  const earlier = claims.some(
    (other) => other.id !== record.id && other.kind === record.kind && other.number?.value === value && other.number.clock < clock,
  );
  return earlier ? `${label}-${suffix}` : label;
}

export function toRecord(record: FoldedRecord, truth: LedgerTruth, label: string): LedgerRecord {
  return {
    id: record.id,
    kind: record.kind,
    label,
    ...(record.number ? { number: record.number.value } : {}),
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
    `id:${record.id}`,
    `kind:${record.kind}`,
    `status:${record.truth.status}`,
    ...(isInForce(record.truth.status) ? ["in-force"] : []),
    ...(record.conflicts.length > 0 ? ["conflict"] : []),
    record.number === undefined ? "unnumbered" : numberTerm(record.kind, record.number),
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
    if (receipt.draftTitle) terms.add("draft");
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
