import { LedgerError } from "../machine.js";
import { compareText } from "./identity.js";
import { isEventId, type LedgerBlob, type LedgerEvent, type LedgerEventBody } from "./model.js";
import { isUnderstood } from "./schema.js";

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
  event(id: string): Promise<LedgerEvent | undefined>;
  /** Which of these ids this store holds, and which it remembers as erased. */
  known(ids: readonly string[]): Promise<ReadonlyMap<string, LedgerEntryState>>;
  /**
   * Entries after a position, in the order they arrived. An event that is
   * erased moves to the end, so a reader that remembers its position learns of
   * everything that is new to it.
   */
  entries(after: number, limit: number): Promise<readonly LedgerEntry[]>;
  /** The highest position ever used. */
  last(): Promise<number>;
  /** Events that `eventNames` files under a name, by clock. */
  named(name: string, limit?: number): Promise<readonly LedgerEvent[]>;
  /** What each part of the history adds up to. See `entryPart`. */
  parts(): Promise<ReadonlyMap<string, LedgerSum>>;
  /** Ids in one part, by clock. */
  idsIn(part: string, bounds?: { readonly from?: string; readonly before?: string }): Promise<readonly string[]>;
  find(query: LedgerFindQuery): Promise<readonly LedgerFoundRow[]>;
  /** The indexed document of one record. */
  document(id: string): Promise<string | undefined>;
  /** Distinct terms with a prefix, most used first. */
  terms(scope: LedgerIndexScope, prefix: string, limit: number): Promise<readonly LedgerTermCount[]>;
  blob(hash: string): Promise<Uint8Array | undefined>;
  /** Stored blobs, oldest first, with whether any event still refers to them. */
  blobs(): Promise<readonly LedgerStoredBlob[]>;
  stats(): Promise<LedgerStoreStats>;
  /** Apply a batch and return the new generation. */
  commit(batch: LedgerStoreBatch): Promise<number>;
  /** Give space back to the operating system. */
  compact(options: LedgerCompactOptions): Promise<LedgerCompactResult>;
  close(): Promise<void>;
}

export type LedgerEntryState = "held" | "erased";

export interface LedgerEntry {
  readonly position: number;
  readonly id: string;
  /** Absent when the event was erased. */
  readonly event?: LedgerEvent;
}

export interface LedgerCompactOptions {
  readonly generation: number;
  /** Also make sure no removed text is left in the file. */
  readonly scrub?: boolean;
}

export interface LedgerCompactResult {
  /** A rewrite can count as a commit. */
  readonly generation: number;
  /** False when another process kept removed text from being cleared for now. */
  readonly clean: boolean;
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

/** What a search of the index gives back. */
export type LedgerFoundRow = Pick<LedgerIndexRow, "id" | "clock" | "doc">;

export interface LedgerFindQuery {
  readonly scope: LedgerIndexScope;
  /** Every term must be present. */
  readonly all?: readonly string[];
  /** Of each group, at least one term must be present. */
  readonly any?: readonly (readonly string[])[];
  /** Search tokens, matched by prefix. */
  readonly tokens?: readonly string[];
  /** Whether all tokens must match, or any one. */
  readonly match?: "all" | "any";
  /** Inclusive lower clock bound. */
  readonly from?: string;
  /** Exclusive upper clock bound. */
  readonly before?: string;
  /** Continue after this row, in the order asked for. */
  readonly after?: Pick<LedgerIndexRow, "clock" | "id">;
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
  readonly erased: number;
  readonly activity: number;
  readonly records: number;
  readonly blobs: number;
  readonly blobBytes: number;
}

/** Changes that are stored together, in the order of these fields. */
export interface LedgerStoreBatch {
  /** The generation this batch was computed from. The commit fails with `store-conflict` when it has passed. */
  readonly generation: number;
  /** New events. None of them may be known already. */
  readonly events?: readonly LedgerEvent[];
  /** Forget what these events said, with the blobs only they refer to, and remember that they are erased. */
  readonly erase?: readonly string[];
  /** Forget these events altogether, with the blobs only they refer to. */
  readonly drop?: readonly string[];
  /** Stored events whose part and names are worked out again. */
  readonly relabel?: readonly LedgerEvent[];
  readonly clearIndex?: boolean;
  readonly unindex?: readonly { readonly scope: LedgerIndexScope; readonly id: string }[];
  readonly index?: readonly LedgerIndexRow[];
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

/** Name of the claims on one record number, such as `number:R12`. */
export function numberName(record: string, number: number): string {
  return `number:${record.startsWith("rcp_") ? "R" : "K"}${number}`;
}

export const childName = (parent: string): string => `from:${parent}`;
export const blobName = (hash: string): string => `blob:${hash}`;

/** Every name a store files an event under, so it can be found without reading the others. */
export function eventNames(body: LedgerEventBody): readonly string[] {
  const subject = eventSubject(body);
  return [
    ...new Set([
      ...(subject ? [subject] : []),
      ...(body.kind === "number" && subject !== opaqueSubject ? [numberName(body.record, body.number)] : []),
      ...eventParents(body).map(childName),
      ...eventBlobs(body).map(blobName),
    ]),
  ];
}

/** Whether retention may remove an event. Gaps explain what is missing and releases divide the history, so both stay. */
export function isExpirable(body: LedgerEventBody): boolean {
  return body.kind === "activity" && isUnderstood(body) && body.activity.type !== "gap" && body.activity.type !== "release";
}

const dayMs = 86_400_000;

/** The part that activity recorded at a clock, or at the start of one, is in. Impossible dates share the first and last one. */
export function dayPart(clock: string): string {
  const day = Math.floor((Number(clock.slice(0, 15)) || 0) / dayMs);
  return `d${String(Math.min(99_999, Math.max(10_000, day)))}`;
}

/**
 * The part of the history an entry belongs to. Activity goes by day, since each
 * computer decides how long to keep it. Everything else stays, so it is spread
 * evenly by id: `k` for what is held and `x` for what was erased.
 */
export function entryPart(id: string, event: Pick<LedgerEvent, "clock" | "body"> | undefined): string {
  if (!event) return `x${id[4]}`;
  return isExpirable(event.body) ? dayPart(event.clock) : `k${id[4]}`;
}

/**
 * Four numbers a set of ids adds up to. Two sets with equal sums are the same
 * set, for practical purposes, whatever order they were built in, and a sum
 * can follow a set as it changes.
 */
export type LedgerSum = readonly [number, number, number, number];

export const emptySum: LedgerSum = [0, 0, 0, 0];

const digits = new Map([..."0123456789abcdefghjkmnpqrstvwxyz"].map((digit, value) => [digit, value]));

/** An id is a hash already, so its first 128 bits serve as its value. */
function idValue(id: string): LedgerSum {
  const values = [0, 0, 0, 0];
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (let index = 4; index < id.length && written < 16; index += 1) {
    buffer = ((buffer << 5) | (digits.get(id[index] as string) ?? 0)) & 0xfff;
    bits += 5;
    if (bits < 8) continue;
    bits -= 8;
    const lane = written >> 2;
    values[lane] = (((values[lane] as number) << 8) | ((buffer >> bits) & 0xff)) >>> 0;
    written += 1;
  }
  return values as unknown as LedgerSum;
}

export function addSums(left: LedgerSum, right: LedgerSum, sign: 1 | -1 = 1): LedgerSum {
  return left.map((value, lane) => (value + sign * (right[lane] as number)) >>> 0) as unknown as LedgerSum;
}

export function addId(sum: LedgerSum, id: string, sign: 1 | -1 = 1): LedgerSum {
  return addSums(sum, idValue(id), sign);
}

export function sumText(sum: LedgerSum): string {
  return sum.map((value) => value.toString(16).padStart(8, "0")).join("");
}

export function parseSum(text: string): LedgerSum {
  return [0, 8, 16, 24].map((start) => Number.parseInt(text.slice(start, start + 8), 16) >>> 0) as unknown as LedgerSum;
}

/** Pair blobs with the clock of the last of these events that refers to them. */
export function clockedBlobs(
  blobs: ReadonlyMap<string, Uint8Array>,
  events: readonly LedgerEvent[],
): readonly (LedgerBlob & { readonly clock: string })[] {
  const clocks = new Map<string, string>();
  for (const event of events) {
    for (const hash of eventBlobs(event.body)) {
      if (compareText(clocks.get(hash) ?? "", event.clock) < 0) clocks.set(hash, event.clock);
    }
  }
  return [...blobs].flatMap(([hash, data]) => {
    const clock = clocks.get(hash);
    return clock ? [{ hash, data, clock }] : [];
  });
}

export function storeConflict(): LedgerError {
  return new LedgerError("store-conflict", "Another process wrote to this Ledger");
}
