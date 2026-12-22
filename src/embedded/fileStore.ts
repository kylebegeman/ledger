import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { LedgerError } from "../machine.js";
import { canonicalJson, sha256 } from "./identity.js";
import { MemoryLedgerStore } from "./memoryStore.js";
import type { LedgerEvent } from "./model.js";
import { storeConflict, type LedgerCompactOptions, type LedgerCompactResult, type LedgerStore, type LedgerStoreBatch } from "./store.js";

const fileFormat = 1;

/** The parts of a batch that are history. The index is rebuilt from them. */
interface JournalLine {
  /** Written last by a rewrite: the highest position used so far. */
  readonly last?: number;
  /** Written by a rewrite: entries where they were. An erased one is its id alone. */
  readonly entries?: readonly (readonly [number, LedgerEvent | string])[];
  readonly events?: readonly LedgerEvent[];
  readonly erase?: readonly string[];
  readonly drop?: readonly string[];
  readonly blobs?: readonly { readonly hash: string; readonly clock: string; readonly data: string }[];
  readonly dropBlobs?: readonly string[];
  readonly meta?: Readonly<Record<string, string | null>>;
}

export interface FileLedgerStoreOptions {
  /** Journal file, one JSON line per commit. Created with owner-only permissions. */
  readonly path: string;
}

/**
 * A Ledger kept as a readable append-only file, for Node versions and tools
 * without SQLite. It is loaded into memory, so it suits small histories.
 */
export function openFileStore(options: FileLedgerStoreOptions): LedgerStore {
  return new FileLedgerStore(options.path);
}

class FileLedgerStore extends MemoryLedgerStore {
  override readonly kind = "file";
  override readonly durableIndex = false;
  /** Bytes of the journal this process has read or written, and the file they are in. */
  private size = 0;
  private inode = 0;
  private modified = 0;

  constructor(private readonly file: string) {
    super();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (this.leftovers().length > 0) this.locked(() => this.removeLeftovers());
    this.load();
  }

  /** Reads what another process wrote, so the caller always works from the current history. */
  override async generation(): Promise<number> {
    if (this.changedElsewhere()) this.reload();
    return this.states;
  }

  override async commit(batch: LedgerStoreBatch): Promise<number> {
    this.check(batch);
    const line = journalLine(batch);
    if (line) this.append([line]);
    this.apply(batch);
    // The index is this process's own, so a commit that only changes it is not news to others.
    if (line) this.states += 1;
    return this.states;
  }

  /** Rewrite the journal as the current state, without removed content. */
  override async compact(options: LedgerCompactOptions): Promise<LedgerCompactResult> {
    if (options.generation !== this.states) throw storeConflict();
    const entries = [...this.log.values()].map(({ position, id, event }) => [position, event ?? id] as const);
    const lines: JournalLine[] = [
      { meta: Object.fromEntries(this.metadata) },
      ...chunk(entries, 500).map((items) => ({ entries: items })),
      ...[...this.blobData].map(([hash, blob]) => ({
        blobs: [{ hash, clock: blob.clock, data: Buffer.from(blob.data).toString("base64") }],
      })),
      { last: this.position },
    ];
    const temporary = `${this.file}.${process.pid}.tmp`;
    this.locked(() => {
      // Someone else's commits are not in memory here, and a rewrite would drop them.
      if (this.changedElsewhere()) throw storeConflict();
      this.removeLeftovers();
      const content = Buffer.from(encode([{ format: fileFormat }, ...lines]));
      const handle = openSync(temporary, "w", 0o600);
      try {
        writeFully(handle, content, 0);
        fsyncSync(handle);
        if (fstatSync(handle).size !== content.length) throw new Error(`Could not write all of ${temporary}`);
      } catch (error) {
        removeQuietly(temporary);
        throw error;
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, this.file);
      this.remember(content.length);
    });
    return { generation: this.states, clean: true };
  }

  /** What killed processes left: rewrites that never finished, which can hold text that was erased since, and names for a lock. */
  private leftovers(): readonly string[] {
    const prefix = `${path.basename(this.file)}.`;
    return readdirSync(path.dirname(this.file))
      .filter((name) => {
        const [, rewrite, waiter] = (name.startsWith(prefix) && /^(?:(\d+\.tmp)|lock\.(\d+)-\d+)$/.exec(name.slice(prefix.length))) || [];
        return rewrite !== undefined || (waiter !== undefined && !isRunning(Number(waiter)));
      })
      .map((name) => path.join(path.dirname(this.file), name));
  }

  /** Whoever writes one holds the lock, so with the lock in hand they are all abandoned. */
  private removeLeftovers(): void {
    for (const file of this.leftovers()) removeQuietly(file);
  }

  private remember(size: number, { ino, mtimeMs } = statSync(this.file)): void {
    this.size = size;
    this.inode = ino;
    this.modified = mtimeMs;
  }

  private load(): void {
    let raw: Buffer;
    let before: Stats;
    try {
      // Looked at first, so a change while reading shows as one afterwards.
      before = statSync(this.file);
      raw = readFileSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return;
    }
    // A crash can leave a partial last line. It was never acknowledged, so it is dropped.
    const end = raw.lastIndexOf(10) + 1;
    const lines = raw.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
    for (const [index, line] of lines.entries()) {
      const entry = decode(line, this.file, index + 1);
      if (index === 0) {
        const format = (entry as { readonly format?: unknown }).format;
        if (format !== fileFormat) {
          throw new LedgerError("operational-error", `${this.file}: unsupported Ledger file format ${String(format)}`);
        }
        continue;
      }
      const journal = entry as JournalLine;
      for (const [position, item] of journal.entries ?? []) {
        if (typeof item === "string") this.put(item, undefined, position);
        else this.put(item.id, item, position);
      }
      this.apply({
        ...journal,
        blobs: journal.blobs?.map((blob) => ({ ...blob, data: Buffer.from(blob.data, "base64") })),
      });
      if (journal.last !== undefined) this.position = journal.last;
    }
    this.remember(end, before);
  }

  private append(lines: readonly JournalLine[]): void {
    this.locked(() => {
      if (this.changedElsewhere()) throw storeConflict();
      let written = this.size;
      const handle = openSync(this.file, this.size === 0 ? "w" : "r+", 0o600);
      try {
        const content = Buffer.from(encode(this.size === 0 ? [{ format: fileFormat }, ...lines] : lines));
        writeFully(handle, content, this.size);
        fsyncSync(handle);
        written = this.size + content.length;
      } finally {
        closeSync(handle);
      }
      this.remember(written);
    });
  }

  private reload(): void {
    this.reset();
    this.size = 0;
    // The file can hold as many commits as before and still be another one.
    this.states += 1;
    this.load();
  }

  /** Whether another process wrote since this one read the file. */
  private changedElsewhere(): boolean {
    let handle: number;
    try {
      handle = openSync(this.file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && this.size === 0) return false;
      throw error;
    }
    try {
      const { size, ino, mtimeMs } = fstatSync(handle);
      if (size === 0 && this.size === 0) return false;
      if (ino !== this.inode || size < this.size) return true;
      if (size === this.size) return mtimeMs !== this.modified;
      // A half-written last line from a crash is not history; the next append replaces it.
      return readFileSync(this.file).subarray(this.size).includes(10);
    } finally {
      closeSync(handle);
    }
  }

  private locked(run: () => void): void {
    const lock = `${this.file}.lock`;
    const owner = `${process.pid}:${threadId}`;
    const deadline = Date.now() + 5_000;
    while (!takeLock(lock, owner)) {
      if (breakAbandonedLock(lock, owner)) continue;
      if (Date.now() > deadline) {
        throw new LedgerError("workspace-write-locked", `Another process is writing ${this.file}`, { path: this.file });
      }
      // Asking often and at uneven times keeps a process that writes all the time from always getting it first.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1 + Math.random() * 9);
    }
    try {
      run();
    } finally {
      removeQuietly(lock);
    }
  }
}

function writeFully(handle: number, content: Uint8Array, position: number): void {
  for (let written = 0; written < content.length; ) {
    const count = writeSync(handle, content, written, content.length - written, position + written);
    if (count === 0) throw new Error("The disk accepted no more data");
    written += count;
  }
}

const waitingName = (lock: string, owner: string): string => `${lock}.${owner.replace(":", "-")}`;

/** Create the lock with its owner's name in it, unless someone has it. */
function takeLock(lock: string, owner: string): boolean {
  const named = waitingName(lock, owner);
  try {
    // A link appears whole. A file that is created and then written is empty for a moment, and a process can die in it.
    writeFileSync(named, owner, { mode: 0o600 });
    linkSync(named, lock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
  } finally {
    removeQuietly(named);
  }
  try {
    // Some file systems have no links.
    writeFileSync(lock, owner, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows reports a lock file that is being deleted as a permission error.
    if (code === "EEXIST" || code === "EPERM") return false;
    throw error;
  }
}

/** A lock without a name is from a process that died before it wrote one. That takes no time, so this is shorter than anyone waits. */
const unnamedLockMs = 3_000;

/** Remove a lock whose holder is gone. Only one waiter can take it, by renaming it first. */
function breakAbandonedLock(lock: string, owner: string): boolean {
  try {
    const seen = readFileSync(lock, "utf8");
    if (!isAbandoned(lock, seen, owner)) return false;
    const taken = waitingName(lock, owner);
    renameSync(lock, taken);
    const live = readFileSync(taken, "utf8") !== seen;
    // Another waiter replaced the lock in between, so this one belongs to a live writer.
    if (live) linkSync(taken, lock);
    removeQuietly(taken);
    return !live;
  } catch {
    return false;
  }
}

function isAbandoned(lock: string, content: string, owner: string): boolean {
  // A write never yields, so this thread cannot be holding the lock it is waiting for.
  if (content === owner) return true;
  const pid = Number(content.split(":")[0]);
  if (!content || !Number.isInteger(pid) || pid <= 0) return Date.now() - statSync(lock).mtimeMs > unnamedLockMs;
  return pid !== process.pid && !isRunning(pid);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

function journalLine(batch: LedgerStoreBatch): JournalLine | undefined {
  const line: JournalLine = {
    ...(batch.events?.length ? { events: batch.events } : {}),
    ...(batch.erase?.length ? { erase: batch.erase } : {}),
    ...(batch.drop?.length ? { drop: batch.drop } : {}),
    ...(batch.blobs?.length
      ? {
          blobs: batch.blobs.map((blob) => ({
            hash: blob.hash,
            clock: blob.clock,
            data: Buffer.from(blob.data).toString("base64"),
          })),
        }
      : {}),
    ...(batch.dropBlobs?.length ? { dropBlobs: batch.dropBlobs } : {}),
    ...(batch.meta && Object.keys(batch.meta).length > 0 ? { meta: batch.meta } : {}),
  };
  return Object.keys(line).length > 0 ? line : undefined;
}

/** Each line carries a checksum, so damage is reported instead of read as history. */
function encode(lines: readonly object[]): string {
  return lines
    .map((line) => {
      const content = canonicalJson(line);
      return `${sha256(content).slice(0, 16)} ${content}\n`;
    })
    .join("");
}

function decode(line: string, file: string, number: number): unknown {
  const content = line.slice(17);
  if (line[16] !== " " || sha256(content).slice(0, 16) !== line.slice(0, 16)) {
    throw new LedgerError("integrity-baseline-invalid", `${file}:${number}: this line is damaged`, { path: file, line: number });
  }
  return JSON.parse(content);
}

function chunk<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}
