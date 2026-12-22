/**
 * The embedded Ledger's data model. An embedded Ledger is an append-only log of
 * events. Every other view (records, truth status, search) is a pure function
 * of the set of events a replica holds, so two replicas with the same events
 * show the same history whatever order the events arrived in.
 */

export const ledgerEventVersion = 1 as const;

/**
 * Where a statement comes from. `observed` was recorded by a tool that saw it
 * happen, `authored` was written by a person or by an agent explaining its own
 * work, and `inferred` is an interpretation nobody has checked.
 */
export type LedgerBasis = "observed" | "authored" | "inferred";

export interface LedgerActor {
  readonly kind: "human" | "agent" | "tool";
  readonly id?: string;
  readonly name?: string;
  readonly provider?: string;
  readonly model?: string;
}

/** Who did something, on which computer, and in which conversation and checkout. */
export interface LedgerOrigin {
  readonly actor: LedgerActor;
  readonly computer?: string;
  readonly environment?: string;
  /** Host-neutral repository identity, for example `github.com/owner/name`. */
  readonly repository?: string;
  readonly branch?: string;
  readonly worktree?: string;
  readonly thread?: string;
  readonly session?: string;
  readonly run?: string;
}

export interface LedgerFileChange {
  readonly path: string;
  readonly kind: "added" | "modified" | "deleted" | "renamed";
  readonly previousPath?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly symbols?: readonly string[];
  /** Hash of a stored patch. */
  readonly patch?: string;
  /** Why the content of this change was not kept. */
  readonly omitted?: "secret" | "generated" | "binary" | "too-large";
}

export type LedgerCommandOutcome = "passed" | "failed" | "unknown";

export interface LedgerCommandRun {
  readonly text: string;
  readonly outcome: LedgerCommandOutcome;
  readonly exitCode?: number;
  readonly durationMs?: number;
  /** Hash of stored output. */
  readonly output?: string;
}

export const ledgerActivityTypes = [
  "request",
  "edit",
  "command",
  "test",
  "build",
  "commit",
  "merge",
  "pull-request",
  "release",
  "note",
  "gap",
] as const;

export type LedgerActivityType = (typeof ledgerActivityTypes)[number];

/** One observed or noted thing that happened. Activity never changes once written. */
export interface LedgerActivity {
  readonly type: LedgerActivityType;
  readonly summary: string;
  readonly origin: LedgerOrigin;
  readonly basis: LedgerBasis;
  /**
   * Identity of the underlying fact, for example `commit:<sha>`. Two events
   * with one key describe the same fact, and only the earliest is shown.
   */
  readonly key?: string;
  readonly files?: readonly LedgerFileChange[];
  readonly command?: LedgerCommandRun;
  readonly commit?: {
    readonly sha: string;
    readonly subject: string;
    readonly parents?: readonly string[];
    readonly reverts?: readonly string[];
  };
  readonly pullRequest?: {
    readonly url: string;
    readonly number?: number;
    readonly state: "open" | "merged" | "closed";
    readonly title?: string;
  };
  readonly release?: { readonly version: string; readonly commit?: string; readonly url?: string };
  /** A period this Ledger knows it did not record. */
  readonly gap?: {
    readonly reason: "recorder-offline" | "history-rewritten" | "storage-full" | "paused";
    readonly from?: string;
    readonly to?: string;
    /** Commits recovered from Git for the same period. */
    readonly recoveredCommits?: number;
  };
}

export interface LedgerStatement {
  readonly text: string;
  readonly basis: LedgerBasis;
  readonly evidence?: readonly string[];
}

export interface LedgerAlternative {
  readonly option: string;
  readonly reason: string;
}

export interface LedgerVerificationResult {
  readonly command: string;
  readonly outcome: LedgerCommandOutcome;
  readonly at?: string;
  /** The activity that observed the run. Without one the result is only a claim. */
  readonly activity?: string;
  readonly commit?: string;
}

export interface LedgerEvidenceRef {
  readonly kind: "activity" | "git" | "blob" | "url" | "record";
  readonly ref: string;
  readonly note?: string;
}

export interface LedgerFollowUp {
  readonly text: string;
  readonly done?: boolean;
}

export const ledgerRelationTypes = [
  "supersedes",
  "partially-supersedes",
  "reverts",
  "invalidates",
  "disputes",
  "fixes",
  "caused-by",
  "depends-on",
  "implements",
  "related",
] as const;

export type LedgerRelationType = (typeof ledgerRelationTypes)[number];

export interface LedgerRelation {
  readonly type: LedgerRelationType;
  /** Global id of the record this one refers to. */
  readonly target: string;
  readonly note?: string;
}

export const ledgerReceiptOutcomes = ["attempted", "completed", "landed", "abandoned"] as const;

/** How far the work got. Whether it still holds is the record's truth status. */
export type LedgerReceiptOutcome = (typeof ledgerReceiptOutcomes)[number];

interface LedgerRecordFieldsBase {
  readonly title: string;
  readonly areas?: readonly string[];
  readonly files?: readonly string[];
  readonly symbols?: readonly string[];
  readonly docs?: readonly string[];
  readonly tags?: readonly string[];
  readonly relations?: readonly LedgerRelation[];
  readonly evidence?: readonly LedgerEvidenceRef[];
  /** Where the work or the lesson came from. Editing the record does not change it. */
  readonly origin: LedgerOrigin;
}

/** A meaningful unit of completed or attempted work. */
export interface LedgerReceiptFields extends LedgerRecordFieldsBase {
  readonly outcome: LedgerReceiptOutcome;
  /** What was asked for. */
  readonly request?: string;
  readonly summary?: readonly LedgerStatement[];
  readonly why?: readonly LedgerStatement[];
  readonly decisions?: readonly LedgerStatement[];
  readonly alternatives?: readonly LedgerAlternative[];
  readonly invariants?: readonly LedgerStatement[];
  /** Approaches that were tried and did not work. */
  readonly failedApproaches?: readonly LedgerStatement[];
  readonly followUps?: readonly LedgerFollowUp[];
  readonly verification?: readonly LedgerVerificationResult[];
  readonly commits?: readonly string[];
  readonly pullRequests?: readonly string[];
  readonly release?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  /** How much recorded activity this receipt consolidates. */
  readonly activity?: { readonly edits: number; readonly commands: number; readonly files: number };
  /** True while the title is the one consolidation wrote. */
  readonly draftTitle?: boolean;
}

export const ledgerKnowledgeTypes = ["decision", "constraint", "lesson", "fact", "regression"] as const;

export type LedgerKnowledgeType = (typeof ledgerKnowledgeTypes)[number];

/** Something about the project that should outlive the work that taught it. */
export interface LedgerKnowledgeFields extends LedgerRecordFieldsBase {
  readonly type: LedgerKnowledgeType;
  readonly body: readonly LedgerStatement[];
  readonly alternatives?: readonly LedgerAlternative[];
}

export type LedgerRecordKind = "receipt" | "knowledge";

export type LedgerRecordFields = LedgerReceiptFields | LedgerKnowledgeFields;

export const ledgerTruthStatuses = [
  "confirmed",
  "unverified",
  "disputed",
  "partially-superseded",
  "superseded",
  "reverted",
  "invalidated",
] as const;

/** Whether a record can be relied on today. */
export type LedgerTruthStatus = (typeof ledgerTruthStatuses)[number];

/** Evidence copied into an assessment, so it survives the activity it came from. */
export interface LedgerAssessmentEvidence {
  readonly activity: string;
  readonly summary: string;
  readonly outcome: LedgerCommandOutcome;
  readonly at: string;
}

export interface LedgerAssessment {
  readonly target: string;
  readonly status: LedgerTruthStatus;
  readonly reason: string;
  readonly origin: LedgerOrigin;
  readonly evidence?: readonly LedgerAssessmentEvidence[];
  /** For `partially-superseded`: the parts that no longer hold. */
  readonly scope?: readonly string[];
}

/** Selects history to erase on every replica, including events that arrive later. */
export interface LedgerErasure {
  readonly records?: readonly string[];
  readonly threads?: readonly string[];
  readonly sessions?: readonly string[];
  /** Coverage patterns. An activity naming a matching file is erased whole. */
  readonly paths?: readonly string[];
  readonly reason: string;
}

export type LedgerEventBody =
  | { readonly kind: "activity"; readonly activity: LedgerActivity }
  | {
      readonly kind: "receipt";
      readonly record: string;
      readonly parents: readonly string[];
      readonly fields: LedgerReceiptFields;
      /** Who made this revision, when it was not the record's own origin. */
      readonly by?: LedgerOrigin;
    }
  | {
      readonly kind: "knowledge";
      readonly record: string;
      readonly parents: readonly string[];
      readonly fields: LedgerKnowledgeFields;
      readonly by?: LedgerOrigin;
    }
  | { readonly kind: "assessment"; readonly assessment: LedgerAssessment }
  | { readonly kind: "number"; readonly record: string; readonly number: number }
  | { readonly kind: "erasure"; readonly erasure: LedgerErasure };

/** One line of a replica's log. `replica` and `seq` identify it everywhere. */
export interface LedgerEvent {
  readonly v: typeof ledgerEventVersion;
  readonly replica: string;
  /** Contiguous from 1 within a replica, so missing history is detectable. */
  readonly seq: number;
  /** Hybrid logical clock. Sorts lexicographically and orders events across replicas. */
  readonly clock: string;
  /** When the thing happened, which can be earlier than when it was recorded. */
  readonly at: string;
  readonly body: LedgerEventBody;
  /** Hash of the previous event of this replica, which shows when two copies of a replica part ways. */
  readonly prev?: string;
  /** SHA-256 of the canonical event without this field. */
  readonly hash: string;
}

/** Events a replica accounts for but no longer has the content of. */
export interface LedgerWithheldRange {
  readonly replica: string;
  readonly first: number;
  readonly last: number;
  readonly reason: "erased" | "expired";
}

/** Highest contiguous sequence number held per replica. */
export type LedgerVector = Readonly<Record<string, number>>;

export interface LedgerBlob {
  readonly hash: string;
  readonly data: Uint8Array;
}

export function eventId(event: Pick<LedgerEvent, "replica" | "seq">): string {
  return `${event.replica}:${event.seq}`;
}

export function parseEventId(id: string): { readonly replica: string; readonly seq: number } | undefined {
  const match = /^(rep_[0-9a-z]{26}):([1-9]\d{0,15})$/.exec(id);
  return match ? { replica: match[1] as string, seq: Number(match[2]) } : undefined;
}

export function isRecordId(id: string): boolean {
  return /^(rcp|knw)_[0-9a-z]{26}$/.test(id);
}
