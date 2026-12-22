import { LedgerError } from "../machine.js";
import { canonicalJson, linkAfter, sha256 } from "./identity.js";
import { ErasureFilter, erasedDescendants } from "./indexing.js";
import type { Ledger } from "./ledger.js";
import {
  shortHash,
  shortHashLength,
  type LedgerEvent,
  type LedgerHead,
  type LedgerHeads,
  type LedgerWithheldRange,
} from "./model.js";
import { isUnderstood, maxBlobBytes, maxRangeEvents, parseEvent, parseWithheldRange } from "./schema.js";
import { clockedBlobs, eventBlobs, eventParents, mergeRanges, placeOf, rangeLink, sliceRange, withheldAt, withholdEvents } from "./store.js";

export const ledgerSyncProtocol = 1 as const;

/** Part of a history: everything a reader is missing, up to a size limit. */
export interface LedgerSyncPage {
  readonly protocol: typeof ledgerSyncProtocol;
  readonly ledger: string;
  readonly events: readonly LedgerEvent[];
  readonly withheld: readonly LedgerWithheldRange[];
  /** Patches and output the events refer to, base64 encoded. */
  readonly blobs: readonly { readonly hash: string; readonly data: string }[];
  /** Where each log the sender holds ends. */
  readonly heads: LedgerHeads;
  /** Replicas whose history differs from the reader's, which are left out of the page. */
  readonly divergences: readonly LedgerDivergence[];
  readonly more: boolean;
}

export interface ReadPageOptions {
  /** Where the reader's copy of each log ends. */
  readonly since: LedgerHeads;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  /** Replicas to leave out, for example ones that cannot make progress. */
  readonly exclude?: readonly string[];
}

export interface LedgerGap {
  readonly replica: string;
  /** The next sequence number this replica needs. */
  readonly expected: number;
  readonly received: number;
}

export interface LedgerDivergence {
  readonly replica: string;
  /** Two copies of this replica's history differ at this sequence number, and maybe before it. */
  readonly seq: number;
}

export interface LedgerRejection {
  readonly replica: string;
  readonly seq: number;
  readonly reason: string;
}

export interface LedgerApplyResult {
  readonly applied: number;
  readonly duplicates: number;
  readonly withheld: number;
  /** History the sender skipped. Nothing after a gap is accepted. */
  readonly gaps: readonly LedgerGap[];
  readonly divergences: readonly LedgerDivergence[];
  /** Events that were not accepted. Nothing after one is accepted either. */
  readonly rejected: readonly LedgerRejection[];
  /** Events whose clock is implausibly far ahead of this computer. They are kept. */
  readonly skewed: number;
  /** Where each log ends after the page. */
  readonly heads: LedgerHeads;
}

const defaultPageEvents = 500;
/** One event with its patches always fits in this. */
const defaultPageBytes = 1024 * 1024;
export const maxPageEvents = 2_000;
const maxPageRanges = 20_000;

/** Read what a replica is missing. A page always makes progress, however large one event is. */
export function readPage(ledger: Ledger, options: ReadPageOptions): Promise<LedgerSyncPage> {
  return ledger.transact(() => ledger.consistent(() => collectPage(ledger, options)));
}

async function collectPage(ledger: Ledger, options: ReadPageOptions): Promise<LedgerSyncPage> {
  const { store } = ledger;
  const maxEvents = Math.min(Math.max(1, options.maxEvents ?? defaultPageEvents), maxPageEvents);
  const maxBytes = Math.max(1, options.maxBytes ?? defaultPageBytes);
  const heads = await store.heads();
  const events: LedgerEvent[] = [];
  const withheld: LedgerWithheldRange[] = [];
  const divergences: LedgerDivergence[] = [];
  const blobs = new Map<string, string>();
  let bytes = 0;
  let more = false;
  const full = (size: number): boolean =>
    events.length + withheld.length > 0 && (events.length >= maxEvents || withheld.length >= maxPageRanges || bytes + size > maxBytes);

  for (const [replica, head] of Object.entries(heads)) {
    if (options.exclude?.includes(replica)) continue;
    const since = options.since[replica];
    if (since && since.seq > 0 && since.seq <= head.seq && (await store.linkAt(replica, since.seq)) !== since.link) {
      divergences.push({ replica, seq: since.seq });
      continue;
    }
    let next = (since?.seq ?? 0) + 1;
    if (more || next > head.seq) continue;
    const ranges = (await store.withheld(replica)).filter((range) => range.last >= next);
    const missing = (): LedgerError =>
      new LedgerError("integrity-baseline-invalid", `${replica}:${next} is missing from this Ledger`, { replica, seq: next });
    while (next <= head.seq && !more) {
      const range = withheldAt(ranges, replica, next);
      if (range) {
        const size = (range.last - next + 1) * (shortHashLength + (range.ids ? 33 : 0)) + 150;
        if (full(size)) {
          more = true;
          break;
        }
        withheld.push(sliceRange(range, next, range.last));
        bytes += size;
        next = range.last + 1;
        continue;
      }
      const batch = await store.events(replica, next - 1, Math.min(200, maxEvents - events.length + 1));
      if (batch[0]?.seq !== next) throw missing();
      for (const event of batch) {
        // A range starts here, and the outer loop reads it.
        if (event.seq !== next) break;
        const added = new Map<string, string>();
        for (const hash of eventBlobs(event.body)) {
          const data = blobs.has(hash) ? undefined : await store.blob(hash);
          if (data) added.set(hash, Buffer.from(data).toString("base64"));
        }
        const size = JSON.stringify(event).length + [...added.values()].reduce((sum, data) => sum + data.length, 0);
        if (full(size)) {
          more = true;
          break;
        }
        events.push(event);
        for (const [hash, data] of added) blobs.set(hash, data);
        bytes += size;
        next += 1;
      }
    }
  }
  return {
    protocol: ledgerSyncProtocol,
    ledger: ledger.id,
    events,
    withheld,
    blobs: [...blobs].map(([hash, data]) => ({ hash, data })),
    heads,
    divergences,
    more,
  };
}

export interface ApplyPageOptions {
  /** Accept events written by these replicas only, such as those a client owns. */
  readonly replicas?: readonly string[];
  /** Accept erasures. They remove history written by others, so a host decides who may send them. */
  readonly erasures?: boolean;
  /** Accept a page from a Ledger with another id, to join two histories. */
  readonly anyLedger?: boolean;
}

type LogItem =
  | { readonly first: number; readonly event: LedgerEvent }
  | { readonly first: number; readonly range: LedgerWithheldRange };

/**
 * Store a page. Applying a page twice changes nothing, a replica's events are
 * accepted only in unbroken order, and content that arrives for something
 * already erased is dropped while its place in the log is kept.
 */
export async function applyPage(ledger: Ledger, page: LedgerSyncPage, options: ApplyPageOptions = {}): Promise<LedgerApplyResult> {
  checkPage(ledger, page, options);
  const incoming: LedgerEvent[] = [];
  const unreadable: LedgerRejection[] = [];
  for (const raw of page.events) {
    try {
      const event = parseEvent(raw);
      if (event.body.kind === "erasure" && options.erasures === false) {
        unreadable.push({ replica: event.replica, seq: event.seq, reason: "This client may not erase history" });
      } else {
        incoming.push(event);
      }
    } catch (error) {
      const { replica, seq } = (raw ?? {}) as Partial<LedgerEvent>;
      unreadable.push({ replica: String(replica), seq: Number(seq) || 0, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const items = itemsByReplica(incoming, mergeRanges(page.withheld.map(parseWithheldRange)));
  const result = await ledger.transact(() => applyItems(ledger, page, items, unreadable, options));
  await ledger.transact(() => ledger.scrubIfMarked());
  return result;
}

async function applyItems(
  ledger: Ledger,
  page: LedgerSyncPage,
  itemsOf: ReadonlyMap<string, readonly LogItem[]>,
  unreadable: readonly LedgerRejection[],
  options: ApplyPageOptions,
): Promise<LedgerApplyResult> {
  const { store } = ledger;
  const allowed = options.replicas;
  const accepted: LedgerEvent[] = [];
  const ranges: LedgerWithheldRange[] = [];
  const removed = new Map<string, LedgerEvent>();
  const gaps: LedgerGap[] = [];
  const divergences: LedgerDivergence[] = [];
  const rejected = [...unreadable];
  const seen = new Set<string>();
  let duplicates = 0;
  let skewed = 0;

  const heads = await store.heads();
  for (const [replica, items] of itemsOf) {
    if (allowed && !allowed.includes(replica)) {
      rejected.push({ replica, seq: items[0]?.first ?? 0, reason: "This client may not write for that replica" });
      continue;
    }
    const start = heads[replica]?.seq ?? 0;
    const blocked = Math.min(...unreadable.filter((item) => item.replica === replica).map((item) => item.seq));
    let next = start + 1;
    let link = heads[replica]?.link;
    for (const item of items) {
      if (item.first >= blocked) break;
      if (item.first > next) {
        gaps.push({ replica, expected: next, received: item.first });
        break;
      }
      if ("range" in item) {
        const { range } = item;
        const overlap = Math.min(range.last, start);
        const before = range.first === next ? (link ?? "") : ((await store.linkAt(replica, range.first - 1)) ?? "");
        if (before !== range.from) {
          divergences.push({ replica, seq: range.first - 1 });
          break;
        }
        if (overlap >= range.first) {
          if ((await store.linkAt(replica, overlap)) !== rangeLink(range, overlap)) {
            divergences.push({ replica, seq: overlap });
            break;
          }
          // A client that may not erase cannot do it by saying its own copy is gone, either.
          if (range.reason === "erased" && options.erasures !== false) {
            for (const event of await store.events(replica, range.first - 1, overlap - range.first + 1)) {
              if (event.seq <= overlap) removed.set(event.id, event);
            }
          }
        }
        if (range.last < next) continue;
        ranges.push(sliceRange(range, next, range.last));
        link = rangeLink(range, range.last);
        next = range.last + 1;
        continue;
      }
      const { event } = item;
      if (event.seq < next) {
        if ((await store.linkAt(replica, event.seq)) !== linkAfter(event.prev, event.hash)) {
          divergences.push({ replica, seq: event.seq });
          break;
        }
        duplicates += 1;
        continue;
      }
      if (event.prev !== link) {
        divergences.push({ replica, seq: next - 1 });
        break;
      }
      link = linkAfter(link, event.hash);
      next += 1;
      if (seen.has(event.id) || (await store.event(event.id))) {
        // The same event under another place. Keep the account of this one, and the content where it is.
        ranges.push(placeOf(event));
        continue;
      }
      seen.add(event.id);
      if (!ledger.observe(event)) skewed += 1;
      accepted.push(event);
    }
  }

  const erased = await erasedEvents(ledger, accepted, options.erasures === false ? [] : ranges, removed);
  const kept = accepted.filter((event) => !erased.has(event.id));
  for (const [id, event] of erased) if (!accepted.includes(event)) removed.set(id, event);
  const withhold = [...ranges, ...withholdEvents([...erased.values(), ...removed.values()], "erased")];
  if (kept.length + withhold.length > 0) {
    const wanted = new Set(kept.flatMap((event) => eventBlobs(event.body)));
    await ledger.putEvents(
      {
        events: kept,
        withhold,
        blobs: clockedBlobs(readBlobs(page, wanted), kept),
        meta: { ...(await ledger.numberCounters(kept)), clock: ledger.clockText },
      },
      [...removed.values()],
    );
  }
  return {
    applied: kept.length,
    duplicates,
    withheld: withhold.reduce((sum, range) => sum + range.last - range.first + 1, 0),
    gaps,
    divergences,
    rejected,
    skewed,
    heads: await store.heads(),
  };
}

/**
 * Every event, arriving or stored, that must lose its content: what an erasure
 * selects, and revisions written from anything erased here or by the sender.
 */
async function erasedEvents(
  ledger: Ledger,
  accepted: readonly LedgerEvent[],
  ranges: readonly LedgerWithheldRange[],
  removed: ReadonlyMap<string, LedgerEvent>,
): Promise<ReadonlyMap<string, LedgerEvent>> {
  const { store } = ledger;
  const erasures = accepted.flatMap((event) => (event.body.kind === "erasure" && isUnderstood(event.body) ? [event.body.erasure] : []));
  const erased = new Map<string, LedgerEvent>();
  let filter = ledger.erasures;
  if (erasures.length > 0) {
    filter = new ErasureFilter();
    for (const event of await store.about("erasure")) if (event.body.kind === "erasure") filter.add(event.body.erasure);
    for (const erasure of erasures) filter.add(erasure);
    for (const event of await ledger.collect(filter)) erased.set(event.id, event);
  }
  const lineage = accepted.flatMap((event) => [event.id, ...eventParents(event.body)]);
  const arrived = ranges.flatMap((range) => range.ids ?? []);
  const gone = new Set([...(await store.erased(lineage)), ...arrived]);
  for (const event of accepted) {
    if (filter.matches(event) || [event.id, ...eventParents(event.body)].some((id) => gone.has(id))) erased.set(event.id, event);
  }
  // An event the sender erased may be here under another place.
  for (const id of arrived) {
    const event = await store.event(id);
    if (event) erased.set(id, event);
  }
  const roots = [...erased.keys(), ...removed.keys(), ...arrived];
  for (const [id, event] of await erasedDescendants(store, roots, accepted)) erased.set(id, event);
  return erased;
}

function checkPage(ledger: Ledger, page: LedgerSyncPage, options: ApplyPageOptions): void {
  if (page?.protocol !== ledgerSyncProtocol) {
    throw new LedgerError("sync-incompatible", `Unsupported Ledger sync protocol ${String(page?.protocol)}`, {
      supported: ledgerSyncProtocol,
    });
  }
  if (page.ledger !== ledger.id && !options.anyLedger) {
    throw new LedgerError("sync-incompatible", `This page belongs to ${String(page.ledger)}, not ${ledger.id}`);
  }
  if (![page.events, page.withheld, page.blobs].every(Array.isArray)) {
    throw new LedgerError("invalid-argument", "Malformed Ledger sync page");
  }
  if (page.events.length > maxPageEvents || page.withheld.length > maxPageRanges || page.blobs.length > maxPageRanges) {
    throw new LedgerError("resource-limit-exceeded", `A Ledger sync page may hold at most ${maxPageEvents} events`);
  }
  const accounted = page.withheld.reduce((sum, range) => sum + String(range?.hashes ?? "").length / shortHashLength, 0);
  if (accounted > maxPageRanges * 10 || accounted > maxPageRanges * maxRangeEvents) {
    throw new LedgerError("resource-limit-exceeded", "A Ledger sync page accounts for too many removed events");
  }
}

function itemsByReplica(events: readonly LedgerEvent[], ranges: readonly LedgerWithheldRange[]): ReadonlyMap<string, readonly LogItem[]> {
  const groups = new Map<string, LogItem[]>();
  const add = (replica: string, item: LogItem): void => {
    const items = groups.get(replica);
    if (items) items.push(item);
    else groups.set(replica, [item]);
  };
  for (const event of events) add(event.replica, { first: event.seq, event });
  for (const range of ranges) add(range.replica, { first: range.first, range });
  for (const items of groups.values()) items.sort((left, right) => left.first - right.first);
  return new Map([...groups].sort(([left], [right]) => (left < right ? -1 : 1)));
}

function readBlobs(page: LedgerSyncPage, wanted: ReadonlySet<string>): ReadonlyMap<string, Uint8Array> {
  const blobs = new Map<string, Uint8Array>();
  for (const { hash, data } of page.blobs) {
    if (!wanted.has(hash) || typeof data !== "string" || data.length > maxBlobBytes * 1.4) continue;
    const bytes = Buffer.from(data, "base64");
    if (sha256(bytes) === hash) blobs.set(hash, bytes);
  }
  return blobs;
}

/** A short text form of a position that a client can store and send back. */
export function encodeCheckpoint(heads: LedgerHeads): string {
  return Buffer.from(canonicalJson(heads)).toString("base64url");
}

export function decodeCheckpoint(checkpoint: string): LedgerHeads {
  try {
    return parseHeads(JSON.parse(Buffer.from(checkpoint, "base64url").toString("utf8")));
  } catch {
    throw new LedgerError("invalid-argument", "Invalid Ledger checkpoint");
  }
}

/** Check heads that came from elsewhere. */
export function parseHeads(value: unknown): LedgerHeads {
  const valid =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(([replica, head]) => {
      const { seq, link } = (head ?? {}) as Partial<LedgerHead>;
      return /^rep_[0-9a-z]{26}$/.test(replica) && Number.isSafeInteger(seq) && (seq as number) >= 0 && typeof link === "string" && link.length <= 64;
    });
  if (!valid) throw new LedgerError("invalid-argument", "Invalid Ledger heads");
  return value as LedgerHeads;
}
