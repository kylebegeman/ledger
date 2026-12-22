import { LedgerError } from "../machine.js";
import { coveragePatternMatches } from "../pathPatterns.js";
import { compareText } from "./identity.js";
import {
  isRecordId,
  type LedgerErasure,
  type LedgerEvent,
  type LedgerRecordFields,
} from "./model.js";
import {
  foldRecord,
  numberTerm,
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
import { isUnderstood } from "./schema.js";
import { eventParents, eventSubject, opaqueSubject, type LedgerIndexRow, type LedgerIndexScope, type LedgerStore } from "./store.js";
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
  /** Stored events about to be withheld. */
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
    const stored = (await store.about(subject)).filter((event) => !gone.has(event.id));
    return [...stored, ...(addedBySubject.get(subject) ?? [])];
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
  // Several computers can observe one fact, such as a commit. The earliest is shown.
  for (const key of keys) {
    const [shown, ...rest] = [...(await eventsAbout(key))].sort((left, right) => compareText(left.clock, right.clock));
    if (shown) index.push(activityIndexRow(shown));
    unindex.push(...rest.map((event) => ({ scope: "activity" as const, id: event.id })));
  }

  const folded = new Map<string, FoldedRecord | undefined>();
  const fold = async (id: string): Promise<FoldedRecord | undefined> => {
    if (!folded.has(id)) folded.set(id, foldRecord(id, await eventsAbout(id)));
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

  // A record's truth and label can depend on other records, so changes spread along both.
  const before = new Map<string, LedgerRecord | undefined>();
  const claimed = new Map<string, string[]>();
  for (const id of changed) {
    const record = await fold(id);
    if (record?.number) push(claimed, numberTerm(record.kind, record.number.value), id);
  }
  const claimsOf = async (kind: FoldedRecord["kind"], number: number): Promise<readonly FoldedRecord[]> => {
    const term = numberTerm(kind, number);
    const holders = await store.find({ scope: "record", all: [term], limit: everything });
    const records = await Promise.all([...new Set([...holders.map((row) => row.id), ...(claimed.get(term) ?? [])])].map(fold));
    return records.filter((record): record is FoldedRecord => record?.kind === kind && record.number?.value === number);
  };
  const affected = new Set(changed);
  for (const queue = [...changed]; queue.length > 0; ) {
    const id = queue.pop() as string;
    const record = await fold(id);
    const stored = await storedRecord(store, id);
    before.set(id, stored);
    const related = [...(stored?.fields.relations ?? []), ...(record?.fields.relations ?? [])]
      .filter((relation) => truthRelations.includes(relation.type))
      .map((relation) => relation.target);
    // Taking a number, or giving one up, can change what another record is called.
    if (changed.has(id)) {
      const kind = record?.kind ?? stored?.kind;
      for (const number of new Set([stored?.number, record?.number?.value])) {
        if (kind && number !== undefined) related.push(...(await claimsOf(kind, number)).map((other) => other.id));
      }
    }
    for (const other of related) {
      if (affected.has(other)) continue;
      affected.add(other);
      queue.push(other);
    }
  }
  const truths = await resolveTruths(affected, graph);
  for (const id of affected) {
    const record = await fold(id);
    const truth = truths.get(id);
    if (!record || !truth) {
      if (before.get(id)) unindex.push({ scope: "record", id });
      continue;
    }
    const claims = record.number ? await claimsOf(record.kind, record.number.value) : [];
    index.push(recordIndexRow(toRecord(record, truth, recordLabel(record, claims))));
  }
  const kept = new Set(index.map((row) => `${row.scope}:${row.id}`));
  return { index, unindex: unindex.filter((row) => !kept.has(`${row.scope}:${row.id}`)) };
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
  const keyed = new Map<string, LedgerEvent>();
  const index: LedgerIndexRow[] = [];
  const relabel: LedgerEvent[] = [];
  const unread = new Set((await store.about(opaqueSubject)).map((event) => event.id));
  await eachEvent(store, async (events) => {
    for (const event of events) {
      const subject = eventSubject(event.body);
      if ((subject === opaqueSubject) !== unread.has(event.id)) relabel.push(event);
      if (subject === opaqueSubject) continue;
      if (event.body.kind !== "activity") {
        if (isRecordId(subject)) push(records, subject, event);
      } else if (!subject) {
        index.push(activityIndexRow(event));
      } else {
        const shown = keyed.get(subject);
        if (!shown || event.clock < shown.clock) keyed.set(subject, event);
      }
    }
  });
  for (const event of keyed.values()) index.push(activityIndexRow(event));

  const folded = new Map<string, FoldedRecord>();
  const sources = new Map<string, FoldedRecord[]>();
  const numbers = new Map<string, FoldedRecord[]>();
  for (const [position, [id, events]] of [...records].sort(([left], [right]) => compareText(left, right)).entries()) {
    if (position % 200 === 199) await yieldToHost();
    const record = foldRecord(id, events);
    if (!record) continue;
    folded.set(id, record);
    for (const target of new Set(record.relations.map(({ relation }) => relation.target))) push(sources, target, record);
    if (record.number) push(numbers, `${record.kind}:${record.number.value}`, record);
  }
  const truths = await resolveTruths(folded.keys(), {
    record: async (id) => folded.get(id),
    sources: async (id) => sources.get(id) ?? [],
  });
  for (const [position, record] of [...folded.values()].entries()) {
    if (position % 200 === 199) await yieldToHost();
    const claims = record.number ? (numbers.get(`${record.kind}:${record.number.value}`) ?? []) : [];
    index.push(recordIndexRow(toRecord(record, truths.get(record.id) as LedgerTruth, recordLabel(record, claims))));
  }
  return { index, relabel };
}

export async function eachEvent(
  store: LedgerStore,
  visit: (events: readonly LedgerEvent[]) => Promise<void>,
  pageSize = 500,
): Promise<void> {
  for (const replica of Object.keys(await store.heads())) await eachEventOf(store, replica, 0, visit, pageSize);
}

/**
 * Let the host's other work run. SQLite answers at once, so a long job would
 * otherwise hold a server's event loop until it finished.
 */
export function yieldToHost(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Visit one replica's stored events after a sequence number, in order. */
export async function eachEventOf(
  store: LedgerStore,
  replica: string,
  after: number,
  visit: (events: readonly LedgerEvent[]) => Promise<void>,
  pageSize = 500,
): Promise<void> {
  for (let position = after; ; ) {
    const events = await store.events(replica, position, pageSize);
    const last = events.at(-1);
    if (!last) return;
    await visit(events);
    position = last.seq;
    if (events.length === pageSize) await yieldToHost();
  }
}

export async function storedRecord(store: LedgerStore, id: string): Promise<LedgerRecord | undefined> {
  const rows = await store.find({ scope: "record", all: [`id:${id}`], limit: 1 });
  return rows[0]?.doc ? (JSON.parse(rows[0].doc) as LedgerRecord) : undefined;
}

export function activityIndexRow(event: LedgerEvent): LedgerIndexRow {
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
        ...paths.flatMap(pathTerms),
        ...originTerms(activity.origin),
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

/** What has been erased, so events that arrive later are withheld too. */
export class ErasureFilter {
  private readonly threads = new Set<string>();
  private readonly sessions = new Set<string>();
  private readonly paths = new Set<string>();
  readonly records = new Set<string>();

  add(erasure: LedgerErasure): void {
    for (const id of erasure.records ?? []) this.records.add(id);
    for (const id of erasure.threads ?? []) this.threads.add(id);
    for (const id of erasure.sessions ?? []) this.sessions.add(id);
    for (const pattern of erasure.activityPaths ?? []) this.paths.add(pattern);
  }

  get empty(): boolean {
    return this.records.size + this.threads.size + this.sessions.size + this.paths.size === 0;
  }

  /** Whether a path is one whose recorded edits were erased. */
  private erasedPath(path: unknown): boolean {
    return typeof path === "string" && [...this.paths].some((pattern) => coveragePatternMatches(path, pattern));
  }

  /** Whether an event's own content must go. `erasedDescendants` finds what was built on it. */
  matches({ body }: Pick<LedgerEvent, "body">): boolean {
    // A setting says nothing about the conversation it was made in, and losing one could start
    // recording something that was excluded.
    if (this.empty || body.kind === "erasure" || (body.kind === "setting" && isUnderstood(body))) return false;
    // A body this version cannot read may still say which conversation it came from.
    if (!isUnderstood(body)) return this.mentions(body);
    if (body.kind === "activity") {
      if (this.erasedOrigin(body.activity.origin)) return true;
      if (this.paths.size === 0) return false;
      return (body.activity.files ?? []).some((file) => this.erasedPath(file.path) || this.erasedPath(file.previousPath));
    }
    if (this.records.has(eventSubject(body))) return true;
    if (body.kind === "receipt" || body.kind === "knowledge") {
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
    for (const child of [...(await store.children(id)), ...(waiting.get(id) ?? [])]) {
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
