import { createHash, randomBytes } from "node:crypto";
import { LedgerError } from "../machine.js";
import type { LedgerEvent } from "./model.js";

const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
const idLength = 26;

export type LedgerIdPrefix = "led" | "rep" | "rcp" | "knw";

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

export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * An event's id is a hash of everything it says. So two events never share an
 * id, a changed event is a different one, and copies on two computers are
 * recognized wherever they came from.
 */
export function eventId(event: Omit<LedgerEvent, "id">): string {
  const { v, clock, at, body } = event;
  return `evt_${base32(createHash("sha256").update(canonicalJson({ v, clock, at, body })).digest()).slice(0, idLength)}`;
}

/** How far ahead of this computer a clock may pull the local one. */
export const maxClockDriftMs = 5 * 60_000;
/** A stored clock further ahead than this was written while the computer's clock was wrong. */
const maxOwnDriftMs = 60 * 60_000;
const maxCounter = 0xffff;

/**
 * A hybrid logical clock: wall time, a counter, and a random end. It moves past
 * every event it has seen, so an edit made after reading another one sorts
 * later, even when two computers' clocks differ. The random end keeps two
 * clocks from being equal. It also goes into the event's id and leaves with the
 * content, so nobody can guess what an erased event said and check the guess.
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

  tick(): string {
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
    return `${this.current()}-${base32(randomBytes(17)).slice(0, idLength)}`;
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

/** Read a clock, with or without its random end. */
export function parseClock(clock: string): { readonly wall: number; readonly counter: number; readonly random?: string } | undefined {
  const match = /^(\d{15})-([0-9a-f]{4})(?:-([0-9a-z]{26}))?$/.exec(clock);
  if (!match) return undefined;
  return { wall: Number(match[1]), counter: Number.parseInt(match[2] as string, 16), ...(match[3] ? { random: match[3] } : {}) };
}

/** The smallest clock at or after a moment, for time range queries. */
export function clockAt(time: number): string {
  return String(Math.max(0, Math.floor(time))).padStart(15, "0");
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The one order every replica puts events in. Ids settle clocks that someone made equal. */
export function compareEvents(left: Pick<LedgerEvent, "clock" | "id">, right: Pick<LedgerEvent, "clock" | "id">): number {
  return compareText(left.clock, right.clock) || compareText(left.id, right.id);
}
