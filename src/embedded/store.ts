import { LedgerError } from "../machine.js";
import type { LedgerBlob, LedgerEvent, LedgerEventBody, LedgerVector, LedgerWithheldRange } from "./model.js";

/**
 * What an embedded Ledger needs from storage. The engine decides everything
 * about meaning; a store keeps events, an index the engine computes, blobs, and
 * small metadata, and applies one batch atomically.
 */
export interface LedgerStore {
  readonly kind: string;
  /** False when the index must be rebuilt from events after opening. */
  readonly durableIndex: boolean;
  meta(key: string): Promise<string | undefined>;
  vector(): Promise<LedgerVector>;
  event(replica: string, seq: number): Promise<LedgerEvent | undefined>;
  /** Events of one replica after a sequence number, in order. */
  events(replica: string, after: number, limit: number): Promise<readonly LedgerEvent[]>;
  /** Every event about one subject, in clock order. See `eventSubject`. */
  about(subject: string): Promise<readonly LedgerEvent[]>;
  withheld(replica?: string): Promise<readonly LedgerWithheldRange[]>;
  find(query: LedgerFindQuery): Promise<readonly LedgerIndexRow[]>;
  /** Distinct terms with a prefix, most used first. */
  terms(scope: LedgerIndexScope, prefix: string, limit: number): Promise<readonly LedgerTermCount[]>;
  blob(hash: string): Promise<Uint8Array | undefined>;
  /** Stored blobs, oldest first, with whether any event still refers to them. */
  blobs(): Promise<readonly LedgerStoredBlob[]>;
  stats(): Promise<LedgerStoreStats>;
  commit(batch: LedgerStoreBatch): Promise<void>;
  /** Give space back to the operating system. */
  compact(): Promise<void>;
  close(): Promise<void>;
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
  /** The commit fails with `store-conflict` unless these are the stored sequence heads. */
  readonly expect?: LedgerVector;
  readonly events?: readonly LedgerEvent[];
  /** Remove these events, and the blobs only they refer to. The sequence numbers stay accounted for. */
  readonly withhold?: readonly LedgerWithheldRange[];
  /** Forget a replica's events from a sequence number on, to renumber them. Blobs stay. */
  readonly truncate?: { readonly replica: string; readonly from: number };
  readonly index?: readonly LedgerIndexRow[];
  readonly unindex?: readonly { readonly scope: LedgerIndexScope; readonly id: string }[];
  readonly clearIndex?: boolean;
  readonly blobs?: readonly (LedgerBlob & { readonly clock: string })[];
  readonly dropBlobs?: readonly string[];
  readonly meta?: Readonly<Record<string, string | null>>;
}

/** What an event is about: the record it revises or judges, or the fact its key names. */
export function eventSubject(body: LedgerEventBody): string {
  switch (body.kind) {
    case "receipt":
    case "knowledge":
    case "number":
      return body.record;
    case "assessment":
      return body.assessment.target;
    case "erasure":
      return "erasure";
    case "activity":
      return body.activity.key ? `key:${body.activity.key}` : "";
  }
}

/** Hashes of the blobs an event refers to. */
export function eventBlobs(body: LedgerEventBody): readonly string[] {
  if (body.kind === "activity") {
    const hashes = (body.activity.files ?? []).flatMap((file) => (file.patch ? [file.patch] : []));
    return body.activity.command?.output ? [...hashes, body.activity.command.output] : hashes;
  }
  if (body.kind === "receipt" || body.kind === "knowledge") {
    return (body.fields.evidence ?? []).flatMap((item) => (item.kind === "blob" ? [item.ref] : []));
  }
  return [];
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

export function storeConflict(replica: string): LedgerError {
  return new LedgerError("store-conflict", `Another process wrote to this Ledger (${replica})`, { replica });
}

type Span = readonly [first: number, last: number];

/**
 * Normalize accounting for removed history: ranges never overlap, neighbors
 * join, and an erasure wins over an expiry because it must stay erased.
 */
export function mergeRanges(ranges: readonly LedgerWithheldRange[]): readonly LedgerWithheldRange[] {
  const merged: LedgerWithheldRange[] = [];
  for (const replica of [...new Set(ranges.map((range) => range.replica))].sort()) {
    const spans = (reason: LedgerWithheldRange["reason"]): readonly Span[] =>
      joinSpans(ranges.filter((range) => range.replica === replica && range.reason === reason).map((range) => [range.first, range.last]));
    const erased = spans("erased");
    const expired = spans("expired").flatMap((span) => subtractSpans(span, erased));
    merged.push(
      ...[
        ...erased.map(([first, last]) => ({ replica, first, last, reason: "erased" as const })),
        ...expired.map(([first, last]) => ({ replica, first, last, reason: "expired" as const })),
      ].sort((left, right) => left.first - right.first),
    );
  }
  return merged;
}

function joinSpans(spans: readonly Span[]): readonly Span[] {
  const joined: [number, number][] = [];
  for (const [first, last] of [...spans].sort((left, right) => left[0] - right[0])) {
    const previous = joined.at(-1);
    if (previous && first <= previous[1] + 1) previous[1] = Math.max(previous[1], last);
    else joined.push([first, last]);
  }
  return joined;
}

function subtractSpans(span: Span, removed: readonly Span[]): readonly Span[] {
  let rest: Span[] = [span];
  for (const [first, last] of removed) {
    rest = rest.flatMap(([from, to]): Span[] => {
      if (last < from || first > to) return [[from, to]];
      return [...(from < first ? [[from, first - 1] as Span] : []), ...(to > last ? [[last + 1, to] as Span] : [])];
    });
  }
  return rest;
}

/** Whether a sequence number falls in one of a replica's withheld ranges. */
export function withheldAt(
  ranges: readonly LedgerWithheldRange[],
  replica: string,
  seq: number,
): LedgerWithheldRange | undefined {
  return ranges.find((range) => range.replica === replica && range.first <= seq && seq <= range.last);
}
