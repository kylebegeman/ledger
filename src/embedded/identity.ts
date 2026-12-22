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

export function createSalt(): string {
  return randomBytes(16).toString("hex");
}

export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function hashEvent(event: Omit<LedgerEvent, "hash">): string {
  const { v, replica, seq, clock, at, body, salt, prev } = event;
  return sha256(canonicalJson({ v, replica, seq, clock, at, body, salt, prev }));
}

/** How far ahead of this computer a clock may pull the local one. */
export const maxClockDriftMs = 5 * 60_000;

const maxCounter = 0xffff;

/**
 * A hybrid logical clock: wall time, then a counter, then the replica. It never
 * goes backwards, and it moves past every event it has seen, so an edit made
 * after reading another edit always sorts later, even with skewed clocks.
 */
export class LedgerClock {
  private wall = 0;
  private counter = 0;

  constructor(
    private readonly replica: string,
    private readonly now: () => number,
    /** Where this replica's own clock stopped. It is continued even when the computer's clock went back. */
    last?: string,
  ) {
    const parsed = last ? parseClock(last) : undefined;
    if (parsed) ({ wall: this.wall, counter: this.counter } = parsed);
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
    return formatClock(this.wall, this.counter, this.replica);
  }

  /** The latest clock handed out or seen. */
  current(): string {
    return formatClock(this.wall, this.counter, this.replica);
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

/** The same moment in another replica's log. */
export function moveClock(clock: string, replica: string): string {
  const parsed = parseClock(clock);
  if (!parsed) throw new LedgerError("invalid-argument", `Not a Ledger clock: ${clock}`);
  return formatClock(parsed.wall, parsed.counter, replica);
}

function formatClock(wall: number, counter: number, replica: string): string {
  return `${String(wall).padStart(15, "0")}-${counter.toString(16).padStart(4, "0")}-${replica}`;
}

export function parseClock(
  clock: string,
): { readonly wall: number; readonly counter: number; readonly replica: string } | undefined {
  const match = /^(\d{15})-([0-9a-f]{4})-(rep_[0-9a-z]{26})$/.exec(clock);
  if (!match) return undefined;
  return { wall: Number(match[1]), counter: Number.parseInt(match[2] as string, 16), replica: match[3] as string };
}

/** The smallest clock at or after a moment, for time range queries. */
export function clockAt(time: number): string {
  return String(Math.max(0, Math.floor(time))).padStart(15, "0");
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
