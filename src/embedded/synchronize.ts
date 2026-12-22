import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGunzip, gzipSync } from "node:zlib";
import { LedgerError } from "../machine.js";
import {
  applyPage,
  differingParts,
  digestOf,
  laterHorizon,
  ledgerSyncProtocol,
  partSums,
  readEntries,
  readPage,
  type LedgerApplyResult,
  type LedgerDigest,
  type LedgerPartList,
  type LedgerRejection,
  type LedgerSyncPage,
  type LedgerSyncSlice,
} from "./exchange.js";
import { canonicalJson } from "./identity.js";
import { yieldToHost } from "./indexing.js";
import type { Ledger } from "./ledger.js";
import { addSums, parseSum, sumText, type LedgerEntryState } from "./store.js";

/**
 * How a client reaches its host. The host application owns storage, sign-in,
 * and the network; Ledger owns what the messages mean.
 */
export interface LedgerSyncTransport {
  pull(request: LedgerPullRequest): Promise<LedgerPullAnswer>;
  push(request: LedgerPushRequest): Promise<LedgerPushAnswer>;
  /** List what the host has where the two copies differ. */
  compare(request: LedgerCompareRequest): Promise<LedgerCompareAnswer>;
}

/** Where the host stands, in every answer it gives. */
export interface LedgerHostState {
  /** Activity recorded before this clock has expired on the host. */
  readonly horizon: string;
  /** What the host's history adds up to, with activity since the later of both horizons. */
  readonly digest: LedgerDigest;
}

interface Request {
  readonly protocol: typeof ledgerSyncProtocol;
  readonly ledger: string;
  /** Activity recorded before this clock has expired on the client. */
  readonly horizon: string;
}

export interface LedgerPullRequest extends Request {
  /** The copy that `after` is a position in. Another one answers from its start. */
  readonly replica?: string;
  readonly after?: number;
  /** Send these events instead. */
  readonly ids?: readonly string[];
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

export interface LedgerPullAnswer extends LedgerSyncSlice, LedgerHostState {
  readonly replica: string;
  /** The last position the host has used. */
  readonly last: number;
}

export interface LedgerPushRequest extends LedgerSyncPage {
  /** Activity recorded before this clock has expired on the client. */
  readonly horizon: string;
}

export interface LedgerPushAnswer extends LedgerApplyResult, LedgerHostState {}

export interface LedgerCompareRequest extends Request {
  readonly sums: Readonly<Record<string, string>>;
  readonly after?: string;
}

export interface LedgerCompareAnswer extends LedgerPartList, LedgerHostState {}

export interface LedgerSyncReport {
  readonly pulled: number;
  readonly pushed: number;
  /**
   * Everything one side has reached the other. False when `rejected` names
   * something that did not, or when the host changed faster than this sync
   * could follow, which the next one continues.
   */
  readonly complete: boolean;
  readonly rejected: readonly LedgerRejection[];
}

export interface SyncOptions {
  readonly signal?: AbortSignal;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
}

/** What a client remembers about a host. All of it is a shortcut: the digests decide. */
interface Peer {
  readonly replica: string;
  /** How far the host's history has been read. */
  cursor: number;
  /** How far this history has been sent. */
  sent: number;
  /** What still differed after both sides sent everything they could, and why. */
  rest?: { readonly difference: string; readonly rejected: readonly LedgerRejection[] };
}

/** @internal The host this Ledger syncs with. */
export const hostKey = "host";
const peerKey = (replica: string): string => `peer:${replica}`;

/** @internal What this Ledger remembers about its host, if it ever reached one. */
export async function currentPeer(ledger: Ledger): Promise<Peer | undefined> {
  const replica = await ledger.store.meta(hostKey);
  return replica ? readPeer(ledger, replica) : undefined;
}

async function readPeer(ledger: Ledger, replica: string): Promise<Peer> {
  const saved = await ledger.store.meta(peerKey(replica));
  if (!saved) return { replica, cursor: 0, sent: 0 };
  const peer = JSON.parse(saved) as Peer;
  return { ...peer, sent: Math.min(peer.sent, await ledger.store.last()) };
}

/** Other computers can keep writing while two copies are being compared, so a sync does not wait for them forever. */
const maxRounds = 20;
/** Rounds that only follow what is new. After these the copies are compared even while the host keeps changing. */
const maxPlainRounds = 3;
const maxNamedIds = 500;
const maxRejected = 200;

/**
 * Bring this replica and its host level. Each side sends what is new since last
 * time. Then both add up what they hold, and only when that differs do they
 * list it and send what is missing. So it makes no difference whether a disk
 * was cloned, a backup restored, or a message lost, and interrupting it is safe.
 */
export async function syncLedger(ledger: Ledger, transport: LedgerSyncTransport, options: SyncOptions = {}): Promise<LedgerSyncReport> {
  const report = await new SyncSession(ledger, transport, options).run();
  await ledger.numberArrivals();
  return report;
}

class SyncSession {
  private pulled = 0;
  private pushed = 0;
  private readonly rejected = new Map<string, LedgerRejection>();
  /** Events the host sent during this sync, which it need not get back. */
  private readonly received = new Map<string, LedgerEntryState>();
  private peer: Peer = { replica: "", cursor: 0, sent: 0 };
  private host: LedgerHostState = { horizon: "", digest: "" };
  private horizon = "";

  constructor(
    private readonly ledger: Ledger,
    private readonly transport: LedgerSyncTransport,
    private readonly options: SyncOptions,
  ) {}

  async run(): Promise<LedgerSyncReport> {
    const { ledger } = this;
    await ledger.transact(async () => {
      this.peer = (await currentPeer(ledger)) ?? this.peer;
      this.horizon = await ledger.horizon();
    });
    let difference: string | undefined;
    for (let round = 0; ; round += 1) {
      let moved = (await this.pull()) + (await this.push());
      // Something refused before can be accepted now, once a permission or a version changed.
      if (round === 0) moved += await this.retry();
      difference = await this.difference();
      if (difference === undefined || difference === this.peer.rest?.difference || round >= maxRounds) break;
      if (moved > 0 && round < maxPlainRounds) continue;
      if ((await this.reconcile(difference)) > 0 || moved > 0) continue;
      await this.save({ rest: { difference, rejected: [...this.rejected.values()].slice(0, maxRejected) } });
      break;
    }
    if (difference === undefined && this.peer.rest) await this.save({ rest: undefined });
    for (const problem of this.peer.rest?.rejected ?? []) if (!this.rejected.has(problem.event)) this.rejected.set(problem.event, problem);
    const settled = difference === undefined || difference === this.peer.rest?.difference;
    return { pulled: this.pulled, pushed: this.pushed, complete: settled && this.rejected.size === 0, rejected: [...this.rejected.values()] };
  }

  /** Read what is new on the host. Returns how much changed here. */
  private async pull(): Promise<number> {
    const { maxEvents, maxBytes } = this.options;
    let moved = 0;
    for (;;) {
      this.options.signal?.throwIfAborted();
      const { replica, cursor } = this.peer;
      const page = checkSlice(
        await this.transport.pull({
          ...this.request(),
          ...(replica ? { replica, after: cursor } : {}),
          ...(maxEvents === undefined ? {} : { maxEvents }),
          ...(maxBytes === undefined ? {} : { maxBytes }),
        }),
      );
      if (page.replica !== replica) {
        // Another host answers, or a first one. It may be one this Ledger knew before.
        this.peer = await this.ledger.transact(() => readPeer(this.ledger, page.replica));
        if (this.peer.cursor > 0) continue;
      }
      // A host restored from a backup has not come as far as this Ledger read. The digests find what was missed.
      const next = Math.min(page.more ? page.next : Math.max(page.next, this.peer.cursor), page.last);
      moved += await this.receive(page, next);
      if (!page.more) return moved;
      if (next <= cursor && page.replica === replica) throw new LedgerError("sync-incompatible", "The host keeps sending the same page");
    }
  }

  private async receive(page: LedgerPullAnswer, cursor = this.peer.cursor): Promise<number> {
    const peer: Peer = { ...this.peer, cursor };
    const changed = cursor !== this.peer.cursor;
    const result = await applyPage(this.ledger, page, {
      ...(changed ? { meta: { [hostKey]: peer.replica, [peerKey(peer.replica)]: JSON.stringify(peer) } } : {}),
    });
    this.peer = peer;
    this.host = page;
    this.pulled += result.applied;
    for (const { id } of page.events) this.received.set(id, "held");
    for (const id of page.erased) this.received.set(id, "erased");
    this.note(result.rejected);
    return result.applied + result.erased;
  }

  /** Send what is new here. Returns how much changed on the host. */
  private async push(): Promise<number> {
    const { maxEvents, maxBytes } = this.options;
    let moved = 0;
    for (;;) {
      this.options.signal?.throwIfAborted();
      const page = await readPage(this.ledger, { after: this.peer.sent, horizon: this.host.horizon, skip: this.received, maxEvents, maxBytes });
      const read = page.events.length + page.erased.length > 0 ? await this.send(page) : undefined;
      moved += read ? read.applied + read.erased : 0;
      // When nothing else arrived there in between, the host's news ends with what it just got from here.
      const cursor = read?.to !== undefined && read.from === this.peer.cursor ? read.to : this.peer.cursor;
      if (cursor !== this.peer.cursor || page.next !== this.peer.sent) await this.save({ cursor, sent: page.next });
      if (!page.more) return moved;
    }
  }

  private async send(page: LedgerSyncPage): Promise<LedgerPushAnswer> {
    const { protocol, ledger, events, erased, blobs } = page;
    const answer = await this.transport.push({ protocol, ledger, events, erased, blobs, horizon: this.horizon });
    checkState(answer);
    if (![answer.applied, answer.erased, answer.from].every(Number.isSafeInteger) || !Array.isArray(answer.rejected)) throw malformed();
    this.host = answer;
    this.pushed += answer.applied;
    this.note(answer.rejected);
    return answer;
  }

  private async sendIds(ids: readonly string[]): Promise<number> {
    let moved = 0;
    for (let start = 0; start < ids.length; ) {
      this.options.signal?.throwIfAborted();
      const page = await readEntries(this.ledger, ids.slice(start, start + maxNamedIds), { horizon: this.host.horizon, ...this.limits() });
      start += page.next;
      if (page.events.length + page.erased.length === 0) continue;
      const result = await this.send(page);
      moved += result.applied + result.erased;
    }
    return moved;
  }

  private async fetchIds(ids: readonly string[]): Promise<number> {
    let moved = 0;
    for (let start = 0; start < ids.length; ) {
      this.options.signal?.throwIfAborted();
      const page = checkSlice(await this.transport.pull({ ...this.request(), ids: ids.slice(start, start + maxNamedIds), ...this.limits() }));
      if (page.next <= 0) throw malformed();
      start += page.next;
      moved += await this.receive(page);
    }
    return moved;
  }

  private request(): Request {
    return { protocol: ledgerSyncProtocol, ledger: this.ledger.id, horizon: this.horizon };
  }

  private limits(): Pick<SyncOptions, "maxEvents" | "maxBytes"> {
    const { maxEvents, maxBytes } = this.options;
    return { ...(maxEvents === undefined ? {} : { maxEvents }), ...(maxBytes === undefined ? {} : { maxBytes }) };
  }

  private async retry(): Promise<number> {
    const ids = (this.peer.rest?.rejected ?? []).map((item) => item.event).filter((id) => id.startsWith("evt_"));
    if (ids.length === 0) return 0;
    const known = await this.ledger.store.known(ids);
    return (await this.fetchIds(ids.filter((id) => !known.has(id)))) + (await this.sendIds(ids.filter((id) => known.has(id))));
  }

  /** How the two copies differ, as one number, or nothing when they hold the same. */
  private async difference(): Promise<string | undefined> {
    const own = digestOf(await this.sums());
    if (own === this.host.digest) return undefined;
    // The same leftovers make the same difference, however much both sides gained since.
    return [0, 32, 64].map((start) => sumText(addSums(parseSum(own.slice(start, start + 32)), parseSum(this.host.digest.slice(start, start + 32)), -1))).join("");
  }

  private sums(): ReturnType<typeof partSums> {
    return this.ledger.transact(() => this.ledger.consistent(() => partSums(this.ledger.store, laterHorizon(this.horizon, this.host.horizon))));
  }

  /** List what both sides hold wherever it differs, and send what either lacks. Returns how much changed. */
  private async reconcile(difference: string): Promise<number> {
    const { ledger } = this;
    const horizon = laterHorizon(this.horizon, this.host.horizon);
    const sums = Object.fromEntries([...(await this.sums())].map(([part, sum]) => [part, sumText(sum)]));
    const theirs = new Map<string, ReadonlySet<string>>();
    for (let after: string | undefined; ; ) {
      this.options.signal?.throwIfAborted();
      const answer = await this.transport.compare({ ...this.request(), sums, ...(after === undefined ? {} : { after }) });
      checkState(answer);
      for (const [part, ids] of Object.entries(answer.parts ?? {})) theirs.set(part, new Set(ids));
      this.host = answer;
      if (answer.next === undefined) break;
      if (after !== undefined && answer.next <= after) throw malformed();
      after = answer.next;
    }
    const erasedThere = new Set([...theirs].flatMap(([part, ids]) => (part.startsWith("x") ? [...ids] : [])));
    const missingHere: string[] = [];
    const missingThere: string[] = [];
    for (const [part, ids] of theirs) {
      const own = new Set(await ledger.store.idsIn(part, part.startsWith("d") ? { from: horizon } : {}));
      for (const id of ids) if (!own.has(id)) missingHere.push(id);
      for (const id of own) if (!ids.has(id) && !erasedThere.has(id)) missingThere.push(id);
    }
    // What is erased on one side is not missing there.
    const known = await ledger.store.known(missingHere);
    const wanted = missingHere.filter((id) => known.get(id) !== "erased");
    const moved = (await this.fetchIds(wanted)) + (await this.sendIds(missingThere));
    if (moved > 0) return moved;
    // Another process can have brought the same events while this one did. Then they are there, and it takes another look.
    if ((await this.difference()) !== difference) return 1;
    // Neither side changed. A version that files an event differently still has it, and anything else is a problem to report.
    const listed = new Set([...theirs.values()].flatMap((ids) => [...ids]));
    const lacking = (ids: readonly string[], reason: string): void => {
      this.note(ids.filter((id) => !this.rejected.has(id)).slice(0, maxRejected).map((event) => ({ event, reason })));
    };
    lacking(wanted.filter((id) => !known.has(id)), "The host lists this event and does not send it");
    // A host that never had what was erased here has nothing to forget, and only a client that may erase can tell it so.
    const erasedHere = await ledger.store.known(missingThere);
    lacking(missingThere.filter((id) => !listed.has(id) && erasedHere.get(id) !== "erased"), "The host does not take this event");
    return 0;
  }

  private note(problems: readonly LedgerRejection[]): void {
    for (const problem of problems) this.rejected.set(problem.event, problem);
  }

  private async save(changes: Partial<Pick<Peer, "cursor" | "sent" | "rest">>): Promise<void> {
    this.peer = { ...this.peer, ...changes };
    const { replica } = this.peer;
    await this.ledger.transact(() => this.ledger.commit({ meta: { [hostKey]: replica, [peerKey(replica)]: JSON.stringify(this.peer) } }));
  }
}

function malformed(): LedgerError {
  return new LedgerError("sync-incompatible", "The other side sent an answer this Ledger cannot read");
}

/** Check what came over the network, before it decides what to do next. */
function checkState(answer: LedgerHostState): void {
  if (typeof answer?.horizon !== "string" || typeof answer.digest !== "string" || !/^[0-9a-f]{96}$/.test(answer.digest)) throw malformed();
}

function checkSlice(page: LedgerPullAnswer): LedgerPullAnswer {
  checkState(page);
  if (![page.next, page.last].every((value) => Number.isSafeInteger(value) && value >= 0) || typeof page.replica !== "string" || !page.replica) throw malformed();
  return page;
}

export interface LedgerSyncClient {
  /**
   * Whether this client may erase history. Any client may add to it, and none
   * can change what is there. Decide this from who signed in.
   */
  readonly erasures?: boolean;
}

export interface LedgerSyncHost {
  pull(request: LedgerPullRequest): Promise<LedgerPullAnswer>;
  push(request: LedgerPushRequest, client: LedgerSyncClient): Promise<LedgerPushAnswer>;
  compare(request: LedgerCompareRequest): Promise<LedgerCompareAnswer>;
}

/** The host side of `LedgerSyncTransport`, for an application that serves a Ledger to its clients. */
export function createSyncHost(ledger: Ledger): LedgerSyncHost {
  const { store } = ledger;
  const check = (request: Request | undefined): void => {
    if (request?.protocol !== ledgerSyncProtocol) {
      throw new LedgerError("sync-incompatible", `Unsupported Ledger sync protocol ${String(request?.protocol)}`, { supported: ledgerSyncProtocol });
    }
    if (request.ledger !== ledger.id) throw new LedgerError("sync-incompatible", `This host holds ${ledger.id}, not ${String(request.ledger)}`);
    if (typeof request.horizon !== "string" || request.horizon.length > 60) throw new LedgerError("invalid-argument", "Invalid horizon");
  };
  const state = async (horizon: string): Promise<LedgerHostState> => {
    const own = await ledger.horizon();
    return { horizon: own, digest: digestOf(await partSums(store, laterHorizon(own, horizon))) };
  };
  const consistent = <T>(read: () => Promise<T>): Promise<T> => ledger.transact(() => ledger.consistent(read));
  return {
    async pull(request) {
      check(request);
      const { horizon, ids, maxEvents, maxBytes } = request;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > maxNamedIds * 4 || !ids.every((item) => typeof item === "string"))) throw new LedgerError("invalid-argument", "Too many events asked for by name");
      const { id, replica } = ledger;
      const limits = { horizon, maxEvents, maxBytes };
      const after = request.replica === replica && Number.isSafeInteger(request.after) ? Math.max(0, request.after as number) : 0;
      const page = ids ? await readEntries(ledger, ids, limits) : await readPage(ledger, { ...limits, after });
      const [last, position] = await consistent(async () => [await store.last(), await state(horizon)] as const);
      return { ...page, ledger: id, replica, last, ...position };
    },
    async push(request, client) {
      check(request);
      const result = await applyPage(ledger, request, { erasures: client.erasures === true });
      await ledger.numberArrivals();
      return { ...result, ...(await consistent(() => state(request.horizon))) };
    },
    async compare(request) {
      check(request);
      const { sums, horizon, after } = request;
      if (sums === null || typeof sums !== "object" || Object.keys(sums).length > 100_000) throw new LedgerError("invalid-argument", "Invalid sums");
      return consistent(async () => {
        const list = await differingParts(ledger, { sums, horizon: laterHorizon(await ledger.horizon(), horizon), ...(after === undefined ? {} : { after }) });
        return { ...list, ...(await state(horizon)) };
      });
    },
  };
}

/** A transport to a Ledger in the same process, for tools that sync two local stores. */
export function localTransport(host: Ledger): LedgerSyncTransport {
  const server = createSyncHost(host);
  return {
    pull: (request) => server.pull(request),
    push: (request) => server.push(request, { erasures: true }),
    compare: (request) => server.compare(request),
  };
}

/** Copy another history into this one, for example when a local project joins a shared one. */
export async function joinLedger(target: Ledger, source: Ledger): Promise<number> {
  let applied = 0;
  for (let after = 0; ; ) {
    const page = await readPage(source, { after });
    applied += (await applyPage(target, page, { anyLedger: true })).applied;
    if (!page.more) break;
    after = page.next;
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

export interface LedgerBundleReport extends LedgerBundleSummary {
  /** Events that could not be read. Everything else was. */
  readonly rejected: readonly LedgerRejection[];
}

/**
 * A complete, self-checking copy of a history as compressed JSON lines. Each
 * line is compressed on its own, so a long history never has to be one string.
 */
export async function exportBundle(ledger: Ledger): Promise<Uint8Array> {
  const digest = createHash("sha256");
  const parts: Uint8Array[] = [];
  const write = (value: unknown): void => {
    const line = `${canonicalJson(value)}\n`;
    digest.update(line);
    parts.push(gzipSync(line));
  };
  write({ format: bundleFormat, version: 1, ledger: ledger.id });
  let pages = 0;
  for (let after = 0; ; ) {
    const { next, more, ...page } = await readPage(ledger, { after });
    if (page.events.length + page.erased.length > 0) {
      write(page);
      pages += 1;
    }
    if (!more) break;
    after = next;
    await yieldToHost();
  }
  parts.push(gzipSync(`${canonicalJson({ pages, digest: digest.digest("hex") })}\n`));
  return Buffer.concat(parts);
}

/** Read a bundle into a Ledger. The whole file is checked before anything is stored, and reading it again changes nothing. */
export async function importBundle(ledger: Ledger, bundle: Uint8Array, options: { readonly anyLedger?: boolean } = {}): Promise<LedgerBundleReport> {
  const { ledger: id, pages } = await checkBundle(bundle);
  if (id !== ledger.id && !options.anyLedger) throw new LedgerError("sync-incompatible", `This bundle belongs to ${id}, not ${ledger.id}`);
  const rejected: LedgerRejection[] = [];
  let events = 0;
  let line = 0;
  for await (const text of bundleLines(bundle)) {
    line += 1;
    if (line === 1) continue;
    if (line > pages + 1) break;
    const result = await applyPage(ledger, JSON.parse(text) as LedgerSyncPage, options);
    rejected.push(...result.rejected);
    events += result.applied;
  }
  await ledger.numberArrivals();
  return { ledger: id, pages, events, rejected };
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
