import { createHash, randomBytes } from "node:crypto";
import { LedgerError } from "../machine.js";
import { shortHash, type LedgerEvent } from "./model.js";

const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
const idLength = 26;

export type LedgerIdPrefix = "led" | "rep" | "evt" | "rcp" | "knw";

/** A globally unique id that sorts by creation time. */
export function createId(prefix: LedgerIdPrefix, now = Date.now()): string {
  let time = "";
  let rest = Math.max(0, Math.floor(now));
  for (let index = 0; index < 10; index += 1) {
    time = alphabet[rest % 32] + time;
    rest = Math.floor(rest / 32);
  }
  return `${prefix}_${time}${base32(randomBytes(10)).slice(0, 16)}`;
}

/**
 * An id derived from what it names. Two replicas that derive a record from the
 * same facts give it the same id, so their copies merge instead of duplicating.
 */
export function stableId(prefix: LedgerIdPrefix, parts: readonly string[]): string {
  const digest = createHash("sha256").update(canonicalJson(parts)).digest();
  return `${prefix}_${base32(digest).slice(0, idLength)}`;
}

function base32(bytes: Uint8Array): string {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += alphabet[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return output;
}

/** JSON with sorted keys and no undefined values, so equal values hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new LedgerError("invalid-argument", "Value has no JSON form");
    return encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function createSalt(): string {
  return randomBytes(16).toString("hex");
}

export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Hash of what an event says. Its place in a log is not part of it. */
export function hashEvent(event: Pick<LedgerEvent, "v" | "id" | "clock" | "at" | "body" | "salt">): string {
  const { v, id, clock, at, body, salt } = event;
  return sha256(canonicalJson({ v, id, clock, at, body, salt }));
}

/** Chain a place in a log to the one before it. Only short hashes go in, so it works for removed events. */
export function linkAfter(prev: string | undefined, hash: string): string {
  return shortHash(sha256(`${prev ?? ""}:${shortHash(hash)}`));
}

/** How far ahead of this computer a clock may pull the local one. */
export const maxClockDriftMs = 5 * 60_000;
/** A stored clock further ahead than this was written while the computer's clock was wrong. */
const maxOwnDriftMs = 60 * 60_000;
const maxCounter = 0xffff;

/**
 * A hybrid logical clock: wall time, a counter, and the event's own id. It
 * moves past every event it has seen, so an edit made after reading another
 * one sorts later, even when two computers' clocks differ.
 */
export class LedgerClock {
  private wall = 0;
  private counter = 0;

  constructor(
    private readonly now: () => number,
    /** Where this computer's clock stopped. */
    last?: string,
  ) {
    const parsed = last ? parseClock(last) : undefined;
    if (parsed && parsed.wall <= now() + maxOwnDriftMs) ({ wall: this.wall, counter: this.counter } = parsed);
  }

  tick(id: string): string {
    const now = Math.floor(this.now());
    if (now > this.wall) {
      this.wall = now;
      this.counter = 0;
    } else if (this.counter < maxCounter) {
      this.counter += 1;
    } else {
      this.wall += 1;
      this.counter = 0;
    }
    return `${this.current()}-${id.slice(4)}`;
  }

  /** The latest time handed out or seen. */
  current(): string {
    return `${String(this.wall).padStart(15, "0")}-${this.counter.toString(16).padStart(4, "0")}`;
  }

  /** Move past a clock seen elsewhere. A clock from too far in the future is ignored. */
  observe(clock: string): boolean {
    const parsed = parseClock(clock);
    if (!parsed || parsed.wall > this.now() + maxClockDriftMs) return false;
    if (parsed.wall > this.wall || (parsed.wall === this.wall && parsed.counter > this.counter)) {
      this.wall = parsed.wall;
      this.counter = parsed.counter;
    }
    return true;
  }
}

/** Read a clock. An event's clock also ends with the event's id, without its prefix. */
export function parseClock(clock: string): { readonly wall: number; readonly counter: number; readonly id?: string } | undefined {
  const match = /^(\d{15})-([0-9a-f]{4})(?:-([0-9a-z]{26}))?$/.exec(clock);
  if (!match) return undefined;
  return { wall: Number(match[1]), counter: Number.parseInt(match[2] as string, 16), ...(match[3] ? { id: `evt_${match[3]}` } : {}) };
}

/** The smallest clock at or after a moment, for time range queries. */
export function clockAt(time: number): string {
  return String(Math.max(0, Math.floor(time))).padStart(15, "0");
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
