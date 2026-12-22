/**
 * The embedded Ledger's data model. An embedded Ledger is a set of events that
 * only grows. Every other view (records, truth status, search) is a pure
 * function of that set, so two replicas with the same events show the same
 * history whatever order the events arrived in, and wherever they came from.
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
  readonly omitted?: "secret" | "excluded" | "generated" | "binary" | "too-large";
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
  /** Uncommitted changes to these files are gone, because they were undone or thrown away. */
  "discard",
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
  /** How many more files changed than are listed. */
  readonly moreFiles?: number;
  readonly command?: LedgerCommandRun;
  readonly commit?: {
    readonly sha: string;
    readonly subject: string;
    readonly parents?: readonly string[];
    readonly reverts?: readonly string[];
    /** When the change was first written. Git keeps it when a commit is amended or rebased. */
    readonly authoredAt?: string;
    /** Somebody else wrote it, and it was only pulled or rebased here. It is nobody's work in this history. */
    readonly foreign?: boolean;
  };
  readonly pullRequest?: {
    readonly url: string;
    readonly number?: number;
    readonly state: "open" | "merged" | "closed";
    readonly title?: string;
    /** The branch it would merge. Only commits made on it are taken for its own. */
    readonly branch?: string;
    /** The branch it would be merged into. Its commits land only when that is a landed branch. */
    readonly base?: string;
    /** The last commit that was pushed to it. Commits that are not part of it were not merged. */
    readonly head?: string;
    /** The commit that merging it made, such as a squashed one. It is no change of its own. */
    readonly mergeCommit?: string;
  };
  /** What somebody explained about the work at this moment. It ends up in that work's receipt. */
  readonly explanation?: LedgerExplanation;
  /** Of a discard: only what was done up to then is gone. */
  readonly until?: string;
  readonly release?: { readonly version: string; readonly commit?: string; readonly url?: string };
  /** A period this Ledger knows it did not record. */
  readonly gap?: {
    readonly reason: "recorder-offline" | "history-rewritten" | "bulk-import" | "storage-full" | "paused";
    readonly from?: string;
    readonly to?: string;
    /** Commits recovered from Git for the same period. */
    readonly recoveredCommits?: number;
  };
}

/** The words of a person or agent about the work at hand. */
export interface LedgerExplanation {
  readonly title?: string;
  readonly outcome?: LedgerReceiptOutcome;
  readonly summary?: readonly string[];
  readonly why?: readonly string[];
  readonly decisions?: readonly string[];
  readonly alternatives?: readonly LedgerAlternative[];
  readonly invariants?: readonly string[];
  readonly failedApproaches?: readonly string[];
  readonly followUps?: readonly LedgerFollowUp[];
  readonly relations?: readonly LedgerRelation[];
  /** Statements are the writer's own account by default. */
  readonly basis?: "authored" | "inferred";
}

export interface LedgerStatement {
  readonly text: string;
  readonly basis: LedgerBasis;
  /** Activity it rests on, such as the explanation it comes from. */
  readonly evidence?: readonly string[];
}

export interface LedgerAlternative {
  readonly option: string;
  readonly reason: string;
  /** The explanation it comes from. */
  readonly evidence?: readonly string[];
}

export interface LedgerVerificationResult {
  readonly command: string;
  readonly outcome: LedgerCommandOutcome;
  /** When the run began. */
  readonly at?: string;
  /** The activity that observed the run. Without one the result is only a claim. */
  readonly activity?: string;
  readonly commit?: string;
  /** How often it failed during this work before it passed. */
  readonly failures?: number;
}

export interface LedgerEvidenceRef {
  readonly kind: "activity" | "git" | "blob" | "url" | "record";
  readonly ref: string;
  readonly note?: string;
}

export interface LedgerFollowUp {
  readonly text: string;
  readonly done?: boolean;
  /** The explanation it comes from. */
  readonly evidence?: readonly string[];
}

export const ledgerRelationTypes = [
  /** The other record described part of this work. What it said is in this one now, for good. */
  "absorbs",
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
  /** The explanation it comes from. */
  readonly evidence?: readonly string[];
}

export const ledgerReceiptOutcomes = ["attempted", "completed", "landed", "abandoned"] as const;

/** How far the work got. Whether it still holds is the record's truth status. */
export type LedgerReceiptOutcome = (typeof ledgerReceiptOutcomes)[number];

interface LedgerRecordFieldsBase {
  readonly title: string;
  readonly areas?: readonly string[];
  readonly files?: readonly string[];
  /** How many more files there are than are listed. */
  readonly moreFiles?: number;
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
  /** When the last edit was made. Checks that ran before it do not count. */
  readonly editedAt?: string;
  /** How much recorded activity this receipt consolidates. */
  readonly activity?: LedgerReceiptActivity;
  /**
   * Fields somebody wrote that consolidation would otherwise fill in. Ledger
   * keeps this list, and consolidation leaves what is on it alone.
   */
  readonly authored?: readonly string[];
}

export interface LedgerReceiptActivity {
  readonly edits: number;
  readonly commands: number;
  readonly files: number;
  readonly additions?: number;
  readonly deletions?: number;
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

/**
 * What an assessment rests on. The outcome is copied so it outlives the
 * activity; its words are not, so erasing the activity erases them.
 */
export interface LedgerAssessmentEvidence {
  readonly activity: string;
  readonly type: string;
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
  /** See `answers` on revisions. */
  readonly answers?: readonly string[];
}

/** Selects history to erase on every replica, including events that arrive later. */
export interface LedgerErasure {
  readonly records?: readonly string[];
  readonly threads?: readonly string[];
  readonly sessions?: readonly string[];
  /**
   * Coverage patterns. Activity that names a matching file is erased whole.
   * Receipts that list the file keep its name; erase them with `records`.
   */
  readonly activityPaths?: readonly string[];
  /** Single events by id, for example ones a broken or hostile client wrote. */
  readonly events?: readonly string[];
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
      /**
       * Judgments of the related records that the writer had seen. This one
       * replaces them even when a wrong clock dated them later.
       */
      readonly answers?: readonly string[];
    }
  | {
      readonly kind: "knowledge";
      readonly record: string;
      readonly parents: readonly string[];
      readonly fields: LedgerKnowledgeFields;
      readonly by?: LedgerOrigin;
      readonly answers?: readonly string[];
    }
  | { readonly kind: "assessment"; readonly assessment: LedgerAssessment }
  | { readonly kind: "number"; readonly record: string; readonly number: number }
  | {
      /** A choice every replica follows, such as what to leave out. The host gives it meaning. */
      readonly kind: "setting";
      readonly name: string;
      readonly value: unknown;
      readonly by: LedgerOrigin;
      readonly answers?: readonly string[];
    }
  | { readonly kind: "erasure"; readonly erasure: LedgerErasure };

/** One event. It never changes: a different clock, date, or body is a different event with another id. */
export interface LedgerEvent {
  readonly v: typeof ledgerEventVersion;
  /** A hash of the fields below, and how every other event refers to this one. */
  readonly id: string;
  /** Hybrid logical clock. Sorts lexicographically and orders events across replicas. */
  readonly clock: string;
  /** When the thing happened, which can be earlier than when it was recorded. */
  readonly at: string;
  readonly body: LedgerEventBody;
}

export interface LedgerBlob {
  readonly hash: string;
  readonly data: Uint8Array;
}

export function isEventId(id: string): boolean {
  return /^evt_[0-9a-z]{26}$/.test(id);
}

export function isRecordId(id: string): boolean {
  return /^(rcp|knw)_[0-9a-z]{26}$/.test(id);
}
