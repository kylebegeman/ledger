import { gunzipSync, gzipSync } from "node:zlib";
import { LedgerError } from "../machine.js";
import {
  applyPage,
  parseHeads,
  readPage,
  type LedgerApplyResult,
  type LedgerDivergence,
  type LedgerGap,
  type LedgerRejection,
  type LedgerSyncPage,
} from "./exchange.js";
import { canonicalJson, sha256 } from "./identity.js";
import type { Ledger } from "./ledger.js";
import { shortHash, type LedgerHead, type LedgerHeads, type LedgerVector } from "./model.js";
import { rangeHash } from "./store.js";

/**
 * How a client reaches its host. The host application owns storage, sign-in,
 * and the network; Ledger owns what the messages mean.
 */
export interface LedgerSyncTransport {
  pull(request: LedgerPullRequest): Promise<LedgerSyncPage>;
  push(request: LedgerPushRequest): Promise<LedgerApplyResult>;
  /** Short hashes of one replica's events, to find where two copies part. */
  hashes(request: LedgerHashesRequest): Promise<readonly (string | null)[]>;
}

export interface LedgerPullRequest {
  readonly ledger: string;
  readonly since: LedgerHeads;
  readonly exclude?: readonly string[];
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

export interface LedgerPushRequest {
  readonly page: LedgerSyncPage;
  /** Tells a host restored from a backup where its own log stopped matching what it sent before. */
  readonly split?: LedgerSplit;
}

export interface LedgerSplit {
  readonly replica: string;
  /** The last event both copies share. */
  readonly after: LedgerHead;
}

export interface LedgerHashesRequest {
  readonly ledger: string;
  readonly replica: string;
  readonly seqs: readonly number[];
}

export interface LedgerSyncReport {
  readonly pulled: number;
  readonly pushed: number;
  /** Everything both sides hold is level. False when any of the lists below names something left out. */
  readonly complete: boolean;
  readonly gaps: readonly LedgerGap[];
  readonly rejected: readonly LedgerRejection[];
  /** Replicas whose copies differ and could not be reconciled. */
  readonly divergences: readonly LedgerDivergence[];
  /** Histories this replica had to continue under a new id, because another copy used the same numbers. */
  readonly renumbered: readonly { readonly replica: string; readonly events: number }[];
  /** Copies of other replicas' events that were replaced with the host's. */
  readonly replaced: readonly { readonly replica: string; readonly events: number }[];
  /** What the host holds of each replica. Retention uses it to keep unsent history. */
  readonly acknowledged: LedgerVector;
}

export interface SyncOptions {
  readonly signal?: AbortSignal;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

const maxRepairs = 20;
const maxProbes = 64;

/**
 * Bring this replica and its host level. Each side's position names the hash it
 * ends on, so copies that differ are found before anything is counted as sent.
 * It pulls before it pushes, so a replica restored from a backup gets its own
 * later events back instead of reusing their numbers. One replica that cannot
 * make progress does not hold up the others, and interrupting it is safe.
 */
export async function syncLedger(ledger: Ledger, transport: LedgerSyncTransport, options: SyncOptions = {}): Promise<LedgerSyncReport> {
  const session = new SyncSession(ledger, transport, options);
  const report = await session.run();
  await ledger.numberArrivals();
  return report;
}

class SyncSession {
  private pulled = 0;
  private pushed = 0;
  private readonly gaps: LedgerGap[] = [];
  private readonly rejected: LedgerRejection[] = [];
  private readonly divergences: LedgerDivergence[] = [];
  private readonly renumbered: { replica: string; events: number }[] = [];
  private readonly replaced: { replica: string; events: number }[] = [];
  /** Replicas that stopped, and are left out of the rest of this sync. */
  private readonly blocked = new Set<string>();
  private hostHeads: LedgerHeads = {};
  private hostOwned: readonly string[] = [];

  constructor(
    private readonly ledger: Ledger,
    private readonly transport: LedgerSyncTransport,
    private readonly options: SyncOptions,
  ) {}

  async run(): Promise<LedgerSyncReport> {
    for (let repairs = 0; ; repairs += 1) {
      const differing = await this.pull();
      if (differing.length === 0) differing.push(...(await this.push()));
      if (differing.length === 0) break;
      for (const divergence of new Map(differing.map((item) => [item.replica, item])).values()) {
        if (repairs < maxRepairs && (await this.repair(divergence))) continue;
        this.divergences.push(divergence);
        this.blocked.add(divergence.replica);
      }
    }
    const problems = this.gaps.length + this.rejected.length + this.divergences.length;
    return {
      pulled: this.pulled,
      pushed: this.pushed,
      complete: problems === 0,
      gaps: this.gaps,
      rejected: this.rejected,
      divergences: this.divergences,
      renumbered: this.renumbered,
      replaced: this.replaced,
      acknowledged: Object.fromEntries(
        Object.entries(this.hostHeads).flatMap(([replica, head]) =>
          this.divergences.some((item) => item.replica === replica) ? [] : [[replica, head.seq]],
        ),
      ),
    };
  }

  private async pull(): Promise<LedgerDivergence[]> {
    const { ledger, transport } = this;
    const { maxEvents, maxBytes } = this.options;
    const skipped = new Set(this.blocked);
    for (;;) {
      this.options.signal?.throwIfAborted();
      const since = await ledger.store.heads();
      const page = await transport.pull({ ledger: ledger.id, since, exclude: [...skipped], maxEvents, maxBytes });
      this.hostHeads = parseHeads(page.heads);
      this.hostOwned = Array.isArray(page.owned) ? page.owned : [];
      // Until copies agree, one event id means different events on each side. Another computer's
      // revision could then seem to follow the wrong parent, so nothing is stored before that is settled.
      const parted = [...page.divergences, ...(await this.compareHeads())].filter((item) => !skipped.has(item.replica));
      if (parted.length > 0) return parted;
      const result = await applyPage(ledger, page);
      this.pulled += result.applied;
      if (result.divergences.length > 0) return [...result.divergences];
      const stopped = this.stopped(result, skipped);
      if (!page.more) return [];
      if (result.applied + result.withheld + stopped === 0) {
        throw new LedgerError("sync-incompatible", "The host keeps sending pages that change nothing");
      }
    }
  }

  /** Find replicas that are further along here than on the host, but not from the same history. */
  private async compareHeads(): Promise<LedgerDivergence[]> {
    const differing: LedgerDivergence[] = [];
    for (const [replica, head] of Object.entries(await this.ledger.store.heads())) {
      const host = this.hostHeads[replica];
      if (!host || host.seq === 0 || host.seq > head.seq || this.blocked.has(replica)) continue;
      if ((await this.ledger.store.hashAt(replica, host.seq)) !== host.hash) differing.push({ replica, seq: host.seq });
    }
    return differing;
  }

  private async push(): Promise<LedgerDivergence[]> {
    const { ledger, transport } = this;
    const { maxEvents, maxBytes } = this.options;
    const skipped = new Set(this.blocked);
    for (;;) {
      this.options.signal?.throwIfAborted();
      const page = await readPage(ledger, { since: this.hostHeads, exclude: [...skipped], maxEvents, maxBytes });
      const parted = page.divergences.filter((item) => !skipped.has(item.replica));
      if (parted.length > 0) return parted;
      if (page.events.length + page.withheld.length === 0) return [];
      const before = position(this.hostHeads);
      const result = await transport.push({ page });
      this.hostHeads = parseHeads(result.heads);
      this.pushed += result.applied;
      if (result.divergences.length > 0) return [...result.divergences];
      if (this.stopped(result, skipped) === 0 && position(this.hostHeads) <= before) {
        throw new LedgerError("sync-incompatible", "The host accepts pages without storing them");
      }
    }
  }

  /** Note replicas that a side refused to take further, and return how many are new. */
  private stopped(result: LedgerApplyResult, skipped: Set<string>): number {
    let count = 0;
    for (const problem of [...result.gaps, ...result.rejected]) {
      if (skipped.has(problem.replica)) continue;
      skipped.add(problem.replica);
      this.blocked.add(problem.replica);
      count += 1;
      if ("reason" in problem) this.rejected.push(problem);
      else this.gaps.push(problem);
    }
    return count;
  }

  /**
   * Reconcile two copies of one replica that hold different events under the
   * same numbers: a cloned disk, or a restored backup. Whoever writes that
   * replica keeps its events under a new id, and everyone else takes the
   * host's copy, so no event that only one side holds is lost.
   */
  private async repair({ replica, seq }: LedgerDivergence): Promise<boolean> {
    const { ledger, transport } = this;
    const after = await this.lastShared(replica, seq);
    const unchanged = async (): Promise<boolean> => after.seq === 0 || (await ledger.store.hashAt(replica, after.seq)) === after.hash;
    if (ledger.ownedReplicas.includes(replica)) {
      const events = await ledger.transact(async () => ((await unchanged()) ? ledger.renumber(replica, after.seq + 1) : undefined));
      if (events !== undefined) this.renumbered.push({ replica, events });
      return true;
    }
    if (this.hostOwned.includes(replica)) {
      const page = await readPage(ledger, { since: await ledger.store.heads() });
      const result = await transport.push({ page: { ...page, divergences: [] }, split: { replica, after } });
      return result.rejected.length === 0;
    }
    const events = await ledger.transact(async () => ((await unchanged()) ? ledger.forget(replica, after.seq + 1) : undefined));
    if (events !== undefined) this.replaced.push({ replica, events });
    return true;
  }

  /** The last event two copies share, before one known to differ. Anything unclear counts as different. */
  private async lastShared(replica: string, differs: number): Promise<LedgerHead> {
    let low: LedgerHead = { seq: 0, hash: "" };
    let high = differs;
    while (high - low.seq > 1) {
      this.options.signal?.throwIfAborted();
      const step = Math.max(1, Math.ceil((high - low.seq) / maxProbes));
      const seqs: number[] = [];
      for (let seq = low.seq + step; seq < high; seq += step) seqs.push(seq);
      const theirs = await this.transport.hashes({ ledger: this.ledger.id, replica, seqs });
      let next = low;
      for (const [index, seq] of seqs.entries()) {
        const own = await this.ledger.store.hashAt(replica, seq);
        if (own === undefined || theirs[index] !== own) {
          high = seq;
          break;
        }
        next = { seq, hash: own };
      }
      low = next;
    }
    return low;
  }
}

function position(heads: LedgerHeads): number {
  return Object.values(heads).reduce((sum, head) => sum + head.seq, 0);
}

export interface LedgerSyncClient {
  /**
   * Replicas this client may write for, or `any`. A client also passes on
   * history it holds for others, such as a bundle restored from a lost
   * computer, which needs `any`. Decide this from who signed in.
   */
  readonly replicas: readonly string[] | "any";
  /** Whether this client may erase history that others wrote. */
  readonly erasures?: boolean;
}

export interface LedgerSyncHost {
  pull(request: LedgerPullRequest): Promise<LedgerSyncPage>;
  push(request: LedgerPushRequest, client: LedgerSyncClient): Promise<LedgerApplyResult>;
  hashes(request: LedgerHashesRequest): Promise<readonly (string | null)[]>;
}

/** The host side of `LedgerSyncTransport`, for an application that serves a Ledger to its clients. */
export function createSyncHost(ledger: Ledger): LedgerSyncHost {
  const check = (id: unknown): void => {
    if (id !== ledger.id) throw new LedgerError("sync-incompatible", `This host holds ${ledger.id}, not ${String(id)}`);
  };
  return {
    async pull(request) {
      check(request.ledger);
      return readPage(ledger, { ...request, since: parseHeads(request.since) });
    },
    async push({ page, split }, client) {
      check(page?.ledger);
      const refused = split && !(client.replicas === "any" || client.replicas.includes(split.replica));
      if (split && !refused) await acceptSplit(ledger, split);
      const result = await applyPage(ledger, page, {
        erasures: client.erasures === true,
        ...(client.replicas === "any" ? {} : { replicas: client.replicas }),
      });
      await ledger.numberArrivals();
      if (!split || !refused) return result;
      return { ...result, rejected: [...result.rejected, { replica: split.replica, seq: split.after.seq, reason: "This client may not write for that replica" }] };
    },
    async hashes(request) {
      check(request.ledger);
      if (!Array.isArray(request.seqs) || request.seqs.length > maxProbes * 2) throw new LedgerError("invalid-argument", "Too many sequence numbers");
      return Promise.all(request.seqs.map(async (seq) => (await ledger.store.hashAt(String(request.replica), Number(seq))) ?? null));
    },
  };
}

/**
 * This host was restored from a backup and wrote on. Keep what it wrote since
 * under a new id, so its clients can give back what the backup had lost.
 */
async function acceptSplit(ledger: Ledger, split: LedgerSplit): Promise<void> {
  await ledger.transact(async () => {
    const { replica, after } = split;
    const head = (await ledger.store.heads())[replica];
    if (!head || !ledger.ownedReplicas.includes(replica) || !Number.isSafeInteger(after?.seq) || after.seq < 0 || after.seq >= head.seq) return;
    if (after.seq > 0 && (await ledger.store.hashAt(replica, after.seq)) !== shortHash(String(after.hash))) return;
    await ledger.renumber(replica, after.seq + 1);
  });
}

/** A transport to a Ledger in the same process, for tools that sync two local stores. */
export function localTransport(host: Ledger): LedgerSyncTransport {
  const server = createSyncHost(host);
  return {
    pull: (request) => server.pull(request),
    push: (request) => server.push(request, { replicas: "any", erasures: true }),
    hashes: (request) => server.hashes(request),
  };
}

/** Copy another history into this one, for example when a local project joins a shared one. */
export async function joinLedger(target: Ledger, source: Ledger): Promise<number> {
  let applied = 0;
  for (;;) {
    const page = await readPage(source, { since: await target.store.heads() });
    const result = await applyPage(target, page, { anyLedger: true });
    applied += result.applied;
    const problem = page.divergences[0] ?? result.divergences[0] ?? result.gaps[0] ?? result.rejected[0];
    if (problem) throw new LedgerError("history-diverged", `The two histories hold different events for ${problem.replica}`);
    if (!page.more) break;
  }
  await target.own(source.ownedReplicas);
  await target.numberArrivals();
  return applied;
}

const bundleFormat = "ledger-bundle";
const maxBundleBytes = 1024 * 1024 * 1024;

export interface LedgerBundleSummary {
  readonly ledger: string;
  readonly pages: number;
  readonly events: number;
}

/** A complete, self-checking copy of a history as compressed JSON lines. */
export async function exportBundle(ledger: Ledger, options: { readonly since?: LedgerHeads } = {}): Promise<Uint8Array> {
  const lines = [canonicalJson({ format: bundleFormat, version: 1, ledger: ledger.id })];
  const since: Record<string, LedgerHead> = { ...options.since };
  for (;;) {
    const page = await readPage(ledger, { since });
    if (page.events.length === 0 && page.withheld.length === 0) break;
    lines.push(canonicalJson(page));
    const reached = (replica: string, seq: number, hash: string): void => {
      if (seq > (since[replica]?.seq ?? 0)) since[replica] = { seq, hash };
    };
    for (const event of page.events) reached(event.replica, event.seq, shortHash(event.hash));
    for (const range of page.withheld) reached(range.replica, range.last, rangeHash(range, range.last));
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
  await ledger.numberArrivals();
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
