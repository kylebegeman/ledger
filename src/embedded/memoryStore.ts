import { LedgerError } from "../machine.js";
import { compareText, linkAfter } from "./identity.js";
import type { LedgerEvent, LedgerHeads, LedgerWithheldRange } from "./model.js";
import {
  eventBlobs,
  eventParents,
  eventSubject,
  mergeRanges,
  rangeLink,
  sliceRange,
  storeConflict,
  withheldAt,
  type LedgerCompactOptions,
  type LedgerFindQuery,
  type LedgerIndexRow,
  type LedgerIndexScope,
  type LedgerStore,
  type LedgerStoreBatch,
  type LedgerStoredBlob,
  type LedgerStoreStats,
  type LedgerTermCount,
} from "./store.js";

interface StoredBlob {
  readonly data: Uint8Array;
  readonly clock: string;
}

/** A Ledger held in memory: for tests, previews, and as the base of the file store. */
export class MemoryLedgerStore implements LedgerStore {
  readonly kind: string = "memory";
  readonly durableIndex: boolean = true;

  protected readonly metadata = new Map<string, string>();
  protected readonly last = new Map<string, number>();
  protected readonly log = new Map<string, Map<number, LedgerEvent>>();
  protected readonly blobData = new Map<string, StoredBlob>();
  protected ranges: readonly LedgerWithheldRange[] = [];

  protected commits = 0;

  private readonly byId = new Map<string, LedgerEvent>();
  private readonly subjects = new Map<string, Set<string>>();
  private readonly blobRefs = new Map<string, Set<string>>();
  private readonly links = new Map<string, Set<string>>();
  private readonly index: Readonly<Record<LedgerIndexScope, Map<string, LedgerIndexRow>>> = {
    activity: new Map(),
    record: new Map(),
  };

  async generation(): Promise<number> {
    return this.commits;
  }

  async meta(key: string): Promise<string | undefined> {
    return this.metadata.get(key);
  }

  async heads(): Promise<LedgerHeads> {
    const heads = [...this.last].sort(([left], [right]) => compareText(left, right));
    return Object.fromEntries(heads.map(([replica, seq]) => [replica, { seq, link: this.linkOf(replica, seq) ?? "" }]));
  }

  async linkAt(replica: string, seq: number): Promise<string | undefined> {
    return this.linkOf(replica, seq);
  }

  async event(id: string): Promise<LedgerEvent | undefined> {
    return this.byId.get(id);
  }

  async events(replica: string, after: number, limit: number): Promise<readonly LedgerEvent[]> {
    const events = this.log.get(replica);
    const head = this.last.get(replica) ?? 0;
    const found: LedgerEvent[] = [];
    if (!events) return found;
    for (let seq = after + 1; seq <= head && found.length < limit; seq += 1) {
      const event = events.get(seq);
      if (event) found.push(event);
    }
    return found;
  }

  async about(subject: string): Promise<readonly LedgerEvent[]> {
    return this.read(this.subjects.get(subject));
  }

  async children(event: string): Promise<readonly LedgerEvent[]> {
    return this.read(this.links.get(event));
  }

  async withheld(replica?: string): Promise<readonly LedgerWithheldRange[]> {
    return replica === undefined ? this.ranges : this.ranges.filter((range) => range.replica === replica);
  }

  async erased(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const wanted = new Set(ids);
    return new Set(this.ranges.flatMap((range) => (range.ids ?? []).filter((id) => wanted.has(id))));
  }

  async find(query: LedgerFindQuery): Promise<readonly LedgerIndexRow[]> {
    const tokens = query.tokens ?? [];
    const matches = [...this.index[query.scope].values()].filter((row) => {
      if (query.from !== undefined && row.clock < query.from) return false;
      if (query.before !== undefined && row.clock >= query.before) return false;
      if (query.all && !query.all.every((term) => row.terms.includes(term))) return false;
      if (query.any && !query.any.some((term) => row.terms.includes(term))) return false;
      if (tokens.length === 0) return true;
      const has = (token: string): boolean => row.tokens.some((candidate) => candidate.startsWith(token));
      return query.match === "any" ? tokens.some(has) : tokens.every(has);
    });
    const direction = query.order === "oldest" ? 1 : -1;
    return matches
      .sort((left, right) => direction * (compareText(left.clock, right.clock) || compareText(left.id, right.id)))
      .slice(0, query.limit);
  }

  async terms(scope: LedgerIndexScope, prefix: string, limit: number): Promise<readonly LedgerTermCount[]> {
    const counts = new Map<string, number>();
    for (const row of this.index[scope].values()) {
      for (const term of row.terms) if (term.startsWith(prefix)) counts.set(term, (counts.get(term) ?? 0) + 1);
    }
    return [...counts]
      .map(([term, count]) => ({ term, count }))
      .sort((left, right) => right.count - left.count || compareText(left.term, right.term))
      .slice(0, limit);
  }

  async blob(hash: string): Promise<Uint8Array | undefined> {
    return this.blobData.get(hash)?.data;
  }

  async blobs(): Promise<readonly LedgerStoredBlob[]> {
    return [...this.blobData]
      .map(([hash, blob]) => ({
        hash,
        bytes: blob.data.byteLength,
        clock: blob.clock,
        referenced: (this.blobRefs.get(hash)?.size ?? 0) > 0,
      }))
      .sort((left, right) => compareText(left.clock, right.clock) || compareText(left.hash, right.hash));
  }

  async stats(): Promise<LedgerStoreStats> {
    let events = 0;
    let bytes = 0;
    for (const replica of this.log.values()) {
      events += replica.size;
      for (const event of replica.values()) bytes += JSON.stringify(event).length;
    }
    const blobBytes = [...this.blobData.values()].reduce((sum, blob) => sum + blob.data.byteLength, 0);
    return {
      bytes: bytes + blobBytes,
      events,
      activity: this.index.activity.size,
      records: this.index.record.size,
      blobs: this.blobData.size,
      blobBytes,
    };
  }

  async commit(batch: LedgerStoreBatch): Promise<number> {
    this.check(batch);
    this.apply(batch);
    this.commits += 1;
    return this.commits;
  }

  async compact({ generation }: LedgerCompactOptions): Promise<number> {
    return generation;
  }

  async close(): Promise<void> {}

  /** Fail before anything changes, so a rejected batch leaves no trace. */
  protected check(batch: LedgerStoreBatch): void {
    if (batch.generation !== this.commits) throw storeConflict();
    for (const { id, replica, seq } of batch.events ?? []) {
      const emptied = (event: LedgerEvent | undefined): boolean =>
        !event || (batch.truncate ?? []).some((cut) => event.replica === cut.replica && event.seq >= cut.from);
      if (!emptied(this.log.get(replica)?.get(seq)) || !emptied(this.byId.get(id))) {
        throw new LedgerError("integrity-baseline-invalid", `${id} is already stored`);
      }
    }
  }

  protected apply(batch: Omit<LedgerStoreBatch, "generation">): void {
    for (const cut of batch.truncate ?? []) this.truncate(cut.replica, cut.from);
    for (const event of batch.events ?? []) {
      let events = this.log.get(event.replica);
      if (!events) this.log.set(event.replica, (events = new Map()));
      events.set(event.seq, event);
      this.advance(event.replica, event.seq);
      this.label(event);
    }
    for (const event of batch.relabel ?? []) {
      this.unlabel(event);
      this.label(event);
    }
    if (batch.withhold && batch.withhold.length > 0) {
      for (const range of batch.withhold) {
        for (const seq of [...(this.log.get(range.replica)?.keys() ?? [])]) {
          if (seq >= range.first && seq <= range.last) this.forget(range.replica, seq, true);
        }
        this.advance(range.replica, range.last);
      }
      this.ranges = mergeRanges([...this.ranges, ...batch.withhold]);
    }
    if (batch.clearIndex) {
      this.index.activity.clear();
      this.index.record.clear();
    }
    for (const row of batch.unindex ?? []) this.index[row.scope].delete(row.id);
    for (const row of batch.index ?? []) this.index[row.scope].set(row.id, row);
    for (const blob of batch.blobs ?? []) {
      const known = this.blobData.get(blob.hash);
      if (!known || known.clock < blob.clock) this.blobData.set(blob.hash, { data: blob.data, clock: blob.clock });
    }
    for (const hash of batch.dropBlobs ?? []) this.blobData.delete(hash);
    for (const [key, value] of Object.entries(batch.meta ?? {})) {
      if (value === null) this.metadata.delete(key);
      else this.metadata.set(key, value);
    }
  }

  /** Forget everything, to load it again. */
  protected reset(): void {
    for (const map of [this.metadata, this.last, this.log, this.byId, this.blobData, this.subjects, this.blobRefs, this.links, this.index.activity, this.index.record]) {
      map.clear();
    }
    this.ranges = [];
    this.commits = 0;
  }

  private advance(replica: string, seq: number): void {
    if (seq > (this.last.get(replica) ?? 0)) this.last.set(replica, seq);
  }

  private linkOf(replica: string, seq: number): string | undefined {
    const event = this.log.get(replica)?.get(seq);
    if (event) return linkAfter(event.prev, event.hash);
    const range = withheldAt(this.ranges, replica, seq);
    return range ? rangeLink(range, seq) : undefined;
  }

  private read(ids: ReadonlySet<string> | undefined): readonly LedgerEvent[] {
    const events = [...(ids ?? [])].flatMap((id) => this.byId.get(id) ?? []);
    return events.sort((left, right) => compareText(left.clock, right.clock));
  }

  private label(event: LedgerEvent): void {
    const { id } = event;
    this.byId.set(id, event);
    const subject = eventSubject(event.body);
    if (subject) link(this.subjects, subject, id);
    for (const hash of eventBlobs(event.body)) link(this.blobRefs, hash, id);
    for (const parent of eventParents(event.body)) link(this.links, parent, id);
  }

  private unlabel(event: LedgerEvent): void {
    const { id } = event;
    for (const map of [this.subjects, this.links]) for (const ids of map.values()) ids.delete(id);
  }

  private forget(replica: string, seq: number, dropBlobs: boolean): void {
    const events = this.log.get(replica);
    const event = events?.get(seq);
    if (!events || !event) return;
    events.delete(seq);
    this.byId.delete(event.id);
    this.subjects.get(eventSubject(event.body))?.delete(event.id);
    for (const parent of eventParents(event.body)) this.links.get(parent)?.delete(event.id);
    for (const hash of eventBlobs(event.body)) {
      const refs = this.blobRefs.get(hash);
      refs?.delete(event.id);
      if (dropBlobs && !refs?.size) this.blobData.delete(hash);
    }
  }

  private truncate(replica: string, from: number): void {
    for (const seq of [...(this.log.get(replica)?.keys() ?? [])]) if (seq >= from) this.forget(replica, seq, false);
    this.ranges = this.ranges.flatMap((range) => {
      if (range.replica !== replica || range.last < from) return [range];
      return range.first < from ? [sliceRange(range, range.first, from - 1)] : [];
    });
    if (from <= 1) this.last.delete(replica);
    else this.last.set(replica, Math.min(this.last.get(replica) ?? 0, from - 1));
  }
}

function link(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key);
  if (values) values.add(value);
  else map.set(key, new Set([value]));
}
