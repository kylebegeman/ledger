import { LedgerError } from "../machine.js";
import { linkAfter } from "./identity.js";
import {
  isEventId,
  shortHash,
  shortHashLength,
  type LedgerBlob,
  type LedgerEvent,
  type LedgerEventBody,
  type LedgerHeads,
  type LedgerWithheldRange,
} from "./model.js";
import { isUnderstood, maxRangeEvents } from "./schema.js";

/**
 * What an embedded Ledger needs from storage. The engine decides everything
 * about meaning; a store keeps events, an index the engine computes, blobs, and
 * small metadata, and applies one batch atomically.
 */
export interface LedgerStore {
  readonly kind: string;
  /** False when the index must be rebuilt from events after opening. */
  readonly durableIndex: boolean;
  /**
   * Counts commits. Each commit names the generation it was computed from, so a
   * process never acts on what another one has already changed. A store that
   * keeps a copy in memory reads newer content here.
   */
  generation(): Promise<number>;
  meta(key: string): Promise<string | undefined>;
  heads(): Promise<LedgerHeads>;
  /** Link of any place this store accounts for, whether or not it has the content. */
  linkAt(replica: string, seq: number): Promise<string | undefined>;
  /** One event by its id, wherever it is. */
  event(id: string): Promise<LedgerEvent | undefined>;
  /** Events of one replica after a sequence number, in order. */
  events(replica: string, after: number, limit: number): Promise<readonly LedgerEvent[]>;
  /** Every event about one subject, in clock order. See `eventSubject`. */
  about(subject: string): Promise<readonly LedgerEvent[]>;
  /** Stored revisions written from the event with this id. */
  children(event: string): Promise<readonly LedgerEvent[]>;
  withheld(replica?: string): Promise<readonly LedgerWithheldRange[]>;
  /** Which of these ids belong to events that were erased. */
  erased(ids: readonly string[]): Promise<ReadonlySet<string>>;
  find(query: LedgerFindQuery): Promise<readonly LedgerIndexRow[]>;
  /** Distinct terms with a prefix, most used first. */
  terms(scope: LedgerIndexScope, prefix: string, limit: number): Promise<readonly LedgerTermCount[]>;
  blob(hash: string): Promise<Uint8Array | undefined>;
  /** Stored blobs, oldest first, with whether any event still refers to them. */
  blobs(): Promise<readonly LedgerStoredBlob[]>;
  stats(): Promise<LedgerStoreStats>;
  /** Apply a batch and return the new generation. */
  commit(batch: LedgerStoreBatch): Promise<number>;
  /**
   * Give space back to the operating system. With `scrub`, also make sure no
   * removed text is left in the file. A rewrite can count as a commit, so this
   * takes the generation it starts from and returns the one it ends with.
   */
  compact(options: LedgerCompactOptions): Promise<number>;
  close(): Promise<void>;
}

export interface LedgerCompactOptions {
  readonly generation: number;
  readonly scrub?: boolean;
}

export type LedgerIndexScope = "activity" | "record";

export interface LedgerIndexRow {
  readonly scope: LedgerIndexScope;
  /** Event id for activity, record id for records. */
  readonly id: string;
  readonly clock: string;
  readonly terms: readonly string[];
  readonly tokens: readonly string[];
  /** The materialized record. Activity is read from its event. */
  readonly doc?: string;
}

export interface LedgerFindQuery {
  readonly scope: LedgerIndexScope;
  /** Every term must be present. */
  readonly all?: readonly string[];
  /** At least one term must be present. */
  readonly any?: readonly string[];
  /** Search tokens, matched by prefix. */
  readonly tokens?: readonly string[];
  /** Whether all tokens must match, or any one. */
  readonly match?: "all" | "any";
  /** Inclusive lower clock bound. */
  readonly from?: string;
  /** Exclusive upper clock bound. */
  readonly before?: string;
  readonly order?: "newest" | "oldest";
  readonly limit: number;
}

export interface LedgerTermCount {
  readonly term: string;
  readonly count: number;
}

export interface LedgerStoredBlob {
  readonly hash: string;
  readonly bytes: number;
  /** Clock of the latest event that stored it. */
  readonly clock: string;
  readonly referenced: boolean;
}

export interface LedgerStoreStats {
  readonly bytes: number;
  readonly events: number;
  readonly activity: number;
  readonly records: number;
  readonly blobs: number;
  readonly blobBytes: number;
}

export interface LedgerStoreBatch {
  /** The generation this batch was computed from. The commit fails with `store-conflict` when it has passed. */
  readonly generation: number;
  readonly events?: readonly LedgerEvent[];
  /** Stored events whose subject, blobs, and parents are worked out again. */
  readonly relabel?: readonly LedgerEvent[];
  /** Remove these events, and the blobs only they refer to. The sequence numbers stay accounted for. */
  readonly withhold?: readonly LedgerWithheldRange[];
  /** Empty logs from a place on, before the same batch fills them or puts their events elsewhere. Blobs stay. */
  readonly truncate?: readonly { readonly replica: string; readonly from: number }[];
  readonly index?: readonly LedgerIndexRow[];
  readonly unindex?: readonly { readonly scope: LedgerIndexScope; readonly id: string }[];
  readonly clearIndex?: boolean;
  readonly blobs?: readonly (LedgerBlob & { readonly clock: string })[];
  readonly dropBlobs?: readonly string[];
  readonly meta?: Readonly<Record<string, string | null>>;
}

/** Subject of events this version cannot read. They are kept and synced, but nothing else uses them. */
export const opaqueSubject = "opaque";

/** What an event is about: the record it revises or judges, or the fact its key names. */
export function eventSubject(body: LedgerEventBody): string {
  if (!isUnderstood(body)) return opaqueSubject;
  switch (body.kind) {
    case "receipt":
    case "knowledge":
    case "number":
      return body.record;
    case "assessment":
      return body.assessment.target;
    case "erasure":
      return "erasure";
    case "setting":
      return `setting:${body.name}`;
    case "activity":
      return body.activity.key ? `key:${body.activity.key}` : "";
  }
}

/** Hashes of the blobs an event refers to. */
export function eventBlobs(body: LedgerEventBody): readonly string[] {
  if (!isUnderstood(body)) return [];
  if (body.kind === "activity") {
    const hashes = (body.activity.files ?? []).flatMap((file) => (file.patch ? [file.patch] : []));
    return body.activity.command?.output ? [...hashes, body.activity.command.output] : hashes;
  }
  if (body.kind === "receipt" || body.kind === "knowledge") {
    return (body.fields.evidence ?? []).flatMap((item) => (item.kind === "blob" ? [item.ref] : []));
  }
  return [];
}

/**
 * The revisions a revision was written from. Also read from bodies this
 * version does not know, so erasing a parent reaches them.
 */
export function eventParents(body: LedgerEventBody): readonly string[] {
  const { parents } = body as { readonly parents?: unknown };
  return Array.isArray(parents) ? parents.filter((id): id is string => typeof id === "string" && isEventId(id)) : [];
}

/** An event's place without its content, which another place has. */
export function placeOf(event: LedgerEvent): LedgerWithheldRange {
  return { replica: event.replica, first: event.seq, last: event.seq, reason: "moved", from: event.prev ?? "", hashes: shortHash(event.hash) };
}

/** Pair blobs with the clock of the last of these events that refers to them. */
export function clockedBlobs(
  blobs: ReadonlyMap<string, Uint8Array>,
  events: readonly LedgerEvent[],
): readonly (LedgerBlob & { readonly clock: string })[] {
  const clocks = new Map<string, string>();
  for (const event of events) for (const hash of eventBlobs(event.body)) clocks.set(hash, event.clock);
  return [...blobs].flatMap(([hash, data]) => {
    const clock = clocks.get(hash);
    return clock ? [{ hash, data, clock }] : [];
  });
}

export function storeConflict(): LedgerError {
  return new LedgerError("store-conflict", "Another process wrote to this Ledger");
}

/** Account for events whose content is going away. */
export function withholdEvents(events: readonly LedgerEvent[], reason: LedgerWithheldRange["reason"]): readonly LedgerWithheldRange[] {
  return mergeRanges(events.map((event) => ({ ...placeOf(event), reason, ...(reason === "erased" ? { ids: [event.id] } : {}) })));
}

export function rangeHash(range: LedgerWithheldRange, seq: number): string {
  return range.hashes.slice((seq - range.first) * shortHashLength, (seq - range.first + 1) * shortHashLength);
}

/** Link of a place inside a range, or of the one before it. */
export function rangeLink(range: LedgerWithheldRange, seq: number): string {
  let link = range.from;
  for (let place = range.first; place <= seq; place += 1) link = linkAfter(link, rangeHash(range, place));
  return link;
}

/** The part of a range from one place to another. */
export function sliceRange(range: LedgerWithheldRange, first: number, last: number): LedgerWithheldRange {
  const from = Math.max(first, range.first);
  const to = Math.min(last, range.last);
  return {
    ...range,
    first: from,
    last: to,
    from: rangeLink(range, from - 1),
    hashes: range.hashes.slice((from - range.first) * shortHashLength, (to - range.first + 1) * shortHashLength),
    ...(range.ids ? { ids: range.ids.slice(from - range.first, to - range.first + 1) } : {}),
  };
}

/**
 * Normalize accounting for removed history: ranges never overlap, neighbors
 * join up to a limit, and an erasure wins over an expiry because it must stay
 * erased.
 */
export function mergeRanges(ranges: readonly LedgerWithheldRange[]): readonly LedgerWithheldRange[] {
  const merged: LedgerWithheldRange[] = [];
  for (const replica of [...new Set(ranges.map((range) => range.replica))].sort()) {
    const places = new Map<number, { reason: LedgerWithheldRange["reason"]; from: string; hash: string; id?: string }>();
    for (const range of ranges) {
      if (range.replica !== replica) continue;
      let from = range.from;
      for (let seq = range.first; seq <= range.last; seq += 1) {
        const hash = rangeHash(range, seq);
        const id = range.ids?.[seq - range.first];
        if (range.reason === "erased" || !places.has(seq)) places.set(seq, { reason: range.reason, from, hash, ...(id ? { id } : {}) });
        from = linkAfter(from, hash);
      }
    }
    let run: { first: number; last: number; reason: LedgerWithheldRange["reason"]; from: string; hashes: string[]; ids: string[] } | undefined;
    const close = (): void => {
      if (!run) return;
      const { first, last, reason, from, hashes, ids } = run;
      merged.push({ replica, first, last, reason, from, hashes: hashes.join(""), ...(reason === "erased" ? { ids } : {}) });
    };
    for (const [seq, { reason, from, hash, id }] of [...places].sort(([left], [right]) => left - right)) {
      if (!run || seq !== run.last + 1 || reason !== run.reason || run.hashes.length >= maxRangeEvents) {
        close();
        run = { first: seq, last: seq, reason, from, hashes: [], ids: [] };
      }
      run.last = seq;
      run.hashes.push(hash);
      if (id) run.ids.push(id);
    }
    close();
  }
  return merged;
}

/** Find the withheld range that holds a sequence number. */
export function withheldAt(ranges: readonly LedgerWithheldRange[], replica: string, seq: number): LedgerWithheldRange | undefined {
  return ranges.find((range) => range.replica === replica && range.first <= seq && seq <= range.last);
}
