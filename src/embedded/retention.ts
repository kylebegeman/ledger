import { clockAt } from "./identity.js";
import { yieldToHost } from "./indexing.js";
import { horizonKey, type Ledger } from "./ledger.js";
import type { LedgerEvent } from "./model.js";
import { dayPart } from "./store.js";
import { currentPeer } from "./synchronize.js";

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
  /**
   * This Ledger has a host, even if it never reached one. Nothing the host has
   * not received is removed. Once a sync succeeded this is always the case.
   */
  readonly keepUnsent?: boolean;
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
    await ledger.finishScrub();
    const now = ledger.now();
    const bytesBefore = (await store.stats()).bytes;
    const held = await unsentFrom(ledger, options.keepUnsent === true);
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
      expiredActivity += await expireActivity(ledger, clockAt(now - Math.max(0, options.activityDays) * day), held);
    }

    let { bytes } = await store.stats();
    if (options.maxBytes !== undefined && bytes > options.maxBytes) {
      let excess = bytes - options.maxBytes;
      const drop: string[] = [];
      for (const blob of await removable()) {
        if (excess <= 0) break;
        drop.push(blob.hash);
        excess -= blob.bytes;
      }
      if (drop.length > 0) await ledger.commit({ dropBlobs: drop });
      droppedDetail += drop.length;
      ({ bytes } = await store.stats());
      while (bytes > options.maxBytes) {
        const expired = await expireActivity(ledger, `${clockAt(now)}~`, held, pageSize);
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

/** Earliest clock of the events the host does not have, or undefined when nothing has to wait for one. */
async function unsentFrom(ledger: Ledger, hasHost: boolean): Promise<string | undefined> {
  const peer = await currentPeer(ledger);
  if (!peer) return hasHost ? "" : undefined;
  let first: string | undefined;
  const wait = (event: LedgerEvent | undefined): void => {
    if (event && (first === undefined || event.clock < first)) first = event.clock;
  };
  // The host has what was sent to it, except what it refused.
  for (const { event } of peer.rest?.rejected ?? []) wait(await ledger.store.event(event));
  for (let after = peer.sent; ; ) {
    const entries = await ledger.store.entries(after, pageSize);
    for (const { event } of entries) wait(event);
    const last = entries.at(-1);
    if (!last || entries.length < pageSize) return first;
    after = last.position;
  }
}

/**
 * Remove the oldest activity before a clock. This copy then remembers one
 * clock rather than each event, and takes nothing older from anyone.
 */
async function expireActivity(ledger: Ledger, before: string, held: string | undefined, limit = Infinity): Promise<number> {
  const { store } = ledger;
  const end = held !== undefined && held < before ? held : before;
  if ((await ledger.horizon()) >= end) return 0;
  let expired = 0;
  for (const part of (await store.parts()).keys()) {
    if (!part.startsWith("d") || part > dayPart(end)) continue;
    const ids = await store.idsIn(part, { before: end });
    for (let start = 0; start < ids.length; start += pageSize) {
      const chosen = ids.slice(start, Math.min(start + pageSize, ids.length));
      const events = (await Promise.all(chosen.map((id) => store.event(id)))).filter((event): event is LedgerEvent => event !== undefined);
      // Everything up to the last one goes in the same commit, so the clock never promises more than is gone.
      const horizon = `${events.at(-1)?.clock ?? ""}~`;
      await ledger.putEvents({ events: [], drop: chosen, meta: { [horizonKey]: horizon } }, events);
      expired += chosen.length;
      if (expired >= limit) return expired;
      await yieldToHost();
    }
  }
  return expired;
}
