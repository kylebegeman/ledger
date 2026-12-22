import { LedgerError } from "../machine.js";
import { compareEvents, compareText } from "./identity.js";
import type { LedgerEvent } from "./model.js";
import {
  addId,
  blobName,
  emptySum,
  entryPart,
  eventBlobs,
  eventNames,
  storeConflict,
  type LedgerCompactOptions,
  type LedgerCompactResult,
  type LedgerEntry,
  type LedgerEntryState,
  type LedgerFindQuery,
  type LedgerFoundRow,
  type LedgerIndexRow,
  type LedgerIndexScope,
  type LedgerStore,
  type LedgerStoreBatch,
  type LedgerStoredBlob,
  type LedgerStoreStats,
  type LedgerSum,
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
  /** By id, in the order of their positions, since an entry that changes is put back at the end. */
  protected readonly log = new Map<string, LedgerEntry>();
  protected readonly blobData = new Map<string, StoredBlob>();
  protected position = 0;
  /** Counts the states this process has seen. */
  protected states = 0;

  private readonly names = new Map<string, Set<string>>();
  /** Ids in each part, and what they add up to. */
  private readonly members = new Map<string, { sum: LedgerSum; readonly ids: Set<string> }>();
  private readonly index: Readonly<Record<LedgerIndexScope, Map<string, LedgerIndexRow>>> = {
    activity: new Map(),
    record: new Map(),
  };

  async generation(): Promise<number> {
    return this.states;
  }

  async meta(key: string): Promise<string | undefined> {
    return this.metadata.get(key);
  }

  async event(id: string): Promise<LedgerEvent | undefined> {
    return this.log.get(id)?.event;
  }

  async known(ids: readonly string[]): Promise<ReadonlyMap<string, LedgerEntryState>> {
    return new Map(
      ids.flatMap((id) => {
        const entry = this.log.get(id);
        return entry ? [[id, entry.event ? "held" : "erased"] as const] : [];
      }),
    );
  }

  async entries(after: number, limit: number): Promise<readonly LedgerEntry[]> {
    const found: LedgerEntry[] = [];
    if (after >= this.position) return found;
    for (const entry of this.log.values()) {
      if (found.length >= limit) break;
      if (entry.position > after) found.push(entry);
    }
    return found;
  }

  async last(): Promise<number> {
    return this.position;
  }

  async named(name: string, limit = Infinity): Promise<readonly LedgerEvent[]> {
    const events = [...(this.names.get(name) ?? [])].flatMap((id) => this.log.get(id)?.event ?? []).sort(compareEvents);
    return limit === Infinity ? events : events.slice(0, limit);
  }

  async parts(): Promise<ReadonlyMap<string, LedgerSum>> {
    return new Map([...this.members].map(([part, { sum }]) => [part, sum] as const).sort(([left], [right]) => compareText(left, right)));
  }

  async idsIn(part: string, bounds: { readonly from?: string; readonly before?: string } = {}): Promise<readonly string[]> {
    const { from = "", before = "~" } = bounds;
    return [...(this.members.get(part)?.ids ?? [])]
      .map((id) => ({ id, clock: this.log.get(id)?.event?.clock ?? "" }))
      .filter(({ clock }) => clock >= from && clock < before)
      .sort(compareEvents)
      .map(({ id }) => id);
  }

  async find(query: LedgerFindQuery): Promise<readonly LedgerFoundRow[]> {
    const tokens = query.tokens ?? [];
    const direction = query.order === "oldest" ? 1 : -1;
    const { after } = query;
    const matches = [...this.index[query.scope].values()].filter((row) => {
      if (query.from !== undefined && row.clock < query.from) return false;
      if (query.before !== undefined && row.clock >= query.before) return false;
      if (after && direction * compareEvents(row, after) <= 0) return false;
      if (query.all && !query.all.every((term) => row.terms.includes(term))) return false;
      if (query.any && !query.any.every((group) => group.some((term) => row.terms.includes(term)))) return false;
      if (tokens.length === 0) return true;
      const has = (token: string): boolean => row.tokens.some((candidate) => candidate.startsWith(token));
      return query.match === "any" ? tokens.some(has) : tokens.every(has);
    });
    return matches.sort((left, right) => direction * compareEvents(left, right)).slice(0, query.limit);
  }

  async document(id: string): Promise<string | undefined> {
    return this.index.record.get(id)?.doc;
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
        referenced: (this.names.get(blobName(hash))?.size ?? 0) > 0,
      }))
      .sort((left, right) => compareText(left.clock, right.clock) || compareText(left.hash, right.hash));
  }

  async stats(): Promise<LedgerStoreStats> {
    let events = 0;
    let bytes = 0;
    for (const { event } of this.log.values()) {
      if (!event) continue;
      events += 1;
      bytes += JSON.stringify(event).length;
    }
    const blobBytes = [...this.blobData.values()].reduce((sum, blob) => sum + blob.data.byteLength, 0);
    return {
      bytes: bytes + blobBytes,
      events,
      erased: this.log.size - events,
      activity: this.index.activity.size,
      records: this.index.record.size,
      blobs: this.blobData.size,
      blobBytes,
    };
  }

  async commit(batch: LedgerStoreBatch): Promise<number> {
    this.check(batch);
    this.apply(batch);
    this.states += 1;
    return this.states;
  }

  async compact({ generation }: LedgerCompactOptions): Promise<LedgerCompactResult> {
    return { generation, clean: true };
  }

  async close(): Promise<void> {}

  /** Fail before anything changes, so a rejected batch leaves no trace. */
  protected check(batch: LedgerStoreBatch): void {
    if (batch.generation !== this.states) throw storeConflict();
    for (const { id } of batch.events ?? []) {
      if (this.log.has(id)) throw new LedgerError("integrity-baseline-invalid", `${id} is already stored`);
    }
  }

  protected apply(batch: Omit<LedgerStoreBatch, "generation">): void {
    for (const event of batch.events ?? []) this.put(event.id, event);
    for (const id of batch.erase ?? []) {
      const entry = this.log.get(id);
      if (entry && !entry.event) continue;
      this.forget(id);
      this.put(id);
    }
    for (const id of batch.drop ?? []) this.forget(id);
    for (const event of batch.relabel ?? []) {
      this.unlabel(event);
      this.label(event);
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
    for (const map of [this.metadata, this.log, this.blobData, this.names, this.members, this.index.activity, this.index.record]) map.clear();
    this.position = 0;
  }

  /** Add an entry at the end, or where a rewritten file says it was. */
  protected put(id: string, event?: LedgerEvent, position = this.position + 1): void {
    this.position = Math.max(this.position, position);
    this.log.set(id, { position, id, ...(event ? { event } : {}) });
    this.member(entryPart(id, event), id, 1);
    if (event) for (const name of eventNames(event.body)) link(this.names, name, id);
  }

  private member(part: string, id: string, sign: 1 | -1): void {
    const members = this.members.get(part) ?? { sum: emptySum, ids: new Set() };
    members.sum = addId(members.sum, id, sign);
    if (sign === 1) members.ids.add(id);
    else members.ids.delete(id);
    if (members.ids.size > 0) this.members.set(part, members);
    else this.members.delete(part);
  }

  private label(event: LedgerEvent): void {
    this.member(entryPart(event.id, event), event.id, 1);
    for (const name of eventNames(event.body)) link(this.names, name, event.id);
  }

  private unlabel({ id }: LedgerEvent): void {
    for (const [part, { ids }] of this.members) if (ids.has(id)) this.member(part, id, -1);
    for (const ids of this.names.values()) ids.delete(id);
  }

  private forget(id: string): void {
    const event = this.log.get(id)?.event;
    if (!event) return;
    this.log.delete(id);
    this.member(entryPart(id, event), id, -1);
    for (const name of eventNames(event.body)) {
      const ids = this.names.get(name);
      ids?.delete(id);
      if (ids?.size === 0) this.names.delete(name);
    }
    for (const hash of eventBlobs(event.body)) if (!this.names.has(blobName(hash))) this.blobData.delete(hash);
  }
}

function link(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key);
  if (values) values.add(value);
  else map.set(key, new Set([value]));
}
