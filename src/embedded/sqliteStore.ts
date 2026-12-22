import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { LedgerError } from "../machine.js";
import type { LedgerEvent } from "./model.js";
import {
  addId,
  blobName,
  emptySum,
  entryPart,
  eventBlobs,
  eventNames,
  parseSum,
  storeConflict,
  sumText,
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

const schemaVersion = 1;

const schema = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE log (
  position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, part TEXT NOT NULL, clock TEXT NOT NULL, json TEXT
);
CREATE INDEX log_part ON log (part, clock, id);
CREATE TABLE names (name TEXT NOT NULL, clock TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (name, clock, id)) WITHOUT ROWID;
CREATE TABLE parts (part TEXT PRIMARY KEY, sum TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE entries (
  entry INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL, clock TEXT NOT NULL, doc TEXT,
  UNIQUE (scope, id)
);
CREATE INDEX entries_clock ON entries (scope, clock, id);
CREATE TABLE terms (term TEXT NOT NULL, entry INTEGER NOT NULL, PRIMARY KEY (term, entry)) WITHOUT ROWID;
CREATE INDEX terms_entry ON terms (entry);
CREATE VIRTUAL TABLE search USING fts5(tokens, content='', contentless_delete=1, detail=none);
CREATE TABLE blobs (hash TEXT PRIMARY KEY, clock TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL);
`;

export interface SqliteLedgerStoreOptions {
  /** Database file, or `:memory:`. Created with owner-only permissions. */
  readonly path: string;
  /** How long a write waits for another process. */
  readonly busyTimeoutMs?: number;
}

/** Fewer rows than this are looked up by term and then sorted. More are read in order until there are enough. */
const rareTermRows = 2_000;

/** Open a Ledger stored in one SQLite file through Node's built-in driver. */
export function openSqliteStore(options: SqliteLedgerStoreOptions): LedgerStore {
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    throw new LedgerError("operational-error", "This Node version has no node:sqlite; use the file store instead");
  }
  if (options.path !== ":memory:") mkdirSync(path.dirname(options.path), { recursive: true, mode: 0o700 });
  const database = new sqlite.DatabaseSync(options.path);
  const busyTimeoutMs = Math.max(0, Math.floor(options.busyTimeoutMs ?? 5_000));
  try {
    if (options.path !== ":memory:" && process.platform !== "win32") chmodSync(options.path, 0o600);
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    prepareSchema(database);
  } catch (error) {
    database.close();
    throw error;
  }
  return new SqliteLedgerStore(database, busyTimeoutMs);
}

function prepareSchema(database: DatabaseSync): void {
  const version = (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version > schemaVersion) {
    throw new LedgerError("operational-error", `This Ledger was written by a newer version (format ${version})`, {
      found: version,
      supported: schemaVersion,
    });
  }
  // Auto-vacuum has to be chosen before the first table exists.
  if (version === 0) database.exec("PRAGMA auto_vacuum = INCREMENTAL");
  database.exec("PRAGMA journal_mode = WAL");
  // Other computers are told how far this one got, so a commit reaches the disk before anyone hears of it.
  database.exec("PRAGMA synchronous = FULL");
  // Ids are hashes, so they land all over their indexes. SQLite's usual 2 MB would read most pages again and again.
  database.exec("PRAGMA cache_size = -32768");
  // Erased history is overwritten rather than left in free pages.
  database.exec("PRAGMA secure_delete = ON");
  if (version === schemaVersion) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    const current = (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (current === 0) database.exec(`${schema} PRAGMA user_version = ${schemaVersion};`);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

class SqliteLedgerStore implements LedgerStore {
  readonly kind = "sqlite";
  readonly durableIndex = true;
  private readonly statements = new Map<string, StatementSync>();

  constructor(
    private readonly database: DatabaseSync,
    private readonly busyTimeoutMs: number,
  ) {}

  async generation(): Promise<number> {
    return this.storedGeneration();
  }

  async meta(key: string): Promise<string | undefined> {
    return (this.sql("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  async event(id: string): Promise<LedgerEvent | undefined> {
    const row = this.sql("SELECT json FROM log WHERE id = ? AND json IS NOT NULL").get(id);
    return row ? parse(row) : undefined;
  }

  async known(ids: readonly string[]): Promise<ReadonlyMap<string, LedgerEntryState>> {
    const states = new Map<string, LedgerEntryState>();
    for (const id of ids) {
      const part = this.partOf(id);
      if (part !== undefined) states.set(id, part.startsWith("x") ? "erased" : "held");
    }
    return states;
  }

  async entries(after: number, limit: number): Promise<readonly LedgerEntry[]> {
    const rows = this.sql("SELECT position, id, json FROM log WHERE position > ? ORDER BY position LIMIT ?").all(after, limit);
    return (rows as unknown as readonly { position: number; id: string; json: string | null }[]).map(({ position, id, json }) => ({
      position,
      id,
      ...(json === null ? {} : { event: JSON.parse(json) as LedgerEvent }),
    }));
  }

  async last(): Promise<number> {
    const row = this.sql("SELECT seq FROM sqlite_sequence WHERE name = 'log'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  async named(name: string, limit = -1): Promise<readonly LedgerEvent[]> {
    return this.sql("SELECT l.json FROM names n JOIN log l ON l.id = n.id WHERE n.name = ? ORDER BY n.clock, n.id LIMIT ?").all(name, limit).map(parse);
  }

  async parts(): Promise<ReadonlyMap<string, LedgerSum>> {
    const rows = this.sql("SELECT part, sum FROM parts ORDER BY part").all() as unknown as readonly { part: string; sum: string }[];
    return new Map(rows.map(({ part, sum }) => [part, parseSum(sum)]));
  }

  async idsIn(part: string, bounds: { readonly from?: string; readonly before?: string } = {}): Promise<readonly string[]> {
    const rows = this.sql("SELECT id FROM log WHERE part = ? AND clock >= ? AND clock < ? ORDER BY clock, id").all(part, bounds.from ?? "", bounds.before ?? "~");
    return (rows as unknown as readonly { id: string }[]).map(({ id }) => id);
  }

  async find(query: LedgerFindQuery): Promise<readonly LedgerFoundRow[]> {
    const groups = [...(query.all ?? []).map((term) => [term]), ...(query.any ?? [])];
    const { rarest, least } = this.rarest(groups);
    if (least === 0) return [];
    // The plus sign keeps SQLite from reading every row in order to find a few.
    const where = [`${rarest === undefined ? "e.scope" : "+e.scope"} = ?`];
    const values: SQLInputValue[] = [query.scope];
    for (const [position, group] of groups.entries()) {
      const terms = marks(group);
      where.push(
        position === rarest ? `e.entry IN (SELECT entry FROM terms WHERE term IN (${terms}))` : `EXISTS (SELECT 1 FROM terms t WHERE t.term IN (${terms}) AND t.entry = e.entry)`,
      );
      values.push(...group);
    }
    const tokens = query.tokens ?? [];
    if (tokens.length > 0) {
      where.push("e.entry IN (SELECT rowid FROM search WHERE search MATCH ?)");
      values.push(tokens.map((token) => `"${token.replaceAll('"', "")}"*`).join(query.match === "any" ? " OR " : " AND "));
    }
    if (query.from !== undefined) {
      where.push("e.clock >= ?");
      values.push(query.from);
    }
    if (query.before !== undefined) {
      where.push("e.clock < ?");
      values.push(query.before);
    }
    if (query.after) {
      where.push(`(e.clock, e.id) ${query.order === "oldest" ? ">" : "<"} (?, ?)`);
      values.push(query.after.clock, query.after.id);
    }
    const direction = query.order === "oldest" ? "ASC" : "DESC";
    // The number of terms varies, so these statements are prepared per call rather than cached.
    const rows = this.database
      .prepare(`SELECT e.id, e.clock, e.doc FROM entries e WHERE ${where.join(" AND ")} ORDER BY e.clock ${direction}, e.id ${direction} LIMIT ?`)
      .all(...values, query.limit) as unknown as readonly { id: string; clock: string; doc: string | null }[];
    return rows.map(({ id, clock, doc }) => ({ id, clock, ...(doc === null ? {} : { doc }) }));
  }

  async document(id: string): Promise<string | undefined> {
    const row = this.sql("SELECT doc FROM entries WHERE scope = 'record' AND id = ?").get(id) as { doc: string | null } | undefined;
    return row?.doc ?? undefined;
  }

  /** The group of terms with the fewest rows, unless even that one has many. */
  private rarest(groups: readonly (readonly string[])[]): { readonly rarest?: number; readonly least: number } {
    let rarest: number | undefined;
    let least = rareTermRows;
    for (const [position, group] of groups.entries()) {
      const count = this.database.prepare(`SELECT COUNT(*) AS value FROM (SELECT 1 FROM terms WHERE term IN (${marks(group)}) LIMIT ${least})`);
      const { value } = count.get(...group) as { value: number };
      if (value < least) [rarest, least] = [position, value];
    }
    return { least, ...(rarest === undefined ? {} : { rarest }) };
  }

  async terms(scope: LedgerIndexScope, prefix: string, limit: number): Promise<readonly LedgerTermCount[]> {
    return this.sql(
      "SELECT t.term AS term, COUNT(*) AS count FROM terms t JOIN entries e ON e.entry = t.entry " +
        "WHERE t.term >= ? AND t.term < ? AND e.scope = ? GROUP BY t.term ORDER BY count DESC, t.term LIMIT ?",
    ).all(prefix, `${prefix}\u{10ffff}`, scope, limit) as unknown as readonly LedgerTermCount[];
  }

  async blob(hash: string): Promise<Uint8Array | undefined> {
    const row = this.sql("SELECT data FROM blobs WHERE hash = ?").get(hash) as { data: Uint8Array } | undefined;
    return row ? inflateRawSync(row.data) : undefined;
  }

  async blobs(): Promise<readonly LedgerStoredBlob[]> {
    const rows = this.sql(
      "SELECT hash, clock, LENGTH(data) AS bytes, EXISTS (SELECT 1 FROM names WHERE name = 'blob:' || blobs.hash) AS referenced " +
        "FROM blobs ORDER BY clock, hash",
    ).all() as unknown as readonly { hash: string; clock: string; bytes: number; referenced: number }[];
    return rows.map((row) => ({ ...row, referenced: row.referenced === 1 }));
  }

  async stats(): Promise<LedgerStoreStats> {
    const number = (sql: string, key: string): number =>
      Number((this.sql(sql).get() as Record<string, number | bigint | null>)[key] ?? 0);
    const pages = number("PRAGMA page_count", "page_count") - number("PRAGMA freelist_count", "freelist_count");
    return {
      bytes: pages * number("PRAGMA page_size", "page_size"),
      events: number("SELECT COUNT(*) AS value FROM log WHERE part < 'x'", "value"),
      erased: number("SELECT COUNT(*) AS value FROM log WHERE part >= 'x'", "value"),
      activity: number("SELECT COUNT(*) AS value FROM entries WHERE scope = 'activity'", "value"),
      records: number("SELECT COUNT(*) AS value FROM entries WHERE scope = 'record'", "value"),
      blobs: number("SELECT COUNT(*) AS value FROM blobs", "value"),
      blobBytes: number("SELECT SUM(LENGTH(data)) AS value FROM blobs", "value"),
    };
  }

  async commit(batch: LedgerStoreBatch): Promise<number> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      if (this.storedGeneration() !== batch.generation) throw storeConflict();
      this.apply(batch);
      this.putMeta("generation", String(batch.generation + 1));
      this.database.exec("COMMIT");
      return batch.generation + 1;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  async compact(options: LedgerCompactOptions): Promise<LedgerCompactResult> {
    // This can be tried again, so it waits only a moment for another process and does not hold up the application's thread.
    this.database.exec(`PRAGMA busy_timeout = ${Math.min(200, this.busyTimeoutMs)}`);
    try {
      this.database.exec("INSERT INTO search(search) VALUES ('optimize')");
      // Search pages keep words of removed rows in their unused space; only a rewrite clears them.
      this.database.exec(options.scrub ? "VACUUM" : "PRAGMA incremental_vacuum");
      // Old pages stay in the write-ahead log while another process reads from it.
      const { busy } = this.database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
      return { generation: options.generation, clean: busy === 0 };
    } catch (error) {
      if (!isBusy(error)) throw error;
      return { generation: options.generation, clean: false };
    } finally {
      this.database.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
    }
  }

  async close(): Promise<void> {
    if (!this.database.isOpen) return;
    this.statements.clear();
    this.database.close();
  }

  private apply(batch: LedgerStoreBatch): void {
    const sums = new Map<string, LedgerSum>();
    const put = this.sql("INSERT INTO log (id, part, clock, json) VALUES (?, ?, ?, ?)");
    const add = (id: string, event?: LedgerEvent): void => {
      const part = entryPart(id, event);
      put.run(id, part, event?.clock ?? "", event ? JSON.stringify(event) : null);
      this.count(sums, part, id, 1);
      if (event) this.label(event);
    };
    for (const event of batch.events ?? []) add(event.id, event);
    for (const id of batch.erase ?? []) if (this.remove(sums, id) !== "erased") add(id);
    for (const id of batch.drop ?? []) this.remove(sums, id);
    const relabel = batch.relabel ?? [];
    // Another version may have filed these under names this one does not know, so look for the ids themselves.
    if (relabel.length > 0) this.sql("DELETE FROM names WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(relabel.map((event) => event.id)));
    for (const event of relabel) {
      const part = entryPart(event.id, event);
      this.count(sums, this.partOf(event.id) as string, event.id, -1);
      this.count(sums, part, event.id, 1);
      this.sql("UPDATE log SET part = ? WHERE id = ?").run(part, event.id);
      this.label(event);
    }
    for (const [part, sum] of sums) {
      if (sum.every((value) => value === 0)) this.sql("DELETE FROM parts WHERE part = ?").run(part);
      else this.sql("INSERT INTO parts (part, sum) VALUES (?, ?) ON CONFLICT (part) DO UPDATE SET sum = excluded.sum").run(part, sumText(sum));
    }
    if (batch.clearIndex) {
      this.database.exec("DELETE FROM terms; DELETE FROM entries; INSERT INTO search(search) VALUES ('delete-all')");
    }
    for (const row of batch.unindex ?? []) this.removeEntry(row.scope, row.id);
    for (const row of batch.index ?? []) this.putEntry(row);
    const touchBlob = this.sql("UPDATE blobs SET clock = MAX(clock, ?) WHERE hash = ?");
    const putBlob = this.sql("INSERT INTO blobs (hash, clock, bytes, data) VALUES (?, ?, ?, ?)");
    for (const blob of batch.blobs ?? []) {
      if (touchBlob.run(blob.clock, blob.hash).changes > 0) continue;
      putBlob.run(blob.hash, blob.clock, blob.data.byteLength, deflateRawSync(blob.data));
    }
    for (const hash of batch.dropBlobs ?? []) this.sql("DELETE FROM blobs WHERE hash = ?").run(hash);
    for (const [key, value] of Object.entries(batch.meta ?? {})) {
      if (value === null) this.sql("DELETE FROM meta WHERE key = ?").run(key);
      else this.putMeta(key, value);
    }
  }

  private storedGeneration(): number {
    const row = this.sql("SELECT value FROM meta WHERE key = 'generation'").get() as { value: string } | undefined;
    return Number(row?.value ?? 0);
  }

  private putMeta(key: string, value: string): void {
    this.sql("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  private label(event: LedgerEvent): void {
    const put = this.sql("INSERT INTO names (name, clock, id) VALUES (?, ?, ?)");
    for (const name of eventNames(event.body)) put.run(name, event.clock, event.id);
  }

  private count(sums: Map<string, LedgerSum>, part: string, id: string, sign: 1 | -1): void {
    let sum = sums.get(part);
    if (!sum) {
      const row = this.sql("SELECT sum FROM parts WHERE part = ?").get(part) as { sum: string } | undefined;
      sum = row ? parseSum(row.sum) : emptySum;
    }
    sums.set(part, addId(sum, id, sign));
  }

  private partOf(id: string): string | undefined {
    return (this.sql("SELECT part FROM log WHERE id = ?").get(id) as { part: string } | undefined)?.part;
  }

  /** Take an event out, with the blobs only it refers to. One that is erased already stays where it is. */
  private remove(sums: Map<string, LedgerSum>, id: string): LedgerEntryState | undefined {
    const row = this.sql("SELECT part, json FROM log WHERE id = ?").get(id) as { part: string; json: string | null } | undefined;
    if (!row) return undefined;
    if (row.json === null) return "erased";
    const event = JSON.parse(row.json) as LedgerEvent;
    for (const name of eventNames(event.body)) this.sql("DELETE FROM names WHERE name = ? AND clock = ? AND id = ?").run(name, event.clock, id);
    this.sql("DELETE FROM log WHERE id = ?").run(id);
    this.count(sums, row.part, id, -1);
    for (const hash of eventBlobs(event.body)) {
      if (!this.sql("SELECT 1 FROM names WHERE name = ? LIMIT 1").get(blobName(hash))) this.sql("DELETE FROM blobs WHERE hash = ?").run(hash);
    }
    return "held";
  }

  private putEntry(row: LedgerIndexRow): void {
    this.removeEntry(row.scope, row.id);
    const { lastInsertRowid } = this.sql("INSERT INTO entries (scope, id, clock, doc) VALUES (?, ?, ?, ?)").run(
      row.scope,
      row.id,
      row.clock,
      row.doc ?? null,
    );
    const putTerm = this.sql("INSERT OR IGNORE INTO terms (term, entry) VALUES (?, ?)");
    for (const term of row.terms) putTerm.run(term, lastInsertRowid);
    this.sql("INSERT INTO search (rowid, tokens) VALUES (?, ?)").run(lastInsertRowid, row.tokens.join(" "));
  }

  private removeEntry(scope: LedgerIndexScope, id: string): void {
    const found = this.sql("SELECT entry FROM entries WHERE scope = ? AND id = ?").get(scope, id) as
      | { entry: number }
      | undefined;
    if (!found) return;
    this.sql("DELETE FROM terms WHERE entry = ?").run(found.entry);
    this.sql("DELETE FROM search WHERE rowid = ?").run(found.entry);
    this.sql("DELETE FROM entries WHERE entry = ?").run(found.entry);
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.database.prepare(text)));
    return statement;
  }
}

/** Placeholders for a list of values. */
function marks(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/** Whether another connection holds the file: SQLITE_BUSY or SQLITE_LOCKED, with whatever detail in the higher bits. */
function isBusy(error: unknown): boolean {
  const code = Number((error as { readonly errcode?: unknown } | undefined)?.errcode) & 0xff;
  return code === 5 || code === 6;
}

function parse(row: unknown): LedgerEvent {
  return JSON.parse((row as { json: string }).json) as LedgerEvent;
}
