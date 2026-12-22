import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGunzip, gzipSync } from "node:zlib";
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
import { canonicalJson, linkAfter } from "./identity.js";
import { yieldToHost } from "./indexing.js";
import type { Ledger } from "./ledger.js";
import type { LedgerHead, LedgerHeads, LedgerVector } from "./model.js";
import { rangeLink } from "./store.js";

/**
 * How a client reaches its host. The host application owns storage, sign-in,
 * and the network; Ledger owns what the messages mean.
 */
export interface LedgerSyncTransport {
  pull(request: LedgerPullRequest): Promise<LedgerSyncPage>;
  push(page: LedgerSyncPage): Promise<LedgerApplyResult>;
  /** Links of places in one replica's log, to find where two copies part. */
  links(request: LedgerLinksRequest): Promise<readonly (string | null)[]>;
}

export interface LedgerPullRequest {
  readonly ledger: string;
  readonly since: LedgerHeads;
  readonly exclude?: readonly string[];
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

export interface LedgerLinksRequest {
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
  /** Events that moved to another log, because the host holds different ones in their place. */
  readonly moved: readonly { readonly replica: string; readonly events: number }[];
  /** What the host holds of each replica. Retention uses it to keep unsent history. */
  readonly acknowledged: LedgerVector;
}

export interface SyncOptions {
  readonly signal?: AbortSignal;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

const maxRepairs = 50;
const maxProbes = 64;

/**
 * Bring this replica and its host level. Each side's position names the link it
 * ends on, so copies that differ are found before anything is counted as sent.
 * It pulls before it pushes, so a replica restored from a backup gets its own
 * later events back instead of writing over their places. One replica that
 * cannot make progress does not hold up the others, and interrupting it is safe.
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
  private readonly moved: { replica: string; events: number }[] = [];
  /** Replicas that stopped, and are left out of the rest of this sync. */
  private readonly blocked = new Set<string>();
  private hostHeads: LedgerHeads = {};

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
        if (repairs < maxRepairs) {
          await this.repair(divergence);
        } else {
          this.divergences.push(divergence);
          this.blocked.add(divergence.replica);
        }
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
      moved: this.moved,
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
      // Settle which log each event is in before storing more, so no copy counts as sent when it is not.
      const parted = [...page.divergences, ...(await this.compareHeads())].filter((item) => !skipped.has(item.replica));
      if (parted.length > 0) return parted;
      const result = await applyPage(ledger, page);
      this.pulled += result.applied;
      if (result.divergences.length > 0) return [...result.divergences];
      const stopped = this.stopped(result, skipped);
      if (!page.more) return [];
      // Another sync of this Ledger may have stored the page first. That is progress too.
      if (stopped === 0 && position(result.heads) <= position(since)) {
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
      if ((await this.ledger.store.linkAt(replica, host.seq)) !== host.link) differing.push({ replica, seq: host.seq });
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
      const result = await transport.push(page);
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
   * Two copies of one replica hold different events in the same places, after a
   * disk was cloned or a backup restored on either side. The host's copy keeps
   * the places. The events here move to a log of their own and are sent as well,
   * so both survive whoever wrote them.
   */
  private async repair({ replica, seq }: LedgerDivergence): Promise<void> {
    const after = await this.lastShared(replica, seq);
    const events = await this.ledger.transact(async () => {
      // Another process may have moved it already. The next round looks again.
      const same = after.seq === 0 || (await this.ledger.store.linkAt(replica, after.seq)) === after.link;
      return same ? this.ledger.moveBranch(replica, after.seq) : 0;
    });
    if (events > 0) this.moved.push({ replica, events });
  }

  /** The last place two copies share, before one known to differ. Anything unclear counts as different. */
  private async lastShared(replica: string, differs: number): Promise<LedgerHead> {
    let low: LedgerHead = { seq: 0, link: "" };
    let high = Math.max(1, differs);
    while (high - low.seq > 1) {
      this.options.signal?.throwIfAborted();
      const step = Math.max(1, Math.ceil((high - low.seq) / maxProbes));
      const seqs: number[] = [];
      for (let seq = low.seq + step; seq < high; seq += step) seqs.push(seq);
      const theirs = await this.transport.links({ ledger: this.ledger.id, replica, seqs });
      let next = low;
      for (const [index, seq] of seqs.entries()) {
        const own = await this.ledger.store.linkAt(replica, seq);
        if (own === undefined || theirs[index] !== own) {
          high = seq;
          break;
        }
        next = { seq, link: own };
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
  push(page: LedgerSyncPage, client: LedgerSyncClient): Promise<LedgerApplyResult>;
  links(request: LedgerLinksRequest): Promise<readonly (string | null)[]>;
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
    async push(page, client) {
      check(page?.ledger);
      const result = await applyPage(ledger, page, {
        erasures: client.erasures === true,
        ...(client.replicas === "any" ? {} : { replicas: client.replicas }),
      });
      await ledger.numberArrivals();
      return result;
    },
    async links(request) {
      check(request.ledger);
      if (!Array.isArray(request.seqs) || request.seqs.length > maxProbes * 2) throw new LedgerError("invalid-argument", "Too many places");
      const links: (string | null)[] = [];
      for (const seq of request.seqs) links.push((await ledger.store.linkAt(String(request.replica), Number(seq))) ?? null);
      return links;
    },
  };
}

/** A transport to a Ledger in the same process, for tools that sync two local stores. */
export function localTransport(host: Ledger): LedgerSyncTransport {
  const server = createSyncHost(host);
  return {
    pull: (request) => server.pull(request),
    push: (page) => server.push(page, { replicas: "any", erasures: true }),
    links: (request) => server.links(request),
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
  await target.numberArrivals();
  return applied;
}

const bundleFormat = "ledger-bundle";

export interface LedgerBundleSummary {
  readonly ledger: string;
  readonly pages: number;
  readonly events: number;
}

/**
 * A complete, self-checking copy of a history as compressed JSON lines. Each
 * line is compressed on its own, so a long history never has to be one string.
 */
export async function exportBundle(ledger: Ledger, options: { readonly since?: LedgerHeads } = {}): Promise<Uint8Array> {
  const digest = createHash("sha256");
  const parts: Uint8Array[] = [];
  const write = (value: unknown): void => {
    const line = `${canonicalJson(value)}\n`;
    digest.update(line);
    parts.push(gzipSync(line));
  };
  write({ format: bundleFormat, version: 1, ledger: ledger.id });
  const since: Record<string, LedgerHead> = { ...options.since };
  let pages = 0;
  for (;;) {
    const page = await readPage(ledger, { since });
    if (page.events.length === 0 && page.withheld.length === 0) break;
    write(page);
    pages += 1;
    const reached = (replica: string, seq: number, link: string): void => {
      if (seq > (since[replica]?.seq ?? 0)) since[replica] = { seq, link };
    };
    for (const event of page.events) reached(event.replica, event.seq, linkAfter(event.prev, event.hash));
    for (const range of page.withheld) reached(range.replica, range.last, rangeLink(range, range.last));
    if (!page.more) break;
    await yieldToHost();
  }
  parts.push(gzipSync(`${canonicalJson({ pages, digest: digest.digest("hex") })}\n`));
  return Buffer.concat(parts);
}

/** Read a bundle into a Ledger. The whole file is checked before anything is stored. */
export async function importBundle(ledger: Ledger, bundle: Uint8Array, options: { readonly anyLedger?: boolean } = {}): Promise<LedgerBundleSummary> {
  const { ledger: id, pages } = await checkBundle(bundle);
  let events = 0;
  let line = 0;
  for await (const text of bundleLines(bundle)) {
    line += 1;
    if (line === 1) continue;
    if (line > pages + 1) break;
    const result = await applyPage(ledger, JSON.parse(text) as LedgerSyncPage, options);
    const problem =
      result.rejected[0]?.reason ??
      (result.divergences[0] ? "it holds different events in the same places" : result.gaps[0] ? "it starts later than this Ledger ends" : undefined);
    if (problem) throw new LedgerError("history-diverged", `Could not read the bundle: ${problem}`);
    events += result.applied;
  }
  await ledger.numberArrivals();
  return { ledger: id, pages, events };
}

async function checkBundle(bundle: Uint8Array): Promise<{ readonly ledger: string; readonly pages: number }> {
  const invalid = (reason: string, cause?: unknown): LedgerError =>
    new LedgerError("invalid-argument", `Not a readable Ledger bundle: ${reason}`, undefined, cause === undefined ? undefined : { cause });
  const digest = createHash("sha256");
  let ledger: string | undefined;
  let count = 0;
  // The last line is the check itself, so each line is counted once the next one arrives.
  let held: string | undefined;
  try {
    for await (const text of bundleLines(bundle)) {
      if (held !== undefined) {
        digest.update(`${held}\n`);
        count += 1;
      } else {
        const header = JSON.parse(text) as { format?: unknown; version?: unknown; ledger?: unknown };
        if (header.format !== bundleFormat || header.version !== 1 || typeof header.ledger !== "string") throw invalid("unknown format");
        ledger = header.ledger;
      }
      held = text;
    }
    const trailer = JSON.parse(held ?? "") as { pages?: unknown; digest?: unknown };
    if (ledger === undefined || trailer.digest !== digest.digest("hex") || trailer.pages !== count - 1) throw invalid("it is incomplete or changed");
    return { ledger, pages: count - 1 };
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw invalid("it is incomplete or changed", error);
  }
}

/** Longest line a bundle may hold: one page with one large event. */
const maxBundleLine = 64 * 1024 * 1024;

async function* bundleLines(bundle: Uint8Array): AsyncGenerator<string> {
  const chunk = 1024 * 1024;
  const input = Readable.from(
    (function* () {
      for (let start = 0; start < bundle.length; start += chunk) yield bundle.subarray(start, start + chunk);
    })(),
  );
  const decoder = new StringDecoder("utf8");
  let rest = "";
  // An error on either stream ends the loop with that error.
  const output = input.pipe(createGunzip());
  input.on("error", (error) => output.destroy(error));
  for await (const data of output) {
    const lines = (rest + decoder.write(data as Buffer)).split("\n");
    rest = lines.pop() ?? "";
    if (rest.length > maxBundleLine) throw new LedgerError("resource-limit-exceeded", "A line of this Ledger bundle is too long");
    yield* lines;
  }
  if (rest + decoder.end()) throw new LedgerError("invalid-argument", "Not a readable Ledger bundle: it is incomplete or changed");
}
