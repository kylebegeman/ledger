import { gunzipSync, gzipSync } from "node:zlib";
import { LedgerError } from "../machine.js";
import {
  applyPage,
  readPage,
  type LedgerApplyResult,
  type LedgerDivergence,
  type LedgerGap,
  type LedgerSyncPage,
  type ReadPageOptions,
} from "./exchange.js";
import { canonicalJson, sha256 } from "./identity.js";
import type { Ledger } from "./ledger.js";
import type { LedgerEvent, LedgerVector } from "./model.js";

/**
 * How a client reaches its host. The host application owns storage, sign-in,
 * and the network; Ledger owns what the messages mean.
 */
export interface LedgerSyncTransport {
  pull(request: LedgerPullRequest): Promise<LedgerSyncPage>;
  push(page: LedgerSyncPage): Promise<LedgerApplyResult>;
}

export interface LedgerPullRequest {
  readonly ledger: string;
  readonly since: LedgerVector;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

export interface LedgerSyncReport {
  readonly pulled: number;
  readonly pushed: number;
  readonly gaps: readonly LedgerGap[];
  readonly rejected: LedgerApplyResult["rejected"];
  /** Set when this replica's own history differed from the host's copy and was renumbered. */
  readonly renumbered?: { readonly from: string; readonly to: string; readonly events: number };
  /** What the host has confirmed. Retention uses it to keep unsent history. */
  readonly acknowledged: LedgerVector;
}

export interface SyncOptions {
  readonly signal?: AbortSignal;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

const maxRounds = 10_000;

/**
 * Bring this replica and its host level. It pulls before it pushes, so a
 * replica restored from a backup gets its own later events back instead of
 * reusing their numbers. Interrupting it at any point is safe.
 */
export async function syncLedger(ledger: Ledger, transport: LedgerSyncTransport, options: SyncOptions = {}): Promise<LedgerSyncReport> {
  let renumbered: LedgerSyncReport["renumbered"];
  let pulled = 0;
  let pushed = 0;
  const gaps: LedgerGap[] = [];
  const rejected: LedgerApplyResult["rejected"][number][] = [];

  const pull = async (): Promise<LedgerVector> => {
    let head: LedgerVector = {};
    for (let round = 0; round < maxRounds; round += 1) {
      options.signal?.throwIfAborted();
      const since = await ledger.store.vector();
      const page = await transport.pull({ ledger: ledger.id, since, maxEvents: options.maxEvents, maxBytes: options.maxBytes });
      const result = await applyPage(ledger, page);
      pulled += result.applied;
      const divergence = result.divergences.find((item) => item.replica === ledger.replica);
      if (divergence) throw new DivergedError(divergence);
      gaps.push(...result.gaps);
      rejected.push(...result.rejected);
      head = page.head;
      if (!page.more || (result.applied === 0 && result.withheld === 0)) break;
    }
    return head;
  };

  const push = async (known: LedgerVector): Promise<LedgerVector> => {
    let acknowledged = known;
    const replicas = await ledger.ownedReplicas();
    const sent = (vector: LedgerVector): number => replicas.reduce((sum, replica) => sum + (vector[replica] ?? 0), 0);
    for (let round = 0; round < maxRounds; round += 1) {
      options.signal?.throwIfAborted();
      const page = await readPage(ledger, {
        since: acknowledged,
        replicas,
        maxEvents: options.maxEvents,
        maxBytes: options.maxBytes,
      });
      if (page.events.length === 0 && page.withheld.length === 0) break;
      const result = await transport.push(page);
      const divergence = result.divergences.find((item) => item.replica === ledger.replica);
      if (divergence) throw new DivergedError(divergence);
      pushed += result.applied;
      gaps.push(...result.gaps);
      rejected.push(...result.rejected);
      const before = sent(acknowledged);
      acknowledged = result.vector;
      // The host accepted nothing new, so sending the same page again cannot help.
      if (sent(acknowledged) <= before) break;
      if (!page.more) break;
    }
    return acknowledged;
  };

  let acknowledged: LedgerVector;
  try {
    acknowledged = await push(await pull());
  } catch (error) {
    if (!(error instanceof DivergedError)) throw error;
    renumbered = await renumber(ledger, await findDivergence(ledger, transport, error.divergence.seq));
    acknowledged = await push(await pull());
  }
  return { pulled, pushed, gaps, rejected, acknowledged, ...(renumbered ? { renumbered } : {}) };
}

class DivergedError extends Error {
  constructor(readonly divergence: LedgerDivergence) {
    super(`This replica's history differs from its host's copy at ${divergence.seq}`);
  }
}

/**
 * Two copies of one replica (a cloned disk, a restored backup) can write
 * different events under the same number. A binary search finds the first
 * number they disagree on, at or before one known to differ.
 */
async function findDivergence(ledger: Ledger, transport: LedgerSyncTransport, differs: number): Promise<number> {
  const matches = async (seq: number): Promise<boolean> => {
    const own = await ledger.store.event(ledger.replica, seq);
    if (!own) return true;
    const since: Record<string, number> = { ...(await ledger.store.vector()), [ledger.replica]: seq - 1 };
    const page = await transport.pull({ ledger: ledger.id, since, maxEvents: 1 });
    const theirs = page.events.find((event) => event.replica === ledger.replica && event.seq === seq);
    return !theirs || theirs.hash === own.hash;
  };
  let low = 1;
  let high = differs;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await matches(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

async function renumber(ledger: Ledger, from: number): Promise<NonNullable<LedgerSyncReport["renumbered"]>> {
  return ledger.exclusive(async () => {
    const previous = ledger.replica;
    const events: LedgerEvent[] = [];
    for (let after = from - 1; ; ) {
      const page = await ledger.store.events(previous, after, 500);
      const last = page.at(-1);
      if (!last) break;
      events.push(...page);
      after = last.seq;
    }
    await ledger.restartReplica(from, events);
    return { from: previous, to: ledger.replica, events: events.length };
  });
}

export interface LedgerSyncHost {
  pull(request: LedgerPullRequest): Promise<LedgerSyncPage>;
  /** `replicas` are the ones the signed-in client may write for. */
  push(page: LedgerSyncPage, client: { readonly replicas: readonly string[] }): Promise<LedgerApplyResult>;
}

/** The host side of `LedgerSyncTransport`, for an application that serves a Ledger to its clients. */
export function createSyncHost(ledger: Ledger): LedgerSyncHost {
  return {
    async pull(request) {
      if (request.ledger !== ledger.id) {
        throw new LedgerError("sync-incompatible", `This host holds ${ledger.id}, not ${String(request.ledger)}`);
      }
      return readPage(ledger, request);
    },
    push: (page, client) => applyPage(ledger, page, { replicas: client.replicas }),
  };
}

/** A transport to a Ledger in the same process, for tools that sync two local stores. */
export function localTransport(host: Ledger): LedgerSyncTransport {
  return {
    pull: (request) => readPage(host, request),
    push: (page) => applyPage(host, page),
  };
}

/** Copy another history into this one, for example when a local project joins a shared one. */
export async function joinLedger(target: Ledger, source: Ledger): Promise<number> {
  await target.own(await source.ownedReplicas());
  let applied = 0;
  for (;;) {
    const page = await readPage(source, { since: await target.store.vector() });
    const result = await applyPage(target, page, { anyLedger: true });
    applied += result.applied;
    if (!page.more || (result.applied === 0 && result.withheld === 0)) return applied;
  }
}

const bundleFormat = "ledger-bundle";
const maxBundleBytes = 1024 * 1024 * 1024;

export interface LedgerBundleSummary {
  readonly ledger: string;
  readonly pages: number;
  readonly events: number;
}

/** A complete, self-checking copy of a history as compressed JSON lines. */
export async function exportBundle(ledger: Ledger, options: Pick<ReadPageOptions, "since"> = { since: {} }): Promise<Uint8Array> {
  const lines = [canonicalJson({ format: bundleFormat, version: 1, ledger: ledger.id })];
  const since: Record<string, number> = { ...options.since };
  for (;;) {
    const page = await readPage(ledger, { since });
    if (page.events.length === 0 && page.withheld.length === 0) break;
    lines.push(canonicalJson(page));
    for (const event of page.events) since[event.replica] = Math.max(since[event.replica] ?? 0, event.seq);
    for (const range of page.withheld) since[range.replica] = Math.max(since[range.replica] ?? 0, range.last);
    if (!page.more) break;
  }
  const content = `${lines.join("\n")}\n`;
  return gzipSync(`${content}${canonicalJson({ pages: lines.length - 1, digest: sha256(content) })}\n`);
}

/** Read a bundle into a Ledger. The whole file is checked before anything is stored. */
export async function importBundle(ledger: Ledger, bundle: Uint8Array, options: { readonly anyLedger?: boolean } = {}): Promise<LedgerBundleSummary> {
  let text: string;
  try {
    text = gunzipSync(bundle, { maxOutputLength: maxBundleBytes }).toString("utf8");
  } catch (error) {
    throw new LedgerError("invalid-argument", "Not a Ledger bundle, or a damaged one", undefined, { cause: error });
  }
  const { header, pages } = parseBundle(text);
  let events = 0;
  for (const page of pages) {
    const result = await applyPage(ledger, page, options);
    const problem = result.rejected[0]?.reason ?? (result.divergences[0] ? "it holds different events under the same numbers" : result.gaps[0] ? "it starts later than this Ledger ends" : undefined);
    if (problem) throw new LedgerError("history-diverged", `Could not read the bundle: ${problem}`);
    events += result.applied;
  }
  return { ledger: header.ledger, pages: pages.length, events };
}

function parseBundle(text: string): { readonly header: { readonly ledger: string }; readonly pages: readonly LedgerSyncPage[] } {
  const lines = text.split("\n").filter(Boolean);
  const invalid = (reason: string): LedgerError => new LedgerError("invalid-argument", `Not a readable Ledger bundle: ${reason}`);
  try {
    const header = JSON.parse(lines[0] ?? "") as { format?: unknown; version?: unknown; ledger?: unknown };
    if (header.format !== bundleFormat || header.version !== 1 || typeof header.ledger !== "string") throw invalid("unknown format");
    const trailer = JSON.parse(lines.at(-1) ?? "") as { pages?: unknown; digest?: unknown };
    const content = `${lines.slice(0, -1).join("\n")}\n`;
    if (trailer.digest !== sha256(content) || trailer.pages !== lines.length - 2) throw invalid("it is incomplete or changed");
    return { header: { ledger: header.ledger }, pages: lines.slice(1, -1).map((line) => JSON.parse(line) as LedgerSyncPage) };
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw invalid("it is incomplete or changed");
  }
}
