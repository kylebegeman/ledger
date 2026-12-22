import { LedgerError } from "../machine.js";
import { compareText, sha256 } from "./identity.js";
import { ErasureFilter, erasedDescendants } from "./indexing.js";
import type { Ledger } from "./ledger.js";
import { isEventId, type LedgerEvent } from "./model.js";
import { isUnderstood, maxBlobBytes, parseEvent } from "./schema.js";
import {
  addId,
  addSums,
  childName,
  clockedBlobs,
  dayPart,
  emptySum,
  eventBlobs,
  eventParents,
  isExpirable,
  sumText,
  type LedgerEntry,
  type LedgerEntryState,
  type LedgerStore,
  type LedgerSum,
} from "./store.js";

export const ledgerSyncProtocol = 1 as const;

/** Part of a history, up to a size limit. */
export interface LedgerSyncPage {
  readonly protocol: typeof ledgerSyncProtocol;
  readonly ledger: string;
  readonly events: readonly LedgerEvent[];
  /** Ids of events that were erased. */
  readonly erased: readonly string[];
  /** Patches and output the events refer to, base64 encoded. */
  readonly blobs: readonly { readonly hash: string; readonly data: string }[];
}

/** A page with where it ends, for a reader that will ask for the next one. */
export interface LedgerSyncSlice extends LedgerSyncPage {
  /** The position in the sender's history to continue from. */
  readonly next: number;
  readonly more: boolean;
}

export interface ReadPageOptions {
  /** Read what arrived after this position. */
  readonly after?: number;
  /** Leave out activity recorded before this clock, which the reader would not keep. */
  readonly horizon?: string;
  /** Leave out entries the reader is known to have, in the state it has them. */
  readonly skip?: ReadonlyMap<string, LedgerEntryState>;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

export interface LedgerRejection {
  /** The event that was not accepted. */
  readonly event: string;
  readonly reason: string;
}

export interface LedgerApplyResult {
  readonly applied: number;
  readonly duplicates: number;
  /** Events that lost their content, or arrived after they were erased. */
  readonly erased: number;
  /** Activity older than what this copy keeps. */
  readonly expired: number;
  /** Events that were not accepted. The others on the page were. */
  readonly rejected: readonly LedgerRejection[];
  /** Events whose clock is implausibly far ahead of this computer. They are kept. */
  readonly skewed: number;
  /** Where this history ended before the page was stored. */
  readonly from: number;
  /** Where it ended after. Absent when the page also changed something its sender does not know of. */
  readonly to?: number;
}

const defaultPageEvents = 500;
/** One event with its patches always fits in this. */
const defaultPageBytes = 1024 * 1024;
const largestPageBytes = 8 * 1024 * 1024;
export const maxPageEvents = 2_000;

/** Read what arrived after a position. A page always makes progress, however large one event is. */
export function readPage(ledger: Ledger, options: ReadPageOptions = {}): Promise<LedgerSyncSlice> {
  return ledger.transact(() =>
    ledger.consistent(async () => {
      const page = new PageBuilder(ledger, options);
      let next = options.after ?? 0;
      for (;;) {
        const entries = await ledger.store.entries(next, 200);
        for (const entry of entries) {
          if (!(await page.add(entry))) return page.done(next, true);
          next = entry.position;
        }
        if (entries.length < 200) return page.done(next, false);
      }
    }),
  );
}

/** Read particular entries. `next` counts how many of the ids were dealt with. */
export function readEntries(ledger: Ledger, ids: readonly string[], options: Omit<ReadPageOptions, "after"> = {}): Promise<LedgerSyncSlice> {
  return ledger.transact(() =>
    ledger.consistent(async () => {
      const page = new PageBuilder(ledger, options);
      const known = await ledger.store.known(ids);
      for (const [index, id] of ids.entries()) {
        const state = known.get(id);
        if (!state) continue;
        const event = state === "held" ? await ledger.store.event(id) : undefined;
        if (!(await page.add({ position: 0, id, ...(event ? { event } : {}) }))) return page.done(index, true);
      }
      return page.done(ids.length, false);
    }),
  );
}

class PageBuilder {
  private readonly events: LedgerEvent[] = [];
  private readonly erased: string[] = [];
  private readonly blobs = new Map<string, string>();
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private bytes = 0;

  constructor(
    private readonly ledger: Ledger,
    private readonly options: ReadPageOptions,
  ) {
    // Limits can come from another computer, and a page is held in memory.
    const within = (value: number | undefined, usual: number, most: number): number => (Number.isFinite(value) ? Math.min(Math.max(1, value as number), most) : usual);
    this.maxEvents = within(options.maxEvents, defaultPageEvents, maxPageEvents);
    this.maxBytes = within(options.maxBytes, defaultPageBytes, largestPageBytes);
  }

  /** Add an entry, or leave it out if the reader has no use for it. False when it has to wait for the next page. */
  async add({ id, event }: LedgerEntry): Promise<boolean> {
    if (this.options.skip?.get(id) === (event ? "held" : "erased") || (event && isExpirable(event.body) && event.clock < (this.options.horizon ?? ""))) return true;
    const added = new Map<string, string>();
    for (const hash of event ? eventBlobs(event.body) : []) {
      const data = this.blobs.has(hash) ? undefined : await this.ledger.store.blob(hash);
      if (data) added.set(hash, Buffer.from(data).toString("base64"));
    }
    const size = event ? JSON.stringify(event).length + [...added.values()].reduce((sum, data) => sum + data.length, 0) : id.length + 3;
    const count = this.events.length + this.erased.length;
    if (count > 0 && (count >= this.maxEvents || this.bytes + size > this.maxBytes)) return false;
    if (event) this.events.push(event);
    else this.erased.push(id);
    for (const [hash, data] of added) this.blobs.set(hash, data);
    this.bytes += size;
    return true;
  }

  done(next: number, more: boolean): LedgerSyncSlice {
    return {
      protocol: ledgerSyncProtocol,
      ledger: this.ledger.id,
      events: this.events,
      erased: this.erased,
      blobs: [...this.blobs].map(([hash, data]) => ({ hash, data })),
      next,
      more,
    };
  }
}

export interface ApplyPageOptions {
  /**
   * Whether the sender may erase history. Others can only add to it: an id is
   * a hash of its event, so nobody can change one that is there.
   */
  readonly erasures?: boolean;
  /** Accept a page from a Ledger with another id, to join two histories. */
  readonly anyLedger?: boolean;
  /** @internal Stored with the page, such as how far the reader got. */
  readonly meta?: Readonly<Record<string, string>>;
}

/**
 * Store a page. Applying one twice changes nothing, the order of pages does not
 * matter, and an event that cannot be accepted does not hold up the others.
 */
export async function applyPage(ledger: Ledger, page: LedgerSyncPage, options: ApplyPageOptions = {}): Promise<LedgerApplyResult> {
  checkPage(ledger, page, options);
  const events = new Map<string, LedgerEvent>();
  const erased = new Set<string>();
  const refused: LedgerRejection[] = [];
  const refuse = (id: unknown, reason: string): void => void refused.push({ event: typeof id === "string" ? id.slice(0, 40) : "unknown", reason });
  for (const raw of page.events) {
    try {
      const event = parseEvent(raw);
      if (event.body.kind === "erasure" && options.erasures === false) refuse(event.id, "This client may not erase history");
      else events.set(event.id, event);
    } catch (error) {
      refuse((raw as Partial<LedgerEvent> | null)?.id, error instanceof Error ? error.message : String(error));
    }
  }
  for (const id of page.erased) {
    if (typeof id === "string" && isEventId(id)) erased.add(id);
    else refuse(id, "Not an event id");
  }
  const result = await ledger.transact(() => store(ledger, page, events, erased, refused, options));
  await ledger.transact(() => ledger.clearRemoved());
  return result;
}

async function store(
  ledger: Ledger,
  page: LedgerSyncPage,
  events: ReadonlyMap<string, LedgerEvent>,
  erasedThere: ReadonlySet<string>,
  refused: readonly LedgerRejection[],
  options: ApplyPageOptions,
): Promise<LedgerApplyResult> {
  const { store } = ledger;
  const rejected = [...refused];
  const from = await store.last();
  const horizon = await ledger.horizon();
  const known = await store.known([...events.keys(), ...erasedThere]);
  const arriving: LedgerEvent[] = [];
  let duplicates = 0;
  let expired = 0;
  let skewed = 0;
  for (const event of events.values()) {
    if (known.has(event.id)) duplicates += 1;
    else if (isExpirable(event.body) && event.clock < horizon) expired += 1;
    else arriving.push(event);
  }
  const gone = new Set<string>();
  for (const id of erasedThere) {
    if (known.get(id) === "erased") continue;
    if (options.erasures !== false) gone.add(id);
    // Someone who may not erase cannot do it by saying an event is gone already. If it is not here either, that says nothing.
    else if (known.has(id) || events.has(id)) rejected.push({ event: id, reason: "This client may not erase history" });
  }

  const { removed, refusedContent } = await erasedBy(ledger, arriving, gone);
  const kept = arriving.filter((event) => !refusedContent.has(event.id));
  if (options.erasures === false && removed.size > 0) {
    // Remembering one of these as erased would take the stored revisions written from it along.
    for (const id of await parentsOfStored(store, arriving, refusedContent)) {
      refusedContent.delete(id);
      rejected.push({ event: id, reason: "This client may not erase history" });
    }
    removed.clear();
  }
  const erase = new Set([...gone, ...removed.keys(), ...refusedContent]);
  for (const event of kept) if (!ledger.observe(event)) skewed += 1;
  const wanted = new Set(kept.flatMap((event) => eventBlobs(event.body)));
  const { meta } = options;
  if (kept.length + erase.size > 0) {
    await ledger.putEvents(
      {
        events: kept,
        erase: [...erase],
        blobs: clockedBlobs(readBlobs(page, wanted), kept),
        meta: { ...meta, ...(await ledger.numberCounters(kept)), clock: ledger.clockText },
      },
      [...removed.values()],
    );
  } else if (meta && Object.keys(meta).length > 0) {
    await ledger.commit({ meta });
  }
  // The sender knows everything stored here, unless some of it was erased on the way.
  const expected = [...erase].every((id) => gone.has(id));
  return { applied: kept.length, duplicates, erased: erase.size, expired, rejected, skewed, from, ...(expected ? { to: await store.last() } : {}) };
}

/**
 * What loses its content: whatever an erasure selects, here or arriving, and
 * the revisions written from anything erased, which can repeat its words.
 */
async function erasedBy(
  ledger: Ledger,
  arriving: readonly LedgerEvent[],
  gone: ReadonlySet<string>,
): Promise<{ readonly removed: Map<string, LedgerEvent>; readonly refusedContent: Set<string> }> {
  const { store } = ledger;
  const removed = new Map<string, LedgerEvent>();
  const refusedContent = new Set<string>();
  const erasures = arriving.flatMap(({ body }) => (body.kind === "erasure" && isUnderstood(body) ? [body.erasure] : []));
  let filter = ledger.erasures;
  if (erasures.length > 0) {
    filter = new ErasureFilter();
    for (const { body } of await store.named("erasure")) if (body.kind === "erasure") filter.add(body.erasure);
    for (const erasure of erasures) filter.add(erasure);
    for (const event of await ledger.collect(filter)) removed.set(event.id, event);
  }
  for (const id of gone) {
    const event = await store.event(id);
    if (event) removed.set(id, event);
  }
  const parents = await store.known(arriving.flatMap((event) => eventParents(event.body)));
  const isGone = (id: string): boolean => gone.has(id) || parents.get(id) === "erased";
  for (const event of arriving) {
    if (filter.matches(event) || gone.has(event.id) || eventParents(event.body).some(isGone)) refusedContent.add(event.id);
  }
  const incoming = new Set(arriving.map((event) => event.id));
  for (const [id, event] of await erasedDescendants(store, [...removed.keys(), ...refusedContent, ...gone], arriving)) {
    if (incoming.has(id)) refusedContent.add(id);
    else removed.set(id, event);
  }
  return { removed, refusedContent };
}

/** Which of the refused events a stored revision was written from, directly or through others that arrive with it. */
async function parentsOfStored(store: LedgerStore, arriving: readonly LedgerEvent[], refused: ReadonlySet<string>): Promise<ReadonlySet<string>> {
  const parents = new Map(arriving.map((event) => [event.id, eventParents(event.body)]));
  const found = new Set<string>();
  const queue: string[] = [];
  for (const id of refused) if ((await store.named(childName(id), 1)).length > 0) queue.push(id);
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (found.has(id)) continue;
    found.add(id);
    queue.push(...(parents.get(id) ?? []).filter((parent) => refused.has(parent)));
  }
  return found;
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
  if (![page.events, page.erased, page.blobs].every(Array.isArray)) {
    throw new LedgerError("invalid-argument", "Malformed Ledger sync page");
  }
  if (page.events.length + page.erased.length > maxPageEvents || page.blobs.length > maxPageEvents * 10) {
    throw new LedgerError("resource-limit-exceeded", `A Ledger sync page may hold at most ${maxPageEvents} events`);
  }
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

/**
 * What a history adds up to: what it holds, what it erased, and its activity
 * since a clock. Two copies with equal digests hold the same events, which is
 * how a sync knows it is done, and how it notices that either copy is not what
 * it was, whatever happened to it.
 */
export type LedgerDigest = string;

/** The later of two horizons. Only activity since then has to agree. */
export function laterHorizon(left: string, right: string): string {
  return left > right ? left : right;
}

/** Sums of every part, with activity counted from a clock on. */
export async function partSums(store: LedgerStore, horizon: string): Promise<ReadonlyMap<string, LedgerSum>> {
  const first = horizon ? dayPart(horizon) : "";
  const sums = new Map<string, LedgerSum>();
  for (const [part, sum] of await store.parts()) {
    if (!part.startsWith("d") || part > first) sums.set(part, sum);
    else if (part === first) sums.set(part, (await store.idsIn(part, { from: horizon })).reduce((total, id) => addId(total, id), emptySum));
  }
  return sums;
}

export function digestOf(parts: ReadonlyMap<string, LedgerSum>): LedgerDigest {
  const totals = new Map<string, LedgerSum>();
  for (const [part, sum] of parts) totals.set(part[0] as string, addSums(totals.get(part[0] as string) ?? emptySum, sum));
  return ["k", "x", "d"].map((kind) => sumText(totals.get(kind) ?? emptySum)).join("");
}

export interface LedgerPartList {
  readonly parts: Readonly<Record<string, readonly string[]>>;
  /** The last part looked at, when there are more. */
  readonly next?: string;
}

/** Most ids one answer lists, unless a single part holds more. */
const maxListedIds = 20_000;

/** List the ids in every part whose sum differs from the reader's. */
export async function differingParts(
  ledger: Ledger,
  options: { readonly horizon: string; readonly sums: Readonly<Record<string, string>>; readonly after?: string },
): Promise<LedgerPartList> {
  const own = await partSums(ledger.store, options.horizon);
  const names = [...new Set([...own.keys(), ...Object.keys(options.sums)])].sort(compareText).filter((part) => part > (options.after ?? ""));
  const parts: Record<string, readonly string[]> = {};
  let listed = 0;
  for (const part of names) {
    if (sumText(own.get(part) ?? emptySum) === (options.sums[part] ?? sumText(emptySum))) continue;
    const ids = await ledger.store.idsIn(part, part.startsWith("d") ? { from: options.horizon } : {});
    if (listed > 0 && listed + ids.length > maxListedIds) return { parts, next: Object.keys(parts).sort(compareText).at(-1) as string };
    parts[part] = ids;
    listed += ids.length;
  }
  return { parts };
}
