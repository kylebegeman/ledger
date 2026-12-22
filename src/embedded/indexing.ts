import { LedgerError } from "../machine.js";
import { coveragePatternMatches } from "../pathPatterns.js";
import { canonicalJson, compareEvents, compareText } from "./identity.js";
import {
  isRecordId,
  type LedgerErasure,
  type LedgerEvent,
  type LedgerRecordFields,
} from "./model.js";
import {
  foldRecord,
  isVoid,
  originTerms,
  pathTerms,
  recordIndexRow,
  recordLabel,
  resolveTruths,
  toRecord,
  truthRelations,
  type FoldedRecord,
  type LedgerRecord,
  type LedgerTruth,
  type TruthGraph,
} from "./project.js";
import { isExplanation } from "./receipt.js";
import { isUnderstood } from "./schema.js";
import {
  childName,
  eventParents,
  eventSubject,
  numberName,
  opaqueSubject,
  type LedgerIndexRow,
  type LedgerIndexScope,
  type LedgerStore,
} from "./store.js";
import { tokenize } from "./text.js";

/** Bump when index rows change shape. Stores with an older index rebuild it on open. */
export const projectionVersion = 1;

/** Finds that decide what a record is must see every match, or replicas could disagree. */
const everything = 1_000_000;

export interface IndexChange {
  readonly index: readonly LedgerIndexRow[];
  readonly unindex: readonly { readonly scope: LedgerIndexScope; readonly id: string }[];
}

interface ProjectionInput {
  readonly store: LedgerStore;
  /** Events about to be stored. */
  readonly added: readonly LedgerEvent[];
  /** Stored events about to be erased or dropped. */
  readonly removed: readonly LedgerEvent[];
}

/** Compute the index rows a batch changes, before it is stored. */
export async function projectBatch(input: ProjectionInput): Promise<IndexChange> {
  const { store, added, removed } = input;
  const index: LedgerIndexRow[] = [];
  const unindex: { scope: LedgerIndexScope; id: string }[] = [];
  const addedBySubject = groupBySubject(added);

  const gone = new Set(removed.map((event) => event.id));
  const eventsAbout = async (subject: string): Promise<readonly LedgerEvent[]> => {
    const stored = (await store.named(subject)).filter((event) => !gone.has(event.id));
    return [...stored, ...(addedBySubject.get(subject) ?? [])].sort(compareEvents);
  };

  const keys = new Set<string>();
  for (const event of [...removed, ...added]) {
    if (event.body.kind !== "activity") continue;
    const subject = eventSubject(event.body);
    if (subject && subject !== opaqueSubject) keys.add(subject);
  }
  for (const event of removed) if (event.body.kind === "activity") unindex.push({ scope: "activity", id: event.id });
  for (const event of added) {
    if (event.body.kind === "activity" && eventSubject(event.body) === "") index.push(activityIndexRow(event));
  }
  for (const key of keys) {
    const observations = await eventsAbout(key);
    const shown = shownObservation(observations);
    if (shown) index.push(activityIndexRow(shown, observations));
    unindex.push(...observations.filter((event) => event !== shown).map((event) => ({ scope: "activity" as const, id: event.id })));
  }

  const folded = new Map<string, FoldedRecord | undefined>();
  const fold = async (id: string): Promise<FoldedRecord | undefined> => {
    if (!folded.has(id)) {
      folded.set(id, foldRecord(id, await eventsAbout(id)));
      if (folded.size % 200 === 0) await yieldToHost();
    }
    return folded.get(id);
  };
  const changed = new Set<string>();
  for (const event of [...added, ...removed]) {
    const subject = eventSubject(event.body);
    if (isRecordId(subject)) changed.add(subject);
  }
  const pending = new Map<string, Set<string>>();
  for (const id of changed) {
    for (const { relation } of (await fold(id))?.relations ?? []) {
      if (!truthRelations.includes(relation.type)) continue;
      pending.set(relation.target, (pending.get(relation.target) ?? new Set()).add(id));
    }
  }
  const graph: TruthGraph = {
    record: fold,
    async sources(id) {
      const rows = await store.find({ scope: "record", all: [`judges:${id}`], limit: everything });
      const ids = new Set([...rows.map((row) => row.id), ...(pending.get(id) ?? [])]);
      const records = await Promise.all([...ids].sort().map(fold));
      return records.filter((record): record is FoldedRecord => record !== undefined);
    },
  };

  // Whoever claimed a number first has it, so a claim that comes or goes can rename one other record.
  const claims = new Map<string, readonly LedgerEvent[]>();
  const holders = new Map<string, string | undefined>();
  for (const event of [...added, ...removed]) {
    if (event.body.kind !== "number" || !isUnderstood(event.body)) continue;
    const name = numberName(event.body.record, event.body.number);
    claims.set(name, [...(claims.get(name) ?? []), event]);
  }
  const affected = new Set(changed);
  for (const [name, events] of claims) {
    const before = claimant(await store.named(name, 1));
    const stored = events.some((event) => gone.has(event.id)) ? await store.named(name) : await store.named(name, 1);
    const after = claimant([...stored.filter((event) => !gone.has(event.id)), ...events.filter((event) => !gone.has(event.id))]);
    holders.set(name, after);
    for (const id of [before, after]) if (id !== undefined && before !== after) affected.add(id);
  }
  const holderOf = async (id: string, number: number): Promise<string | undefined> => {
    const name = numberName(id, number);
    if (!holders.has(name)) holders.set(name, claimant(await store.named(name, 1)));
    return holders.get(name);
  };

  // A record's truth can depend on others, so a change spreads along relations for as long as it makes a difference.
  const truths = new Map<string, LedgerTruth>();
  const stored = new Map<string, LedgerRecord | undefined>();
  for (let next = [...affected]; next.length > 0; ) {
    await resolveTruths(next, graph, truths);
    const judged = new Set<string>();
    for (const id of next) {
      const before = await storedRecord(store, id);
      stored.set(id, before);
      const old = judgedTargets(before?.fields);
      const now = judgedTargets((await fold(id))?.fields);
      if (old.length + now.length === 0) continue;
      const truth = truths.get(id);
      const same =
        isVoid(before?.truth) === isVoid(truth) &&
        before?.truth.circular === truth?.circular &&
        (!changed.has(id) || judgmentText(foldRecord(id, await store.named(id))) === judgmentText(await fold(id)));
      if (!same) for (const target of [...old, ...now]) judged.add(target);
    }
    next = [...judged].filter((id) => !affected.has(id));
    for (const id of next) affected.add(id);
  }
  for (const id of affected) {
    const record = await fold(id);
    const truth = truths.get(id);
    if (!record || !truth) {
      if (stored.get(id)) unindex.push({ scope: "record", id });
      continue;
    }
    index.push(recordIndexRow(toRecord(record, truth, recordLabel(record, record.number === undefined ? undefined : await holderOf(id, record.number)))));
  }
  const kept = new Set(index.map((row) => `${row.scope}:${row.id}`));
  return { index, unindex: unindex.filter((row) => !kept.has(`${row.scope}:${row.id}`)) };
}

function judgedTargets(fields: LedgerRecordFields | undefined): readonly string[] {
  return (fields?.relations ?? []).filter((relation) => truthRelations.includes(relation.type)).map((relation) => relation.target);
}

/** Everything a record contributes to the truth of others, apart from whether it holds itself. */
function judgmentText(record: FoldedRecord | undefined): string {
  if (!record) return "";
  const relations = record.relations.filter(({ relation }) => truthRelations.includes(relation.type));
  return canonicalJson([relations, record.fields.title, record.fields.origin]);
}

/** Several computers can observe one fact, such as a commit. What a tool saw comes before what someone said, then the earliest. */
function shownObservation(events: readonly LedgerEvent[]): LedgerEvent | undefined {
  const observed = events.filter((event) => event.body.kind === "activity" && event.body.activity.basis === "observed");
  return (observed.length > 0 ? observed : events).reduce<LedgerEvent | undefined>((first, event) => (first && compareEvents(first, event) <= 0 ? first : event), undefined);
}

/** The record that claimed a number first. */
function claimant(claims: readonly LedgerEvent[]): string | undefined {
  const [first] = [...claims].sort(compareEvents);
  return first?.body.kind === "number" ? first.body.record : undefined;
}

export interface FullIndex {
  readonly index: readonly LedgerIndexRow[];
  /** Events this version reads differently from the one that stored them. */
  readonly relabel: readonly LedgerEvent[];
}

/**
 * Compute the whole index from stored events, reading each event as this
 * version understands it. Nothing is stored here: the caller replaces the old
 * index in one commit, so readers never see a partial one.
 */
export async function projectAll(store: LedgerStore): Promise<FullIndex> {
  const records = new Map<string, LedgerEvent[]>();
  const keyed = new Map<string, LedgerEvent[]>();
  const claims = new Map<string, LedgerEvent>();
  const index: LedgerIndexRow[] = [];
  const relabel: LedgerEvent[] = [];
  const unread = new Set((await store.named(opaqueSubject)).map((event) => event.id));
  await eachEvent(store, async (events) => {
    for (const event of events) {
      const { body } = event;
      const subject = eventSubject(body);
      if ((subject === opaqueSubject) !== unread.has(event.id)) relabel.push(event);
      if (subject === opaqueSubject) continue;
      if (body.kind === "activity") {
        if (subject) push(keyed, subject, event);
        else index.push(activityIndexRow(event));
        continue;
      }
      if (isRecordId(subject)) push(records, subject, event);
      if (body.kind !== "number") continue;
      const name = numberName(body.record, body.number);
      const first = claims.get(name);
      if (!first || compareEvents(event, first) < 0) claims.set(name, event);
    }
  });
  for (const observations of keyed.values()) index.push(activityIndexRow(shownObservation(observations) as LedgerEvent, observations));

  const folded = new Map<string, FoldedRecord>();
  const sources = new Map<string, FoldedRecord[]>();
  for (const [position, [id, events]] of [...records].sort(([left], [right]) => compareText(left, right)).entries()) {
    if (position % 200 === 199) await yieldToHost();
    const record = foldRecord(id, events);
    if (!record) continue;
    folded.set(id, record);
    for (const target of new Set(record.relations.map(({ relation }) => relation.target))) push(sources, target, record);
  }
  const truths = await resolveTruths(folded.keys(), {
    record: async (id) => folded.get(id),
    sources: async (id) => sources.get(id) ?? [],
  });
  for (const [position, record] of [...folded.values()].entries()) {
    if (position % 200 === 199) await yieldToHost();
    const claim = record.number === undefined ? undefined : claims.get(numberName(record.id, record.number));
    index.push(recordIndexRow(toRecord(record, truths.get(record.id) as LedgerTruth, recordLabel(record, claim && claimant([claim])))));
  }
  return { index, relabel };
}

/** Visit every stored event, in the order they arrived. */
export async function eachEvent(
  store: LedgerStore,
  visit: (events: readonly LedgerEvent[]) => Promise<void>,
  pageSize = 500,
): Promise<void> {
  for (let after = 0; ; ) {
    const entries = await store.entries(after, pageSize);
    const last = entries.at(-1);
    if (!last) return;
    await visit(entries.flatMap(({ event }) => event ?? []));
    after = last.position;
    if (entries.length === pageSize) await yieldToHost();
  }
}

/**
 * Let the host's other work run. SQLite answers at once, so a long job would
 * otherwise hold a server's event loop until it finished.
 */
export function yieldToHost(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function storedRecord(store: LedgerStore, id: string): Promise<LedgerRecord | undefined> {
  const document = await store.document(id);
  return document === undefined ? undefined : (JSON.parse(document) as LedgerRecord);
}

/** Index an event, so it is found by the conversations of everyone who observed the same thing. */
export function activityIndexRow(event: LedgerEvent, observations: readonly LedgerEvent[] = [event]): LedgerIndexRow {
  if (event.body.kind !== "activity") throw new LedgerError("invalid-argument", "Only activity has an activity index row");
  const { activity } = event.body;
  const paths = (activity.files ?? []).flatMap((file) => [file.path, ...(file.previousPath ? [file.previousPath] : [])]);
  return {
    scope: "activity",
    id: event.id,
    clock: event.clock,
    terms: [
      ...new Set([
        `type:${activity.type}`,
        ...(activity.command ? [`outcome:${activity.command.outcome}`] : []),
        ...(activity.commit ? [`commit:${activity.commit.sha}`] : []),
        ...(activity.release ? [`release:${activity.release.version}`] : []),
        ...(activity.pullRequest ? [`pull-request:${activity.pullRequest.url}`] : []),
        ...paths.flatMap(pathTerms),
        ...observations.flatMap(({ body }) => (body.kind === "activity" ? originTerms(body.activity.origin) : [])),
      ]),
    ],
    tokens: tokenize(
      [
        activity.summary,
        activity.command?.text ?? "",
        activity.pullRequest?.title ?? "",
        activity.release?.version ?? "",
        ...paths.slice(0, 500),
        ...(activity.files ?? []).flatMap((file) => file.symbols ?? []),
      ].join("\n"),
    ),
  };
}

/** What has been erased, so events that arrive later are erased too. */
export class ErasureFilter {
  private readonly threads = new Set<string>();
  private readonly sessions = new Set<string>();
  private readonly paths = new Set<string>();
  private readonly events = new Set<string>();
  readonly records = new Set<string>();

  add(erasure: LedgerErasure): void {
    for (const id of erasure.records ?? []) this.records.add(id);
    for (const id of erasure.threads ?? []) this.threads.add(id);
    for (const id of erasure.sessions ?? []) this.sessions.add(id);
    for (const pattern of erasure.activityPaths ?? []) this.paths.add(pattern);
    for (const id of erasure.events ?? []) this.events.add(id);
  }

  get empty(): boolean {
    return this.records.size + this.threads.size + this.sessions.size + this.paths.size + this.events.size === 0;
  }

  /** Whether a path is one whose recorded edits were erased. */
  private erasedPath(path: unknown): boolean {
    return typeof path === "string" && [...this.paths].some((pattern) => coveragePatternMatches(path, pattern));
  }

  /** Whether an event's own content must go. `erasedDescendants` finds what was built on it. */
  matches({ id, body }: Pick<LedgerEvent, "body"> & { readonly id?: string }): boolean {
    if (this.empty || body.kind === "erasure") return false;
    if (id !== undefined && this.events.has(id)) return true;
    // A setting says nothing about the conversation it was made in, and losing one could start
    // recording something that was excluded.
    if (body.kind === "setting" && isUnderstood(body)) return false;
    // A body this version cannot read may still say which conversation it came from.
    if (!isUnderstood(body)) return this.mentions(body);
    if (body.kind === "activity") {
      if (this.erasedOrigin(body.activity.origin)) return true;
      if (this.paths.size === 0) return false;
      return (body.activity.files ?? []).some((file) => this.erasedPath(file.path) || this.erasedPath(file.previousPath));
    }
    if (this.records.has(eventSubject(body))) return true;
    if (body.kind === "receipt" || body.kind === "knowledge") {
      // What was taken over from an erased receipt or explanation is in here word for word.
      if (body.fields.evidence?.some(({ kind, ref, note }) => (kind === "record" && this.records.has(ref)) || (kind === "activity" && isExplanation(note) && this.events.has(ref)))) return true;
      return this.erasedOrigin(body.fields.origin) || (body.by !== undefined && this.erasedOrigin(body.by));
    }
    return body.kind === "assessment" && this.erasedOrigin(body.assessment.origin);
  }

  private erasedOrigin(origin: LedgerRecordFields["origin"]): boolean {
    return (
      (origin.thread !== undefined && this.threads.has(origin.thread)) ||
      (origin.session !== undefined && this.sessions.has(origin.session))
    );
  }

  /** Look for anything erased by the names every version uses, since a newer one's bodies cannot be read here. */
  private mentions(value: unknown, depth = 0): boolean {
    if (value === null || typeof value !== "object" || depth > 8) return false;
    return Object.entries(value).some(
      ([key, item]) =>
        (key === "thread" && this.threads.has(String(item))) ||
        (key === "session" && this.sessions.has(String(item))) ||
        ((key === "record" || key === "target") && this.records.has(String(item))) ||
        ((key === "path" || key === "previousPath") && this.erasedPath(item)) ||
        this.mentions(item, depth + 1),
    );
  }
}

/**
 * Revisions written from erased ones. Each revision holds the whole record, so
 * whatever an erased revision said can live on in the ones that followed it.
 * Revisions it was written from do not contain it, and they stay.
 */
export async function erasedDescendants(
  store: LedgerStore,
  erased: Iterable<string>,
  arriving: readonly LedgerEvent[] = [],
): Promise<ReadonlyMap<string, LedgerEvent>> {
  const waiting = new Map<string, LedgerEvent[]>();
  for (const event of arriving) for (const parent of eventParents(event.body)) push(waiting, parent, event);
  const found = new Map<string, LedgerEvent>();
  const seen = new Set(erased);
  for (const queue = [...seen]; queue.length > 0; ) {
    const id = queue.pop() as string;
    for (const child of [...(await store.named(childName(id))), ...(waiting.get(id) ?? [])]) {
      const childId = child.id;
      if (seen.has(childId)) continue;
      seen.add(childId);
      found.set(childId, child);
      queue.push(childId);
    }
  }
  return found;
}

function groupBySubject(events: readonly LedgerEvent[]): ReadonlyMap<string, readonly LedgerEvent[]> {
  const groups = new Map<string, LedgerEvent[]>();
  for (const event of events) {
    const subject = eventSubject(event.body);
    if (subject) push(groups, subject, event);
  }
  return groups;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}
