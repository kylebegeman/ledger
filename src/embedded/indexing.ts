import { LedgerError } from "../machine.js";
import { coveragePatternMatches } from "../pathPatterns.js";
import { compareText } from "./identity.js";
import {
  eventId,
  type LedgerErasure,
  type LedgerEvent,
  type LedgerRecordFields,
  type LedgerWithheldRange,
} from "./model.js";
import {
  foldRecord,
  originTerms,
  pathTerms,
  recordIndexRow,
  recordLabel,
  resolveTruth,
  toRecord,
  truthRelations,
  type FoldedRecord,
  type LedgerRecord,
  type TruthGraph,
} from "./project.js";
import { eventSubject, withheldAt, type LedgerIndexRow, type LedgerIndexScope, type LedgerStore } from "./store.js";
import { tokenize } from "./text.js";

/** Bump when index rows change shape. Stores with an older index rebuild it on open. */
export const projectionVersion = 1;

export interface IndexChange {
  readonly index: readonly LedgerIndexRow[];
  readonly unindex: readonly { readonly scope: LedgerIndexScope; readonly id: string }[];
}

interface ProjectionInput {
  readonly store: LedgerStore;
  /** Events about to be stored. */
  readonly added: readonly LedgerEvent[];
  /** Ranges about to be withheld. */
  readonly withheld: readonly LedgerWithheldRange[];
  /** Stored events those ranges remove. */
  readonly removed: readonly LedgerEvent[];
}

/** Compute the index rows a batch changes, before it is stored. */
export async function projectBatch(input: ProjectionInput): Promise<IndexChange> {
  const { store, added, withheld, removed } = input;
  const index: LedgerIndexRow[] = [];
  const unindex: { scope: LedgerIndexScope; id: string }[] = [];
  const addedBySubject = groupBySubject(added);

  const eventsAbout = async (subject: string): Promise<readonly LedgerEvent[]> => {
    const stored = (await store.about(subject)).filter((event) => !withheldAt(withheld, event.replica, event.seq));
    return [...stored, ...(addedBySubject.get(subject) ?? [])];
  };

  const keys = new Set<string>();
  for (const event of [...removed, ...added]) {
    if (event.body.kind !== "activity") continue;
    const subject = eventSubject(event.body);
    if (subject) keys.add(subject);
  }
  for (const event of removed) if (event.body.kind === "activity") unindex.push({ scope: "activity", id: eventId(event) });
  for (const event of added) {
    if (event.body.kind === "activity" && !eventSubject(event.body)) index.push(activityIndexRow(event));
  }
  // Several computers can observe one fact, such as a commit. The earliest is shown.
  for (const key of keys) {
    const [shown, ...rest] = [...(await eventsAbout(key))].sort((left, right) => compareText(left.clock, right.clock));
    if (shown) index.push(activityIndexRow(shown));
    unindex.push(...rest.map((event) => ({ scope: "activity" as const, id: eventId(event) })));
  }

  const folded = new Map<string, FoldedRecord | undefined>();
  const fold = async (id: string): Promise<FoldedRecord | undefined> => {
    if (!folded.has(id)) folded.set(id, foldRecord(id, await eventsAbout(id)));
    return folded.get(id);
  };
  const changed = new Set<string>();
  for (const event of [...added, ...removed]) {
    const subject = eventSubject(event.body);
    if (event.body.kind !== "activity" && event.body.kind !== "erasure") changed.add(subject);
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
      const rows = await store.find({ scope: "record", all: [`judges:${id}`], limit: 1_000 });
      const ids = new Set([...rows.map((row) => row.id), ...(pending.get(id) ?? [])]);
      const records = await Promise.all([...ids].sort().map(fold));
      return records.filter((record): record is FoldedRecord => record !== undefined);
    },
  };

  // A record's truth and label can depend on other records, so changes spread along both.
  const queue = [...changed].sort();
  const seen = new Set(queue);
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    queue.push(id);
  };
  for (let position = 0; position < queue.length; position += 1) {
    const id = queue[position] as string;
    const record = await fold(id);
    const before = await storedRecord(store, id);
    for (const relation of [...(before?.fields.relations ?? []), ...(record?.fields.relations ?? [])]) {
      if (truthRelations.includes(relation.type)) visit(relation.target);
    }
    if (!record) {
      if (before) unindex.push({ scope: "record", id });
      continue;
    }
    const claims: FoldedRecord[] = [];
    if (record.number) {
      const prefix = record.kind === "receipt" ? "R" : "K";
      const holders = await store.find({ scope: "record", all: [`number:${prefix}${record.number.value}`], limit: 50 });
      for (const holder of new Set([...holders.map((row) => row.id), ...changed])) {
        const other = await fold(holder);
        if (!other || other.id === id || other.kind !== record.kind || other.number?.value !== record.number.value) continue;
        claims.push(other);
        visit(other.id);
      }
    }
    index.push(recordIndexRow(toRecord(record, await resolveTruth(record, graph), recordLabel(record, claims))));
  }
  const kept = new Set(index.map((row) => `${row.scope}:${row.id}`));
  return { index, unindex: unindex.filter((row) => !kept.has(`${row.scope}:${row.id}`)) };
}

/** Compute the whole index from stored events. */
export async function projectAll(store: LedgerStore, commit: (rows: readonly LedgerIndexRow[]) => Promise<void>): Promise<void> {
  const records = new Set<string>();
  const keyed = new Map<string, LedgerEvent>();
  await eachEvent(store, async (events) => {
    const rows: LedgerIndexRow[] = [];
    for (const event of events) {
      const subject = eventSubject(event.body);
      if (event.body.kind !== "activity") {
        if (event.body.kind !== "erasure") records.add(subject);
      } else if (!subject) {
        rows.push(activityIndexRow(event));
      } else {
        const shown = keyed.get(subject);
        if (!shown || event.clock < shown.clock) keyed.set(subject, event);
      }
    }
    await commit(rows);
  });
  await commit([...keyed.values()].map(activityIndexRow));

  const folded = new Map<string, FoldedRecord>();
  const sources = new Map<string, FoldedRecord[]>();
  const numbers = new Map<string, FoldedRecord[]>();
  for (const id of [...records].sort()) {
    const record = foldRecord(id, await store.about(id));
    if (!record) continue;
    folded.set(id, record);
    for (const target of new Set(record.relations.map(({ relation }) => relation.target))) push(sources, target, record);
    if (record.number) push(numbers, `${record.kind}:${record.number.value}`, record);
  }
  const graph: TruthGraph = {
    record: async (id) => folded.get(id),
    sources: async (id) => sources.get(id) ?? [],
  };
  let rows: LedgerIndexRow[] = [];
  for (const record of folded.values()) {
    const claims = record.number ? (numbers.get(`${record.kind}:${record.number.value}`) ?? []) : [];
    rows.push(recordIndexRow(toRecord(record, await resolveTruth(record, graph), recordLabel(record, claims))));
    if (rows.length >= 200) {
      await commit(rows);
      rows = [];
    }
  }
  await commit(rows);
}

export async function eachEvent(
  store: LedgerStore,
  visit: (events: readonly LedgerEvent[]) => Promise<void>,
  pageSize = 500,
): Promise<void> {
  for (const replica of Object.keys(await store.vector())) {
    for (let after = 0; ; ) {
      const events = await store.events(replica, after, pageSize);
      const last = events.at(-1);
      if (!last) break;
      await visit(events);
      after = last.seq;
    }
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
    id: eventId(event),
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
    for (const pattern of erasure.paths ?? []) this.paths.add(pattern);
  }

  get empty(): boolean {
    return this.records.size + this.threads.size + this.sessions.size + this.paths.size === 0;
  }

  /**
   * Whether an event must go. Every revision holds the whole record, so once
   * one revision came from an erased conversation the entire record is erased.
   */
  matches({ body }: Pick<LedgerEvent, "body">): boolean {
    if (this.empty || body.kind === "erasure") return false;
    if (body.kind === "activity") {
      if (this.erasedOrigin(body.activity.origin)) return true;
      if (this.paths.size === 0) return false;
      return (body.activity.files ?? []).some((file) =>
        [...this.paths].some(
          (pattern) =>
            coveragePatternMatches(file.path, pattern) ||
            (file.previousPath !== undefined && coveragePatternMatches(file.previousPath, pattern)),
        ),
      );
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
}

/** One range per event; stores join neighbors. */
export function erasedRanges(events: readonly LedgerEvent[]): readonly LedgerWithheldRange[] {
  return events.map(({ replica, seq }) => ({ replica, first: seq, last: seq, reason: "erased" as const }));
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
