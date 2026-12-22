import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { LedgerError } from "../machine.js";
import { linkAfter } from "./identity.js";
import type { LedgerEvent, LedgerHeads, LedgerWithheldRange } from "./model.js";
import {
  eventBlobs,
  eventParents,
  eventSubject,
  mergeRanges,
  rangeLink,
  sliceRange,
  storeConflict,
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

const schemaVersion = 1;
const rangeColumns = 'SELECT replica, first, last, reason, prior AS "from", hashes FROM withheld';

const schema = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE heads (replica TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE events (
  replica TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, clock TEXT NOT NULL, subject TEXT NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (replica, seq)
);
CREATE INDEX events_subject ON events (subject, clock) WHERE subject <> '';
CREATE TABLE withheld (
  replica TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, reason TEXT NOT NULL,
  prior TEXT NOT NULL, hashes TEXT NOT NULL,
  PRIMARY KEY (replica, first)
);
CREATE TABLE erased (replica TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (replica, seq)) WITHOUT ROWID;
CREATE INDEX erased_id ON erased (id);
CREATE TABLE links (parent TEXT NOT NULL, child TEXT NOT NULL, PRIMARY KEY (parent, child)) WITHOUT ROWID;
CREATE INDEX links_child ON links (child);
CREATE TABLE entries (
  entry INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL, clock TEXT NOT NULL, doc TEXT,
  UNIQUE (scope, id)
);
CREATE INDEX entries_clock ON entries (scope, clock, id);
CREATE TABLE terms (term TEXT NOT NULL, entry INTEGER NOT NULL, PRIMARY KEY (term, entry)) WITHOUT ROWID;
CREATE INDEX terms_entry ON terms (entry);
CREATE VIRTUAL TABLE search USING fts5(tokens, content='', contentless_delete=1, detail=none);
CREATE TABLE blobs (hash TEXT PRIMARY KEY, clock TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL);
CREATE TABLE blob_refs (hash TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY (hash, event)) WITHOUT ROWID;
CREATE INDEX blob_refs_event ON blob_refs (event);
`;

export interface SqliteLedgerStoreOptions {
  /** Database file, or `:memory:`. Created with owner-only permissions. */
  readonly path: string;
  /** How long a write waits for another process. */
  readonly busyTimeoutMs?: number;
}

/** Open a Ledger stored in one SQLite file through Node's built-in driver. */
export function openSqliteStore(options: SqliteLedgerStoreOptions): LedgerStore {
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    throw new LedgerError("operational-error", "This Node version has no node:sqlite; use the file store instead");
  }
  if (options.path !== ":memory:") mkdirSync(path.dirname(options.path), { recursive: true, mode: 0o700 });
  const database = new sqlite.DatabaseSync(options.path);
  try {
    if (options.path !== ":memory:" && process.platform !== "win32") chmodSync(options.path, 0o600);
    database.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5_000))}`);
    prepareSchema(database);
  } catch (error) {
    database.close();
    throw error;
  }
  return new SqliteLedgerStore(database);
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
  // A lost commit could reuse a sequence number the host already has, so commits reach the disk.
  database.exec("PRAGMA synchronous = FULL");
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

  constructor(private readonly database: DatabaseSync) {}

  async generation(): Promise<number> {
    return this.storedGeneration();
  }

  async meta(key: string): Promise<string | undefined> {
    return (this.sql("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  async heads(): Promise<LedgerHeads> {
    const rows = this.sql("SELECT replica, seq FROM heads ORDER BY replica").all() as unknown as readonly {
      replica: string;
      seq: number;
    }[];
    return Object.fromEntries(rows.map(({ replica, seq }) => [replica, { seq, link: this.linkOf(replica, seq) ?? "" }]));
  }

  async linkAt(replica: string, seq: number): Promise<string | undefined> {
    return this.linkOf(replica, seq);
  }

  async event(id: string): Promise<LedgerEvent | undefined> {
    const row = this.sql("SELECT json FROM events WHERE id = ?").get(id);
    return row ? parse(row) : undefined;
  }

  async events(replica: string, after: number, limit: number): Promise<readonly LedgerEvent[]> {
    return this.sql("SELECT json FROM events WHERE replica = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(replica, after, limit)
      .map(parse);
  }

  async about(subject: string): Promise<readonly LedgerEvent[]> {
    if (!subject) return [];
    return this.sql("SELECT json FROM events WHERE subject = ? AND subject <> '' ORDER BY clock").all(subject).map(parse);
  }

  async children(event: string): Promise<readonly LedgerEvent[]> {
    return this.sql("SELECT e.json FROM links l JOIN events e ON e.id = l.child WHERE l.parent = ? ORDER BY e.clock").all(event).map(parse);
  }

  async withheld(replica?: string): Promise<readonly LedgerWithheldRange[]> {
    return this.readRanges(replica);
  }

  async erased(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const known = this.sql("SELECT 1 FROM erased WHERE id = ?");
    return new Set(ids.filter((id) => known.get(id) !== undefined));
  }

  async find(query: LedgerFindQuery): Promise<readonly LedgerIndexRow[]> {
    const where = ["e.scope = ?"];
    const values: SQLInputValue[] = [query.scope];
    for (const term of query.all ?? []) {
      where.push("EXISTS (SELECT 1 FROM terms t WHERE t.term = ? AND t.entry = e.entry)");
      values.push(term);
    }
    if (query.any) {
      if (query.any.length === 0) return [];
      where.push(`e.entry IN (SELECT entry FROM terms WHERE term IN (${query.any.map(() => "?").join(", ")}))`);
      values.push(...query.any);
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
    const direction = query.order === "oldest" ? "ASC" : "DESC";
    // The number of terms varies, so these statements are prepared per call rather than cached.
    const rows = this.database
      .prepare(
        `SELECT e.entry, e.id, e.clock, e.doc FROM entries e WHERE ${where.join(" AND ")} ` +
          `ORDER BY e.clock ${direction}, e.id ${direction} LIMIT ?`,
      )
      .all(...values, query.limit) as unknown as readonly { entry: number; id: string; clock: string; doc: string | null }[];
    const terms = this.sql("SELECT term FROM terms WHERE entry = ? ORDER BY term");
    return rows.map((row) => ({
      scope: query.scope,
      id: row.id,
      clock: row.clock,
      terms: (terms.all(row.entry) as unknown as readonly { term: string }[]).map((item) => item.term),
      tokens: [],
      ...(row.doc === null ? {} : { doc: row.doc }),
    }));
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
      "SELECT hash, clock, LENGTH(data) AS bytes, EXISTS (SELECT 1 FROM blob_refs r WHERE r.hash = blobs.hash) AS referenced " +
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
      events: number("SELECT COUNT(*) AS value FROM events", "value"),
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

  async compact(options: LedgerCompactOptions): Promise<number> {
    this.database.exec("INSERT INTO search(search) VALUES ('optimize')");
    // Search pages keep words of removed rows in their unused space; only a rewrite clears them.
    this.database.exec(options.scrub ? "VACUUM" : "PRAGMA incremental_vacuum");
    this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return options.generation;
  }

  async close(): Promise<void> {
    if (!this.database.isOpen) return;
    this.statements.clear();
    this.database.close();
  }

  private apply(batch: LedgerStoreBatch): void {
    for (const cut of batch.truncate ?? []) this.truncate(cut.replica, cut.from);
    const putEvent = this.sql("INSERT INTO events (replica, seq, id, clock, subject, json) VALUES (?, ?, ?, ?, ?, ?)");
    for (const event of batch.events ?? []) {
      putEvent.run(event.replica, event.seq, event.id, event.clock, eventSubject(event.body), JSON.stringify(event));
      this.label(event);
      this.advance(event.replica, event.seq);
    }
    for (const event of batch.relabel ?? []) {
      this.sql("UPDATE events SET subject = ? WHERE id = ?").run(eventSubject(event.body), event.id);
      this.sql("DELETE FROM blob_refs WHERE event = ?").run(event.id);
      this.sql("DELETE FROM links WHERE child = ?").run(event.id);
      this.label(event);
    }
    this.withhold(batch.withhold ?? []);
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
    const { id } = event;
    for (const hash of eventBlobs(event.body)) this.sql("INSERT OR IGNORE INTO blob_refs (hash, event) VALUES (?, ?)").run(hash, id);
    for (const parent of eventParents(event.body)) this.sql("INSERT OR IGNORE INTO links (parent, child) VALUES (?, ?)").run(parent, id);
  }

  private linkOf(replica: string, seq: number): string | undefined {
    const event = this.sql(
      "SELECT json_extract(json, '$.prev') AS prev, json_extract(json, '$.hash') AS hash FROM events WHERE replica = ? AND seq = ?",
    ).get(replica, seq) as { prev: string | null; hash: string } | undefined;
    if (event) return linkAfter(event.prev ?? undefined, event.hash);
    const row = this.sql(`${rangeColumns} WHERE replica = ? AND first <= ? ORDER BY first DESC LIMIT 1`).get(replica, seq);
    const range = row ? (row as unknown as LedgerWithheldRange) : undefined;
    return range && seq <= range.last ? rangeLink(range, seq) : undefined;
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

  private withhold(ranges: readonly LedgerWithheldRange[], dropBlobs = true): void {
    const events = "(SELECT id FROM events WHERE replica = ? AND seq BETWEEN ? AND ?)";
    for (const range of ranges) {
      const span = [range.replica, range.first, range.last] as const;
      const hashes = this.sql(`SELECT DISTINCT hash FROM blob_refs WHERE event IN ${events}`).all(...span);
      this.sql(`DELETE FROM blob_refs WHERE event IN ${events}`).run(...span);
      this.sql(`DELETE FROM links WHERE child IN ${events}`).run(...span);
      for (const { hash } of dropBlobs ? (hashes as unknown as readonly { hash: string }[]) : []) {
        this.sql("DELETE FROM blobs WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM blob_refs r WHERE r.hash = blobs.hash)").run(hash);
      }
      this.sql("DELETE FROM events WHERE replica = ? AND seq BETWEEN ? AND ?").run(range.replica, range.first, range.last);
      this.advance(range.replica, range.last);
    }
    for (const replica of dropBlobs ? new Set(ranges.map((range) => range.replica)) : []) {
      const added = ranges.filter((range) => range.replica === replica);
      // Only the rows these ranges touch are read and rewritten, so expiring a long history stays cheap.
      const first = Math.min(...added.map((range) => range.first)) - 1;
      const last = Math.max(...added.map((range) => range.last)) + 1;
      const known = this.withIds(this.sql(`${rangeColumns} WHERE replica = ? AND last >= ? AND first <= ?`).all(replica, first, last));
      this.replaceRanges(replica, known, mergeRanges([...known, ...added]));
    }
  }

  private truncate(replica: string, from: number): void {
    const cut = this.readRanges(replica).filter((range) => range.last >= from);
    this.withhold([{ replica, first: from, last: Number.MAX_SAFE_INTEGER, reason: "expired", from: "", hashes: "" }], false);
    this.replaceRanges(replica, cut, cut.flatMap((range) => (range.first < from ? [sliceRange(range, range.first, from - 1)] : [])));
    if (from <= 1) this.sql("DELETE FROM heads WHERE replica = ?").run(replica);
    else this.sql("UPDATE heads SET seq = ? WHERE replica = ?").run(from - 1, replica);
  }

  private readRanges(replica?: string): readonly LedgerWithheldRange[] {
    return this.withIds(
      replica === undefined
        ? this.sql(`${rangeColumns} ORDER BY replica, first`).all()
        : this.sql(`${rangeColumns} WHERE replica = ? ORDER BY first`).all(replica),
    );
  }

  private withIds(rows: readonly unknown[]): readonly LedgerWithheldRange[] {
    return rows.map((row) => {
      const range = { ...(row as LedgerWithheldRange) };
      if (range.reason !== "erased") return range;
      const ids = this.sql("SELECT id FROM erased WHERE replica = ? AND seq BETWEEN ? AND ? ORDER BY seq").all(range.replica, range.first, range.last);
      return { ...range, ids: (ids as unknown as readonly { id: string }[]).map((item) => item.id) };
    });
  }

  private replaceRanges(replica: string, before: readonly LedgerWithheldRange[], after: readonly LedgerWithheldRange[]): void {
    for (const range of before) {
      this.sql("DELETE FROM withheld WHERE replica = ? AND first = ?").run(replica, range.first);
      this.sql("DELETE FROM erased WHERE replica = ? AND seq BETWEEN ? AND ?").run(replica, range.first, range.last);
    }
    const put = this.sql("INSERT INTO withheld (replica, first, last, reason, prior, hashes) VALUES (?, ?, ?, ?, ?, ?)");
    const putId = this.sql("INSERT INTO erased (replica, seq, id) VALUES (?, ?, ?)");
    for (const range of after) {
      put.run(range.replica, range.first, range.last, range.reason, range.from, range.hashes);
      for (const [index, id] of (range.ids ?? []).entries()) putId.run(range.replica, range.first + index, id);
    }
  }

  private advance(replica: string, seq: number): void {
    this.sql(
      "INSERT INTO heads (replica, seq) VALUES (?, ?) ON CONFLICT (replica) DO UPDATE SET seq = MAX(seq, excluded.seq)",
    ).run(replica, seq);
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.database.prepare(text)));
    return statement;
  }
}

function parse(row: unknown): LedgerEvent {
  return JSON.parse((row as { json: string }).json) as LedgerEvent;
}
