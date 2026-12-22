import { z } from "zod";
import { LedgerError } from "../machine.js";
import { hashEvent, parseClock } from "./identity.js";
import {
  ledgerActivityTypes,
  ledgerEventVersion,
  ledgerKnowledgeTypes,
  ledgerReceiptOutcomes,
  ledgerRelationTypes,
  ledgerTruthStatuses,
  shortHashLength,
  type LedgerEvent,
  type LedgerEventBody,
  type LedgerWithheldRange,
} from "./model.js";

/** Most concurrent revisions one revision can merge. */
export const maxParents = 64;
/** Most earlier judgments one judgment can answer. */
export const maxAnswers = 200;
/** Highest record number anyone may hand out. */
export const maxRecordNumber = 1_000_000_000;

/** Largest setting value, as JSON. */
export const maxSettingBytes = 32 * 1024;

/** Largest canonical event Ledger writes or accepts. */
export const maxEventBytes = 256 * 1024;
/** Largest stored patch or output, before compression. */
export const maxBlobBytes = 256 * 1024;
/** Most patch and output bytes one event may bring, so every event fits in a sync page. */
export const maxEventBlobBytes = 512 * 1024;

const shortText = z.string().max(2_000);
const longText = z.string().max(20_000);
const pathText = z.string().min(1).max(4_096);
const idText = z.string().min(1).max(200);
const hashText = z.string().regex(/^[0-9a-f]{64}$/);
const timeText = z.string().max(40).refine((value) => Number.isFinite(Date.parse(value)), "expected an ISO date");
const recordText = z.string().regex(/^(rcp|knw)_[0-9a-z]{26}$/);
const replicaText = z.string().regex(/^rep_[0-9a-z]{26}$/);
const list = <T extends z.ZodType>(item: T, max = 2_000) => z.array(item).max(max);

const basis = z.enum(["observed", "authored", "inferred"]);
const outcome = z.enum(["passed", "failed", "unknown"]);

// Objects are loose so an event from a newer Ledger keeps its unknown fields,
// which its hash covers.
const actor = z.looseObject({
  kind: z.enum(["human", "agent", "tool"]),
  id: idText.optional(),
  name: idText.optional(),
  provider: idText.optional(),
  model: idText.optional(),
});

const origin = z.looseObject({
  actor,
  computer: idText.optional(),
  environment: idText.optional(),
  repository: shortText.optional(),
  branch: shortText.optional(),
  worktree: pathText.optional(),
  thread: idText.optional(),
  session: idText.optional(),
  run: idText.optional(),
});

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const activity = z.looseObject({
  type: z.enum(ledgerActivityTypes),
  summary: shortText,
  origin,
  basis,
  key: shortText.optional(),
  files: list(
    z.looseObject({
      path: pathText,
      kind: z.enum(["added", "modified", "deleted", "renamed"]),
      previousPath: pathText.optional(),
      additions: count.optional(),
      deletions: count.optional(),
      symbols: list(shortText, 200).optional(),
      patch: hashText.optional(),
      omitted: z.enum(["secret", "excluded", "generated", "binary", "too-large"]).optional(),
    }),
    5_000,
  ).optional(),
  moreFiles: count.optional(),
  command: z
    .looseObject({
      text: longText,
      outcome,
      exitCode: z.number().int().optional(),
      durationMs: count.optional(),
      output: hashText.optional(),
    })
    .optional(),
  commit: z
    .looseObject({ sha: idText, subject: shortText, parents: list(idText, 64).optional(), reverts: list(idText, 64).optional() })
    .optional(),
  pullRequest: z
    .looseObject({
      url: shortText,
      number: count.optional(),
      state: z.enum(["open", "merged", "closed"]),
      title: shortText.optional(),
    })
    .optional(),
  release: z.looseObject({ version: idText, commit: idText.optional(), url: shortText.optional() }).optional(),
  gap: z
    .looseObject({
      reason: z.enum(["recorder-offline", "history-rewritten", "bulk-import", "storage-full", "paused"]),
      from: timeText.optional(),
      to: timeText.optional(),
      recoveredCommits: count.optional(),
    })
    .optional(),
});

const statement = z.looseObject({ text: longText.min(1), basis, evidence: list(idText, 200).optional() });
const alternative = z.looseObject({ option: longText, reason: longText });
const relation = z.looseObject({ type: z.enum(ledgerRelationTypes), target: recordText, note: longText.optional() });
const evidence = z.looseObject({
  kind: z.enum(["activity", "git", "blob", "url", "record"]),
  ref: shortText.min(1),
  note: shortText.optional(),
});

const recordBase = {
  title: shortText.min(1),
  areas: list(idText, 200).optional(),
  files: list(pathText, 5_000).optional(),
  symbols: list(shortText).optional(),
  docs: list(pathText).optional(),
  tags: list(idText, 200).optional(),
  relations: list(relation, 500).optional(),
  evidence: list(evidence, 1_000).optional(),
  origin,
};

const receiptFields = z.looseObject({
  ...recordBase,
  outcome: z.enum(ledgerReceiptOutcomes),
  request: longText.optional(),
  summary: list(statement, 200).optional(),
  why: list(statement, 200).optional(),
  decisions: list(statement, 200).optional(),
  alternatives: list(alternative, 200).optional(),
  invariants: list(statement, 200).optional(),
  failedApproaches: list(statement, 200).optional(),
  followUps: list(z.looseObject({ text: longText.min(1), done: z.boolean().optional() }), 200).optional(),
  verification: list(
    z.looseObject({
      command: longText.min(1),
      outcome,
      at: timeText.optional(),
      activity: idText.optional(),
      commit: idText.optional(),
    }),
    500,
  ).optional(),
  commits: list(idText).optional(),
  pullRequests: list(shortText, 200).optional(),
  release: idText.optional(),
  startedAt: timeText.optional(),
  completedAt: timeText.optional(),
  activity: z.looseObject({ edits: count, commands: count, files: count }).optional(),
  draftTitle: z.boolean().optional(),
});

const knowledgeFields = z.looseObject({
  ...recordBase,
  type: z.enum(ledgerKnowledgeTypes),
  body: list(statement, 200),
  alternatives: list(alternative, 200).optional(),
});

const eventRef = z.string().regex(/^evt_[0-9a-z]{26}$/);
const linkText = z.string().regex(/^[0-9a-f]{12}$/);
const parents = list(eventRef, maxParents);
const answers = list(eventRef, maxAnswers).optional();

const eventBody = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("activity"), activity }),
  z.looseObject({ kind: z.literal("receipt"), record: recordText, parents, fields: receiptFields, by: origin.optional(), answers }),
  z.looseObject({ kind: z.literal("knowledge"), record: recordText, parents, fields: knowledgeFields, by: origin.optional(), answers }),
  z.looseObject({
    kind: z.literal("assessment"),
    assessment: z.looseObject({
      target: recordText,
      status: z.enum(ledgerTruthStatuses),
      reason: longText.min(1),
      origin,
      evidence: list(
        z.looseObject({ activity: idText, type: idText, outcome, at: timeText }),
        200,
      ).optional(),
      scope: list(longText, 200).optional(),
      answers,
    }),
  }),
  z.looseObject({ kind: z.literal("number"), record: recordText, number: z.number().int().positive().max(maxRecordNumber) }),
  z.looseObject({
    kind: z.literal("setting"),
    name: z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/),
    value: z.json().refine((value) => JSON.stringify(value).length <= maxSettingBytes, "setting is too large"),
    by: origin,
    answers,
  }),
  z.looseObject({
    kind: z.literal("erasure"),
    erasure: z.looseObject({
      records: list(recordText).optional(),
      threads: list(idText).optional(),
      sessions: list(idText).optional(),
      activityPaths: list(pathText.max(500), 200).optional(),
      reason: longText.min(1),
    }),
  }),
]);

const eventEnvelope = z.strictObject({
  v: z.literal(ledgerEventVersion),
  id: eventRef,
  clock: z.string(),
  at: timeText,
  // Checked separately: a kind this version does not know is still stored and passed on.
  body: z.looseObject({ kind: z.string().min(1).max(40) }),
  salt: z.string().regex(/^[0-9a-f]{32}$/),
  hash: hashText,
  replica: replicaText,
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  prev: linkText.optional(),
});

/** Longest range a page or store row holds. Longer ones are split. */
export const maxRangeEvents = 1_000;

const withheldRange = z.strictObject({
  replica: replicaText,
  first: z.number().int().positive(),
  last: z.number().int().positive(),
  reason: z.enum(["erased", "expired", "moved"]),
  from: z.union([z.literal(""), linkText]),
  hashes: z.string().max(maxRangeEvents * shortHashLength).regex(/^[0-9a-f]*$/),
  ids: z.array(eventRef).max(maxRangeEvents).optional(),
});

/** Check a body this replica is about to write. */
export function parseEventBody(body: unknown): LedgerEventBody {
  const result = eventBody.safeParse(body);
  if (!result.success) {
    throw new LedgerError("invalid-argument", `Invalid Ledger event: ${firstIssue(result.error)}`);
  }
  return result.data as unknown as LedgerEventBody;
}

const understood = new WeakMap<object, boolean>();

/**
 * Whether this version knows how to read a body. One written by a newer Ledger
 * is kept, synced, and erased like any other, and read after an upgrade.
 */
export function isUnderstood(body: LedgerEventBody): boolean {
  let known = understood.get(body);
  if (known === undefined) understood.set(body, (known = eventBody.safeParse(body).success));
  return known;
}

/** Check an event from another replica: its envelope, its clock, its size, and its hash. */
export function parseEvent(input: unknown): LedgerEvent {
  const result = eventEnvelope.safeParse(input);
  if (!result.success) {
    throw new LedgerError("invalid-argument", `Invalid Ledger event: ${firstIssue(result.error)}`);
  }
  const event = result.data as unknown as LedgerEvent;
  if (parseClock(event.clock)?.id !== event.id) {
    throw new LedgerError("invalid-argument", "Invalid Ledger event: its clock belongs to another event");
  }
  if ((event.prev === undefined) !== (event.seq === 1)) {
    throw new LedgerError("invalid-argument", "Invalid Ledger event: it does not name the event before it");
  }
  if (Buffer.byteLength(JSON.stringify(event)) > maxEventBytes * 2) {
    throw new LedgerError("resource-limit-exceeded", `Ledger event exceeds ${maxEventBytes * 2} bytes`);
  }
  if (hashEvent(event) !== event.hash) {
    throw new LedgerError("integrity-baseline-invalid", `Ledger event ${event.id} does not match its hash`);
  }
  return event;
}

export function parseWithheldRange(input: unknown): LedgerWithheldRange {
  const result = withheldRange.safeParse(input);
  const count = result.success ? result.data.last - result.data.first + 1 : 0;
  if (
    !result.success ||
    result.data.hashes.length !== count * shortHashLength ||
    (result.data.from === "") !== (result.data.first === 1) ||
    (result.data.reason === "erased" ? result.data.ids?.length !== count : result.data.ids !== undefined)
  ) {
    throw new LedgerError("invalid-argument", "Invalid Ledger withheld range");
  }
  return result.data;
}

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unknown problem";
  return `${issue.path.join(".") || "event"}: ${issue.message}`;
}
