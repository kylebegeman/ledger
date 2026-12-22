import { clockAt, compareText } from "./identity.js";
import { eachEventOf, yieldToHost } from "./indexing.js";
import type { Ledger } from "./ledger.js";
import type { LedgerEvent, LedgerVector } from "./model.js";
import { isUnderstood } from "./schema.js";
import { withholdEvents } from "./store.js";

/** How long detail is kept. Receipts, knowledge, and judgments never expire. */
export interface LedgerRetention {
  /** Days to keep individual activity. */
  readonly activityDays?: number;
  /** Days to keep patches and command output. */
  readonly detailDays?: number;
  /** Storage limit. The oldest detail goes first, then the oldest activity. */
  readonly maxBytes?: number;
}

export interface MaintainOptions extends LedgerRetention {
  /** What the host holds, from the last sync. History it does not have is never removed. */
  readonly acknowledged?: LedgerVector;
}

export interface LedgerMaintenanceReport {
  readonly expiredActivity: number;
  readonly droppedDetail: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** Records alone, or history that is not synced yet, exceed the limit. */
  readonly overBudget: boolean;
}

const day = 86_400_000;
const pageSize = 500;

export async function maintainLedger(ledger: Ledger, options: MaintainOptions): Promise<LedgerMaintenanceReport> {
  return ledger.transact(async () => {
    const { store } = ledger;
    const now = ledger.now();
    const bytesBefore = (await store.stats()).bytes;
    const held = await unsentFrom(ledger, options.acknowledged);
    let droppedDetail = 0;
    let expiredActivity = 0;

    const removable = async (): Promise<readonly { readonly hash: string; readonly bytes: number; readonly clock: string }[]> =>
      (await store.blobs()).filter((blob) => !blob.referenced || held === undefined || blob.clock < held);

    if (options.detailDays !== undefined) {
      const cutoff = clockAt(now - options.detailDays * day);
      const old = (await removable()).filter((blob) => blob.clock < cutoff);
      if (old.length > 0) await ledger.commit({ dropBlobs: old.map((blob) => blob.hash) });
      droppedDetail += old.length;
    }
    if (options.activityDays !== undefined) {
      expiredActivity += await expireActivity(ledger, clockAt(now - options.activityDays * day), options.acknowledged, Infinity);
    }

    let { bytes } = await store.stats();
    if (options.maxBytes !== undefined && bytes > options.maxBytes) {
      const blobs = await removable();
      let excess = bytes - options.maxBytes;
      const drop: string[] = [];
      for (const blob of blobs) {
        if (excess <= 0) break;
        drop.push(blob.hash);
        excess -= blob.bytes;
      }
      if (drop.length > 0) await ledger.commit({ dropBlobs: drop });
      droppedDetail += drop.length;
      ({ bytes } = await store.stats());
      while (bytes > options.maxBytes) {
        const expired = await expireActivity(ledger, clockAt(now + day), options.acknowledged, pageSize);
        if (expired === 0) break;
        expiredActivity += expired;
        ({ bytes } = await store.stats());
      }
    }
    if (droppedDetail + expiredActivity > 0) await ledger.compact();
    const bytesAfter = (await store.stats()).bytes;
    return {
      expiredActivity,
      droppedDetail,
      bytesBefore,
      bytesAfter,
      overBudget: options.maxBytes !== undefined && bytesAfter > options.maxBytes,
    };
  });
}

/** Earliest clock of the events the host does not have. */
async function unsentFrom(ledger: Ledger, acknowledged: LedgerVector | undefined): Promise<string | undefined> {
  if (!acknowledged) return undefined;
  let first: string | undefined;
  for (const replica of Object.keys(await ledger.store.heads())) {
    // Clocks can go back within a log, once a computer's wrong clock was corrected.
    await eachEventOf(ledger.store, replica, acknowledged[replica] ?? 0, async (events) => {
      for (const { clock } of events) if (first === undefined || clock < first) first = clock;
    });
  }
  return first;
}

/** Remove the oldest activity before a clock. Gaps explain what is missing and releases divide the history, so both stay. */
async function expireActivity(ledger: Ledger, before: string, acknowledged: LedgerVector | undefined, limit: number): Promise<number> {
  const { store } = ledger;
  const candidates: LedgerEvent[] = [];
  for (const [replica, head] of Object.entries(await store.heads())) {
    const last = Math.min(head.seq, acknowledged ? (acknowledged[replica] ?? 0) : head.seq);
    let found = 0;
    for (let after = 0; after < last && found < limit; ) {
      const events = await store.events(replica, after, pageSize);
      const tail = events.at(-1);
      if (!tail) break;
      for (const event of events) {
        if (event.seq > last || event.clock >= before || found >= limit) continue;
        if (event.body.kind !== "activity" || !isUnderstood(event.body) || ["gap", "release"].includes(event.body.activity.type)) continue;
        candidates.push(event);
        found += 1;
      }
      after = tail.seq;
    }
  }
  const expired = candidates.sort((left, right) => compareText(left.clock, right.clock)).slice(0, limit === Infinity ? undefined : limit);
  for (let index = 0; index < expired.length; index += pageSize) {
    const events = expired.slice(index, index + pageSize);
    await ledger.putEvents({ events: [], withhold: withholdEvents(events, "expired") }, events);
    await yieldToHost();
  }
  return expired.length;
}
