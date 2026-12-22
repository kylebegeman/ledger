import { LedgerError } from "../machine.js";
import { canonicalJson, sha256 } from "./identity.js";
import { ErasureFilter } from "./indexing.js";
import type { Ledger } from "./ledger.js";
import {
  eventId,
  type LedgerEvent,
  type LedgerVector,
  type LedgerWithheldRange,
} from "./model.js";
import { maxBlobBytes, parseEvent, parseWithheldRange } from "./schema.js";
import { clockedBlobs, eventBlobs, withheldAt } from "./store.js";

export const ledgerSyncProtocol = 1 as const;

/** Part of a history: everything a reader is missing, up to a size limit. */
export interface LedgerSyncPage {
  readonly protocol: typeof ledgerSyncProtocol;
  readonly ledger: string;
  readonly events: readonly LedgerEvent[];
  readonly withheld: readonly LedgerWithheldRange[];
  /** Patches and output the events refer to, base64 encoded. */
  readonly blobs: readonly { readonly hash: string; readonly data: string }[];
  /** What the sender holds in total. */
  readonly head: LedgerVector;
  readonly more: boolean;
}

export interface ReadPageOptions {
  /** What the reader already has. */
  readonly since: LedgerVector;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  /** Only these replicas' events, for example a client's own. */
  readonly replicas?: readonly string[];
}

export interface LedgerGap {
  readonly replica: string;
  /** The next sequence number this replica needs. */
  readonly expected: number;
  readonly received: number;
}

export interface LedgerDivergence {
  readonly replica: string;
  /** Two copies of this replica's history differ at or before this sequence number. */
  readonly seq: number;
}

export interface LedgerApplyResult {
  readonly applied: number;
  readonly duplicates: number;
  readonly withheld: number;
  /** History the sender skipped. Nothing after a gap is accepted. */
  readonly gaps: readonly LedgerGap[];
  readonly divergences: readonly LedgerDivergence[];
  readonly rejected: readonly { readonly replica: string; readonly seq: number; readonly reason: string }[];
  /** Events whose clock is implausibly far ahead of this computer. They are kept. */
  readonly skewed: number;
  readonly vector: LedgerVector;
}

const defaultPageEvents = 500;
const defaultPageBytes = 1024 * 1024;
export const maxPageEvents = 2_000;

type LogItem =
  | { readonly first: number; readonly event: LedgerEvent }
  | { readonly first: number; readonly range: LedgerWithheldRange };

/** Read what a replica is missing. A page always makes progress, however large one event is. */
export async function readPage(ledger: Ledger, options: ReadPageOptions): Promise<LedgerSyncPage> {
  const { store } = ledger;
  const maxEvents = Math.min(Math.max(1, options.maxEvents ?? defaultPageEvents), maxPageEvents);
  const maxBytes = Math.max(1, options.maxBytes ?? defaultPageBytes);
  const head = await store.vector();
  const events: LedgerEvent[] = [];
  const withheld: LedgerWithheldRange[] = [];
  const blobs = new Map<string, string>();
  let bytes = 0;
  let more = false;
  for (const [replica, last] of Object.entries(head)) {
    if (options.replicas && !options.replicas.includes(replica)) continue;
    const since = options.since[replica] ?? 0;
    if (since >= last) continue;
    const ranges = (await store.withheld(replica)).filter((range) => range.last > since);
    let next = since + 1;
    const skip = (): void => {
      for (let range = withheldAt(ranges, replica, next); range; range = withheldAt(ranges, replica, next)) {
        withheld.push({ ...range, first: next });
        next = range.last + 1;
      }
    };
    skip();
    while (next <= last && !more) {
      const batch = await store.events(replica, next - 1, Math.min(200, maxEvents - events.length + 1));
      if (batch.length === 0) throw new LedgerError("integrity-baseline-invalid", `${replica}:${next} is missing from this Ledger`, { replica, seq: next });
      for (const event of batch) {
        skip();
        if (event.seq !== next) throw new LedgerError("integrity-baseline-invalid", `${replica}:${next} is missing from this Ledger`, { replica, seq: next });
        const added = new Map<string, string>();
        for (const hash of eventBlobs(event.body)) {
          const data = blobs.has(hash) ? undefined : await store.blob(hash);
          if (data) added.set(hash, Buffer.from(data).toString("base64"));
        }
        const size = JSON.stringify(event).length + [...added.values()].reduce((sum, data) => sum + data.length, 0);
        if (events.length > 0 && (events.length >= maxEvents || bytes + size > maxBytes)) {
          more = true;
          break;
        }
        events.push(event);
        for (const [hash, data] of added) blobs.set(hash, data);
        bytes += size;
        next += 1;
      }
      skip();
    }
    if (more) break;
  }
  return {
    protocol: ledgerSyncProtocol,
    ledger: ledger.id,
    events,
    withheld,
    blobs: [...blobs].map(([hash, data]) => ({ hash, data })),
    head,
    more,
  };
}

export interface ApplyPageOptions {
  /** Accept events written by these replicas only, such as those a client owns. */
  readonly replicas?: readonly string[];
  /** Accept a page from a Ledger with another id, to join two histories. */
  readonly anyLedger?: boolean;
}

/**
 * Store a page. Applying a page twice changes nothing, a replica's events are
 * accepted only in unbroken order, and content that arrives for something
 * already erased is dropped while its place in the log is kept.
 */
export async function applyPage(ledger: Ledger, page: LedgerSyncPage, options: ApplyPageOptions = {}): Promise<LedgerApplyResult> {
  checkPage(ledger, page, options);
  return ledger.exclusive(async () => {
    const { store } = ledger;
    const vector: Record<string, number> = { ...(await store.vector()) };
    const accepted: LedgerEvent[] = [];
    const withhold: LedgerWithheldRange[] = [];
    const removed = new Map<string, LedgerEvent>();
    const gaps: LedgerGap[] = [];
    const divergences: LedgerDivergence[] = [];
    const rejected: { replica: string; seq: number; reason: string }[] = [];
    let duplicates = 0;
    let skewed = 0;

    // Erasures in this page also apply to the events that arrive with it.
    const incoming = page.events.flatMap((raw) => {
      try {
        return [parseEvent(raw)];
      } catch (error) {
        const { replica = "unknown", seq = 0 } = (raw ?? {}) as Partial<LedgerEvent>;
        rejected.push({ replica: String(replica), seq: Number(seq), reason: error instanceof Error ? error.message : String(error) });
        return [];
      }
    });
    const erased = new Set<string>();
    const newErasures = incoming.filter((event) => event.body.kind === "erasure" && event.seq > (vector[event.replica] ?? 0));
    const filter = await erasureFilterWith(ledger, newErasures);

    for (const [replica, items] of itemsByReplica(incoming, page.withheld.map(parseWithheldRange))) {
      if (options.replicas && !options.replicas.includes(replica)) {
        rejected.push({ replica, seq: items[0]?.first ?? 0, reason: "This client may not write for that replica" });
        continue;
      }
      const start = vector[replica] ?? 0;
      let next = start + 1;
      let previous = start > 0 ? (await store.event(replica, start))?.hash : undefined;
      const blocked = Math.min(...rejected.filter((item) => item.replica === replica).map((item) => item.seq));
      for (const item of items) {
        if (item.first >= blocked) break;
        if ("range" in item) {
          const { range } = item;
          if (range.reason === "erased" && range.first < next) {
            for (const event of await store.events(replica, range.first - 1, range.last - range.first + 1)) {
              if (event.seq <= Math.min(range.last, start)) removed.set(eventId(event), event);
            }
          }
          if (range.last < next) continue;
          if (range.first > next) {
            gaps.push({ replica, expected: next, received: range.first });
            break;
          }
          withhold.push({ ...range, first: next });
          next = range.last + 1;
          previous = undefined;
          continue;
        }
        const { event } = item;
        if (event.seq < next) {
          const known = await store.event(replica, event.seq);
          if (known && known.hash !== event.hash) {
            divergences.push({ replica, seq: event.seq });
            break;
          }
          duplicates += 1;
          continue;
        }
        if (event.seq > next) {
          gaps.push({ replica, expected: next, received: event.seq });
          break;
        }
        if (previous && event.prev && previous !== event.prev) {
          divergences.push({ replica, seq: next - 1 });
          break;
        }
        previous = event.hash;
        if (!ledger.observe(event)) skewed += 1;
        if (filter.matches(event)) {
          withhold.push({ replica, first: next, last: next, reason: "erased" });
          if (event.body.kind === "receipt" || event.body.kind === "knowledge") erased.add(event.body.record);
        } else {
          accepted.push(event);
        }
        next += 1;
      }
      vector[replica] = next - 1;
    }

    if (newErasures.some((event) => accepted.includes(event))) {
      const stored = await ledger.collect(filter);
      for (const event of stored.events) removed.set(eventId(event), event);
      for (const id of stored.records) erased.add(id);
    }
    // Once one revision of a record is erased, its other revisions go too.
    const kept: LedgerEvent[] = [];
    for (const id of erased) for (const event of await store.about(id)) removed.set(eventId(event), event);
    for (const event of accepted) {
      const { body } = event;
      const subject = body.kind === "receipt" || body.kind === "knowledge" || body.kind === "number" ? body.record : body.kind === "assessment" ? body.assessment.target : "";
      if (erased.has(subject)) withhold.push({ replica: event.replica, first: event.seq, last: event.seq, reason: "erased" });
      else kept.push(event);
    }
    withhold.push(...[...removed.values()].map(({ replica, seq }) => ({ replica, first: seq, last: seq, reason: "erased" as const })));

    if (kept.length > 0 || withhold.length > 0) {
      const wanted = new Set(kept.flatMap((event) => eventBlobs(event.body)));
      const newlyErased = [...erased].filter((id) => !ledger.erasures.records.has(id));
      if (newlyErased.length > 0) for (const id of newlyErased) filter.records.add(id);
      await ledger.commitBatch(
        {
          expect: await expected(ledger, vector),
          events: kept,
          withhold,
          blobs: clockedBlobs(readBlobs(page, wanted), kept),
          meta: {
            clock: ledger.clockText,
            ...(await numberCounters(ledger, kept)),
            ...(newlyErased.length > 0 ? { "erased-records": JSON.stringify([...filter.records].sort()) } : {}),
          },
        },
        [...removed.values()],
      );
      for (const id of newlyErased) ledger.erasures.records.add(id);
      if (removed.size > 0) await store.compact();
      if (ledger.numbering) await numberNewRecords(ledger, kept);
    }
    return {
      applied: kept.length,
      duplicates,
      withheld: withhold.reduce((sum, range) => sum + range.last - range.first + 1, 0),
      gaps,
      divergences,
      rejected,
      skewed,
      vector: await store.vector(),
    };
  });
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
  if (page.events.length > maxPageEvents || page.withheld.length > 20_000 || page.blobs.length > 20_000) {
    throw new LedgerError("resource-limit-exceeded", `A Ledger sync page may hold at most ${maxPageEvents} events`);
  }
}

async function erasureFilterWith(ledger: Ledger, events: readonly LedgerEvent[]): Promise<ErasureFilter> {
  const filter = new ErasureFilter();
  for (const event of [...(await ledger.store.about("erasure")), ...events]) {
    if (event.body.kind === "erasure") filter.add(event.body.erasure);
  }
  for (const id of ledger.erasures.records) filter.records.add(id);
  return filter;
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

/** The stored heads this batch was computed against. */
async function expected(ledger: Ledger, vector: LedgerVector): Promise<LedgerVector> {
  const stored = await ledger.store.vector();
  return Object.fromEntries(Object.keys(vector).map((replica) => [replica, stored[replica] ?? 0]));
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

/** Keep local numbering ahead of numbers assigned elsewhere. */
async function numberCounters(ledger: Ledger, events: readonly LedgerEvent[]): Promise<Record<string, string>> {
  const counters: Record<string, string> = {};
  for (const event of events) {
    if (event.body.kind !== "number") continue;
    const key = `last-number:${event.body.record.startsWith("rcp_") ? "receipt" : "knowledge"}`;
    const current = Number(counters[key] ?? (await ledger.store.meta(key)) ?? 0);
    if (event.body.number > current) counters[key] = String(event.body.number);
  }
  return counters;
}

async function numberNewRecords(ledger: Ledger, events: readonly LedgerEvent[]): Promise<void> {
  const bodies: { readonly body: LedgerEvent["body"] }[] = [];
  const counters = await ledger.assignNumbers(events.map((event) => event.body), (input) => bodies.push(input));
  if (bodies.length === 0) return;
  await ledger.write(bodies);
  await ledger.store.commit({ meta: counters });
}

/** A short text form of a vector that a client can store and send back. */
export function encodeCheckpoint(vector: LedgerVector): string {
  return Buffer.from(canonicalJson(vector)).toString("base64url");
}

export function decodeCheckpoint(checkpoint: string): LedgerVector {
  try {
    const value = JSON.parse(Buffer.from(checkpoint, "base64url").toString("utf8")) as unknown;
    const valid =
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.entries(value).every(([replica, seq]) => /^rep_[0-9a-z]{26}$/.test(replica) && Number.isSafeInteger(seq) && (seq as number) >= 0);
    if (valid) return value as LedgerVector;
  } catch {
    // Reported below.
  }
  throw new LedgerError("invalid-argument", "Invalid Ledger checkpoint");
}
