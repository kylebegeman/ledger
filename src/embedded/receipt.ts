import { canonicalJson, compareText, stableId } from "./identity.js";
import type { LedgerOrigin, LedgerReceiptFields, LedgerRecordFields, LedgerStatement, LedgerVerificationResult } from "./model.js";

/** Who revises receipts when consolidation does. */
export const consolidator: LedgerOrigin = { actor: { kind: "tool", name: "ledger" } };

export function isConsolidator({ actor }: LedgerOrigin): boolean {
  return actor.kind === consolidator.actor.kind && actor.name === consolidator.actor.name;
}

/** Computers that derive a receipt from the same work give it the same id. */
export const receiptIds = {
  /** A commit whose edits nobody recorded. */
  commit: (sha: string): string => stableId("rcp", ["commit", sha]),
  /** What a conversation did for a commit. */
  committed: (session: string, sha: string): string => stableId("rcp", ["session", session, "commit", sha]),
  /** What a conversation has not committed, or only explained, from the first thing it did for it. */
  open: (session: string, activity: string): string => stableId("rcp", ["session", session, "activity", activity]),
};

/** Marks evidence whose words are in the receipt: an explanation, and the one that named it. */
export const explanationMark = "explanation";
export const titleMark = "explanation, title";

export function isExplanation(note: string | undefined): boolean {
  return note === explanationMark || note === titleMark;
}

/** What consolidation works out from activity, and works out again when there is more. */
const derivedFields = ["title", "outcome", "request", "areas", "files", "moreFiles", "symbols"] as const;
/** Lists it only adds to. */
const growingFields = ["commits", "pullRequests", "relations"] as const;

/** Whether this is a list that consolidation and people both add to. */
export function isSharedList(name: string): boolean {
  return growingFields.some((field) => field === name);
}

/** Whether consolidation fills this field in, until someone else writes it. */
export function isObservedField(name: string): boolean {
  return [...derivedFields, ...growingFields].some((field) => field === name);
}

/**
 * Which observed fields somebody has written, after a change by anyone but
 * consolidation. It leaves those alone from then on. Adding a commit or a link
 * takes nothing away from it, so only removing one counts.
 */
export function authoredFields(before: LedgerReceiptFields | undefined, patch: Partial<LedgerReceiptFields>): readonly string[] {
  const value = (fields: object | undefined, name: string): unknown => (fields as Readonly<Record<string, unknown>> | undefined)?.[name];
  const written = derivedFields.filter((name) => {
    if (!(name in patch)) return false;
    return Array.isArray(patch[name]) || patch[name] === undefined ? canonicalJson(patch[name] ?? []) !== canonicalJson(value(before, name) ?? []) : true;
  });
  const cut = growingFields.filter((name) => {
    if (!(name in patch)) return false;
    const kept = new Set((patch[name] ?? []).map((item) => canonicalJson(item)));
    return (before?.[name] ?? []).some((item) => !kept.has(canonicalJson(item)));
  });
  return [...new Set([...(before?.authored ?? []), ...written, ...cut])].sort();
}

/** Fields as they are stored. An empty list of authored fields is left out. */
export function withAuthored<T extends LedgerRecordFields>(fields: T, authored: readonly string[]): T {
  return { ...fields, authored: authored.length > 0 ? authored : undefined };
}

/** Most observed checks one receipt lists. */
const maxChecks = 50;

const time = (at: string | undefined): number => (at === undefined ? Number.NaN : Date.parse(at));

/** Whether a check ran before the last edit, and so says nothing about the work as it is. */
function isStale(item: LedgerVerificationResult, editedAt: string | undefined): boolean {
  return time(item.at) < time(editedAt);
}

/**
 * Put together what different computers saw run: the latest run of each
 * command, without the ones an edit came after. What people only claim stays
 * as it is. The result does not depend on the order, or on doing it twice.
 */
export function joinChecks(items: readonly LedgerVerificationResult[], editedAt: string | undefined): readonly LedgerVerificationResult[] {
  const claims = new Map(items.filter((item) => item.activity === undefined).map((item) => [canonicalJson(item), item]));
  const latest = new Map<string, LedgerVerificationResult>();
  for (const item of items) {
    if (item.activity === undefined || isStale(item, editedAt)) continue;
    const other = latest.get(item.command);
    if (!other || compareChecks(item, other) > 0) latest.set(item.command, item);
  }
  // A failure must never be the one that is left out.
  const chosen = [...latest.values()]
    .sort((left, right) => Number(right.outcome === "failed") - Number(left.outcome === "failed") || compareChecks(right, left))
    .slice(0, maxChecks)
    .sort(compareChecks);
  return [...claims.values(), ...chosen];
}

function compareChecks(left: LedgerVerificationResult, right: LedgerVerificationResult): number {
  return (
    (time(left.at) || 0) - (time(right.at) || 0) ||
    compareText(left.activity ?? "", right.activity ?? "") ||
    (left.failures ?? 0) - (right.failures ?? 0) ||
    compareText(canonicalJson(left), canonicalJson(right))
  );
}

/** The checks a tool saw run on the work as it is. */
export function countedChecks(fields: LedgerReceiptFields): readonly LedgerVerificationResult[] {
  return (fields.verification ?? []).filter((item) => item.activity !== undefined && !isStale(item, fields.editedAt));
}

/** What the observed checks add up to. */
export function observedOutcome(fields: LedgerReceiptFields): "passed" | "failed" | "unknown" {
  const checks = countedChecks(fields);
  if (checks.some((item) => item.outcome === "failed")) return "failed";
  return checks.some((item) => item.outcome === "passed") ? "passed" : "unknown";
}

/** The size of the change in words, from the activity behind a receipt. */
export function describeChange({ activity }: LedgerReceiptFields): string | undefined {
  if (!activity || activity.files === 0) return undefined;
  const { edits, files, additions = 0, deletions = 0 } = activity;
  const lines = additions + deletions > 0 ? ` (+${additions} -${deletions})` : "";
  return `Changed ${files} ${files === 1 ? "file" : "files"}${lines}${edits > 1 ? ` in ${edits} edits` : ""}.`;
}

/** What was observed about the work, as statements to show beside what people wrote. */
export function observedStatements(fields: LedgerReceiptFields): readonly LedgerStatement[] {
  const change = describeChange(fields);
  const fixed = countedChecks(fields).flatMap(({ command, outcome, failures = 0 }) =>
    outcome === "passed" && failures > 0 ? [`\`${command}\` failed ${failures === 1 ? "once" : `${failures} times`} during this work, then passed.`] : [],
  );
  return [...(change ? [change] : []), ...fixed].map((text) => ({ text, basis: "observed" }));
}
