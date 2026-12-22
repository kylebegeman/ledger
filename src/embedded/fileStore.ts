import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { LedgerError } from "../machine.js";
import { canonicalJson, sha256 } from "./identity.js";
import { MemoryLedgerStore } from "./memoryStore.js";
import type { LedgerEvent, LedgerWithheldRange } from "./model.js";
import type { LedgerStore, LedgerStoreBatch } from "./store.js";

const fileFormat = 1;

/** The parts of a batch that are history. The index is rebuilt from them. */
interface JournalLine {
  readonly events?: readonly LedgerEvent[];
  readonly withhold?: readonly LedgerWithheldRange[];
  readonly truncate?: { readonly replica: string; readonly from: number };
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

  constructor(private readonly file: string) {
    super();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.load();
  }

  override async commit(batch: LedgerStoreBatch): Promise<void> {
    this.check(batch);
    const line = journalLine(batch);
    if (line) this.append([line]);
    this.apply(batch);
  }

  /** Rewrite the journal as the current state, without removed content. */
  override async compact(): Promise<void> {
    const events = [...this.log.values()].flatMap((replica) => [...replica.values()]);
    const lines: JournalLine[] = [
      { meta: Object.fromEntries(this.metadata) },
      ...(this.ranges.length > 0 ? [{ withhold: this.ranges }] : []),
      ...chunk(events, 500).map((items) => ({ events: items })),
      ...[...this.blobData].map(([hash, blob]) => ({
        blobs: [{ hash, clock: blob.clock, data: Buffer.from(blob.data).toString("base64") }],
      })),
    ];
    const temporary = `${this.file}.${process.pid}.tmp`;
    this.locked(() => {
      this.assertUnchanged();
      const content = encode([{ format: fileFormat }, ...lines]);
      const handle = openSync(temporary, "w", 0o600);
      try {
        writeSync(handle, content);
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, this.file);
      this.size = Buffer.byteLength(content);
      this.inode = statSync(this.file).ino;
    });
  }

  private load(): void {
    let raw: Buffer;
    try {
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
      this.apply({
        ...journal,
        blobs: journal.blobs?.map((blob) => ({ ...blob, data: Buffer.from(blob.data, "base64") })),
      });
    }
    this.size = end;
    this.inode = statSync(this.file).ino;
  }

  private append(lines: readonly JournalLine[]): void {
    this.locked(() => {
      this.assertUnchanged();
      const handle = openSync(this.file, this.size === 0 ? "w" : "r+", 0o600);
      try {
        const content = Buffer.from(encode(this.size === 0 ? [{ format: fileFormat }, ...lines] : lines));
        let written = 0;
        while (written < content.length) {
          written += writeSync(handle, content, written, content.length - written, this.size + written);
        }
        fsyncSync(handle);
        this.size += content.length;
        this.inode = fstatSync(handle).ino;
      } finally {
        closeSync(handle);
      }
    });
  }

  /**
   * Another process wrote since this one read the file. Load what it wrote, so
   * the caller can retry against the current history. The index is not durable
   * here, so the caller also rebuilds it.
   */
  private assertUnchanged(): void {
    if (!this.changedElsewhere()) return;
    this.reset();
    this.size = 0;
    this.load();
    throw new LedgerError("store-conflict", `Another process wrote to ${this.file}`, { path: this.file });
  }

  private changedElsewhere(): boolean {
    let handle: number;
    try {
      handle = openSync(this.file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && this.size === 0) return false;
      throw error;
    }
    try {
      const { size, ino } = fstatSync(handle);
      if (size === this.size && (ino === this.inode || size === 0)) return false;
      // A half-written last line from a crash is not history; the next append replaces it.
      return size < this.size || ino !== this.inode || readFileSync(this.file).subarray(this.size).includes(10);
    } finally {
      closeSync(handle);
    }
  }

  private locked(run: () => void): void {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        const handle = openSync(lock, "wx", 0o600);
        writeSync(handle, String(process.pid));
        closeSync(handle);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows reports a lock file that is being deleted as a permission error.
        if (code !== "EEXIST" && code !== "EPERM") throw error;
        if (isAbandoned(lock)) {
          removeQuietly(lock);
          continue;
        }
        if (Date.now() > deadline) {
          throw new LedgerError("workspace-write-locked", `Another process is writing ${this.file}`, { path: this.file });
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      run();
    } finally {
      removeQuietly(lock);
    }
  }
}

/** The process that took the lock is gone. */
function isAbandoned(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(lock, "utf8"));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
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
    ...(batch.truncate ? { truncate: batch.truncate } : {}),
    ...(batch.events?.length ? { events: batch.events } : {}),
    ...(batch.withhold?.length ? { withhold: batch.withhold } : {}),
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
