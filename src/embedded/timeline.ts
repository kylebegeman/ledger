import { compareText } from "./identity.js";
import type { LedgerActivityRecord } from "./ledger.js";
import type { LedgerOrigin } from "./model.js";

/** One change: the commits it became, or what is not committed yet, or words about no work at all. */
export interface WorkUnit {
  /** Versions of one commit, oldest first. Amending and rebasing add to them. */
  readonly commits: LedgerActivityRecord[];
  readonly edits: LedgerActivityRecord[];
  /** Files it changed, as far as they are listed. */
  files: readonly string[];
  /** How many more files its commit changed. */
  moreFiles: number;
  /** The commit lists all of its files, so nobody can know better which ones they are. */
  exact: boolean;
  /** Its files are the ones its commit names, and not only the ones this conversation is known to have changed. */
  readonly listed: boolean;
  /** Which files it changed depends on what happened before the first thing here. */
  unsure: boolean;
  /** Explanations given while it was the work at hand. */
  readonly notes: LedgerActivityRecord[];
  /** Explanations about it from a run that did not work on it. They add words, and do not say what it is or how it ended. */
  readonly remarks: LedgerActivityRecord[];
}

export interface UncommittedFiles {
  readonly paths: readonly string[];
  readonly since?: string;
  readonly until?: string;
}

/** An uncommitted change to one file in one checkout. */
interface OpenFile {
  readonly path: string;
  readonly place: string;
  readonly repository: string | undefined;
  readonly edits: LedgerActivityRecord[];
  /** The file did not exist before, so removing it again leaves nothing to commit. */
  readonly created: boolean;
  /** It was removed, and nothing here says whether it existed before. */
  readonly unsure?: boolean;
}

/**
 * Go through what a conversation did, in the order it happened, and tell the
 * changes apart. A commit takes the open edits to its files, and whatever no
 * commit took is one more change. It depends on nothing but the activity.
 */
export class Timeline {
  readonly units: readonly WorkUnit[];
  /** The change that is not committed yet. */
  readonly open: WorkUnit | undefined;
  /** Position of each activity. */
  readonly position: ReadonlyMap<string, number>;
  /** Explanations whose place depends on nothing that happened before the first thing here. */
  readonly placed = new Set<string>();
  private readonly files = new Map<string, OpenFile[]>();
  private readonly commits = new Map<string, LedgerActivityRecord>();
  /** Which files of each edit went into which change. One edit can be spread over several. */
  private readonly parts = new Map<string, Map<WorkUnit, Set<string>>>();
  /** Commits that merging a pull request made, which are no changes of their own. */
  private readonly merges: ReadonlySet<string>;
  /** The open files each committed change took. */
  private readonly taken = new Map<WorkUnit, readonly OpenFile[]>();
  /** The edits each version of a commit held when it was made. */
  private readonly contents = new Map<string, readonly string[]>();
  /** Position at which what an edit did was thrown away. */
  private readonly dropped = new Map<string, number>();

  constructor(
    readonly items: readonly LedgerActivityRecord[],
    /** Commits that somebody else made in the same checkout. */
    private readonly outside: ReadonlySet<string>,
    /** What was explained in this run waits, because its work is not all recorded yet. */
    activeRun?: string,
  ) {
    this.position = new Map(items.map((item, index) => [item.id, index]));
    this.merges = new Set(items.flatMap((item) => item.activity.pullRequest?.mergeCommit ?? []));
    const units: WorkUnit[] = [];
    for (const item of items) {
      const { type } = item.activity;
      if (type === "edit") this.edit(item);
      // Without any files it is about everything the conversation has not committed.
      else if (type === "discard") for (const file of this.claim(item, item.activity.files === undefined)) this.drop(file, item);
      else if (type === "commit" || type === "merge") this.commit(item, units);
    }
    this.open = this.openUnit();
    if (this.open) units.push(this.open);
    for (const notes of this.explained(units, activeRun).values()) units.push({ ...emptyUnit(), exact: true, notes });
    this.units = units;
  }

  /**
   * The change that most files of these edits went into, or most of the named
   * ones if any did. Of two equal ones, the one that is committed, and then the
   * first. A file that went into several counts for the one with most of the edits.
   */
  busiest(edits: readonly string[], among?: readonly string[]): WorkUnit | undefined {
    const wanted = among && new Set(among);
    const files = new Map<string, Map<WorkUnit, number>>();
    for (const id of edits) {
      for (const [unit, paths] of this.parts.get(id) ?? []) {
        for (const path of paths) {
          if (wanted?.has(path) === false) continue;
          const counts = files.get(path) ?? new Map<WorkUnit, number>();
          files.set(path, counts.set(unit, (counts.get(unit) ?? 0) + 1));
        }
      }
    }
    if (files.size === 0 && among) return this.busiest(edits);
    const most = (counts: ReadonlyMap<WorkUnit, number>): WorkUnit | undefined =>
      [...counts].sort(([left, some], [right, others]) => others - some || Number(left === this.open) - Number(right === this.open) || this.order(left) - this.order(right))[0]?.[0];
    const units = new Map<WorkUnit, number>();
    for (const counts of files.values()) {
      const unit = most(counts) as WorkUnit;
      units.set(unit, (units.get(unit) ?? 0) + 1);
    }
    return most(units);
  }

  private order(unit: WorkUnit): number {
    const first = unit.commits[0];
    return first ? this.at(first) : this.items.length;
  }

  private assign(files: readonly OpenFile[], unit: WorkUnit): void {
    for (const file of files) {
      for (const { id } of file.edits) {
        const parts = this.parts.get(id) ?? new Map<WorkUnit, Set<string>>();
        parts.set(unit, new Set([...(parts.get(unit) ?? []), file.path]));
        this.parts.set(id, parts);
      }
    }
  }

  /** Position of a commit, or the end when it is not here. */
  madeAt(sha: string): number {
    const commit = this.commits.get(sha);
    return commit ? this.at(commit) : this.items.length;
  }

  at(item: LedgerActivityRecord): number {
    return this.position.get(item.id) ?? 0;
  }

  /**
   * Whether a commit is part of what another one ends. Undefined when nothing
   * here says so, because that one or the parents of one on the way are not known.
   */
  leadsTo(sha: string, end: string): boolean | undefined {
    let known = true;
    const seen = new Set<string>();
    for (const queue = [end]; queue.length > 0; ) {
      const next = queue.pop() as string;
      if (next === sha) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      const commit = this.commits.get(next)?.activity.commit;
      if (next === end ? !commit?.parents : commit && !commit.parents) known = false;
      queue.push(...(commit?.parents ?? []));
    }
    return known ? false : undefined;
  }

  /** The last edit to any of these files, up to a position. */
  lastEditOf(files: Iterable<string>, before = this.items.length): LedgerActivityRecord | undefined {
    const names = new Set(files);
    for (let index = before - 1; index >= 0; index -= 1) {
      const item = this.items[index] as LedgerActivityRecord;
      if (item.activity.type === "edit" && item.activity.files?.some((file) => names.has(file.path))) return item;
    }
    return undefined;
  }

  /** Files with uncommitted changes in one checkout, and when the first and the last of those were made. */
  uncommittedIn(origin: LedgerOrigin): UncommittedFiles {
    const place = placeOf(origin);
    const files = [...this.files.values()].flat().filter((file) => file.place === place && (file.repository === undefined || origin.repository === undefined || file.repository === origin.repository));
    const times = files.flatMap((file) => file.edits.map((edit) => edit.at)).sort();
    const [since, until] = [times[0], times.at(-1)];
    return { paths: files.map((file) => file.path), ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }) };
  }

  private edit(item: LedgerActivityRecord): void {
    const { origin, files = [] } = item.activity;
    const place = placeOf(origin);
    const find = (path: string): OpenFile | undefined => this.files.get(path)?.find((file) => file.place === place && file.repository === origin.repository);
    for (const { path, kind, previousPath } of files) {
      const known = find(path);
      const moved = kind === "renamed" && previousPath !== undefined && previousPath !== path ? find(previousPath) : undefined;
      if (moved) this.close(moved);
      // The old name of a file that was committed before is a change of its own: it is gone.
      if (kind === "renamed" && previousPath !== undefined && previousPath !== path && !moved?.created) {
        this.keep({ path: previousPath, place, repository: origin.repository, edits: [...(moved?.edits ?? []), item], created: false, unsure: true });
      }
      if (kind === "deleted" && known?.created) {
        this.drop(known, item);
        continue;
      }
      if (known) this.close(known);
      const created = known ? known.created || (kind === "added" && !wasDeleted(known)) : kind === "added" || kind === "renamed";
      this.keep({ path, place, repository: origin.repository, edits: [...(moved?.edits ?? []), ...(known?.edits ?? []), item], created, unsure: kind === "deleted" || known?.unsure === true || moved?.unsure === true });
    }
  }

  private keep(file: OpenFile): void {
    this.files.set(file.path, [...(this.files.get(file.path) ?? []), file]);
  }

  private close(file: OpenFile): void {
    const left = (this.files.get(file.path) ?? []).filter((other) => other !== file);
    if (left.length > 0) this.files.set(file.path, left);
    else this.files.delete(file.path);
  }

  private drop(file: OpenFile, by: LedgerActivityRecord): void {
    const { until } = by.activity;
    const later = until === undefined ? [] : file.edits.filter((edit) => edit.at > until);
    this.close(file);
    if (later.length > 0) this.keep({ ...file, edits: later });
    for (const edit of file.edits) if (!later.includes(edit)) this.dropped.set(edit.id, this.at(by));
  }

  /**
   * The open files a commit or a discard is about. Somebody else's takes only
   * what is in its own checkout. A conversation can have moved to another one
   * with its changes, so for its own the checkout does not matter.
   */
  private claim(item: LedgerActivityRecord, everything: boolean): readonly OpenFile[] {
    const { origin, files = [] } = item.activity;
    const place = placeOf(origin);
    const paths = everything ? this.files.keys() : new Set(files.flatMap((file) => [file.path, ...(file.previousPath === undefined ? [] : [file.previousPath])]));
    return [...paths].flatMap((path) => {
      const open = (this.files.get(path) ?? []).filter((file) => file.repository === undefined || origin.repository === undefined || file.repository === origin.repository);
      return this.outside.has(item.id) ? open.filter((file) => file.place === place) : open;
    });
  }

  private commit(item: LedgerActivityRecord, units: WorkUnit[]): void {
    const { type, commit, files, moreFiles = 0 } = item.activity;
    if (!commit) return;
    this.commits.set(commit.sha, item);
    const own = !this.outside.has(item.id) && commit.foreign !== true;
    // A long list of files is cut, so a commit that says so can hold anything that was open.
    const cut = type === "commit" && (files === undefined || moreFiles > 0);
    const claimed = this.claim(item, cut && own);
    const named = [...new Set((files ?? []).map((file) => file.path))];
    const edits = distinct(claimed.flatMap((file) => file.edits));
    const earlier = type === "commit" ? this.earlierVersion(item, units) : undefined;
    // What a merge or somebody else brings in is not this conversation's work, and an empty commit is no work.
    if (!earlier && edits.length === 0 && (type === "merge" || !own || this.merges.has(commit.sha) || (named.length === 0 && !cut))) return;
    for (const file of claimed) this.close(file);
    // Somebody else's commit can hold other work as well, so only this conversation's files count.
    const listed = type === "commit" && (earlier ? earlier.listed : own);
    const paths = [...new Set([...(listed ? named : []), ...(!listed || cut ? claimed.map((file) => file.path) : [])])];
    // An open file that a cut list may hold is one of those it does not name.
    const unnamed = listed ? Math.max(0, moreFiles - (paths.length - named.length)) : 0;
    if (!earlier) {
      const unit: WorkUnit = { ...emptyUnit(), commits: [item], edits: [...edits], files: paths, moreFiles: unnamed, exact: listed && !cut, listed };
      this.assign(claimed, unit);
      this.taken.set(unit, claimed);
      this.contents.set(item.id, edits.map(({ id }) => id));
      return void units.push(unit);
    }
    earlier.commits.push(item);
    // A file that was amended out of the commit is not committed any more.
    const before = this.taken.get(earlier) ?? [];
    const dropped = listed && !cut && named.length > 0 ? before.filter((file) => !named.includes(file.path)) : [];
    for (const file of dropped) {
      this.keep(file);
      for (const { id } of file.edits) this.parts.get(id)?.get(earlier)?.delete(file.path);
    }
    const held = [...before.filter((file) => !dropped.includes(file)), ...claimed];
    this.assign(claimed, earlier);
    this.taken.set(earlier, held);
    earlier.edits.splice(0, earlier.edits.length, ...distinct(held.flatMap((file) => file.edits)));
    this.contents.set(item.id, earlier.edits.map(({ id }) => id));
    if (listed && paths.length > 0) Object.assign(earlier, { files: paths, moreFiles: unnamed, exact: !cut });
    else if (!listed) Object.assign(earlier, { files: [...new Set(held.map((file) => file.path))] });
  }

  /**
   * The change this commit is a new version of. Amending and rebasing keep the
   * date a change was written. Two commits written in one second are told apart
   * by what they say and touch, and by one being built on the other.
   */
  private earlierVersion(item: LedgerActivityRecord, units: readonly WorkUnit[]): WorkUnit | undefined {
    const { commit } = item.activity;
    if (!commit?.authoredAt) return undefined;
    const candidates = units.filter((unit) => {
      const last = unit.commits.at(-1)?.activity;
      return last?.type === "commit" && last.commit?.authoredAt === commit.authoredAt && unit.commits.every((other) => this.leadsTo(other.activity.commit?.sha ?? "", commit.sha) !== true);
    });
    const lastOf = (unit: WorkUnit): LedgerActivityRecord["activity"] | undefined => unit.commits.at(-1)?.activity;
    const touched = new Set((item.activity.files ?? []).map((file) => file.path));
    return (
      candidates.find((unit) => lastOf(unit)?.commit?.subject === commit.subject) ??
      candidates.find((unit) => lastOf(unit)?.files?.some((file) => touched.has(file.path)))
    );
  }

  private openUnit(): WorkUnit | undefined {
    const files = [...this.files.values()].flat();
    // A lockfile or a credentials file on its own says nothing worth a receipt.
    if (!files.some((file) => !isOmitted(file))) return undefined;
    const unit: WorkUnit = { ...emptyUnit(), edits: [...distinct(files.flatMap((file) => file.edits))], files: [...new Set(files.map((file) => file.path))].sort(), unsure: files.some((file) => file.unsure) };
    this.assign(files, unit);
    return unit;
  }

  /**
   * Give each explanation to the change its run was busy with: what it edited
   * since it last explained or committed something, or what was in that commit
   * when it edited nothing since, or what it did next. A run without any work can still say something about the last
   * change, unless it gives that a name, which is then about something else.
   * What is left belongs to no work, like the words about work that was thrown
   * away after them.
   */
  private explained(units: readonly WorkUnit[], activeRun: string | undefined): ReadonlyMap<string, LedgerActivityRecord[]> {
    const alone = new Map<string, LedgerActivityRecord[]>();
    const committed = new Map(units.flatMap((unit) => unit.commits.map((commit) => [commit.id, unit] as const)));
    for (const [index, item] of this.items.entries()) {
      const { run } = item.activity.origin;
      if (!item.activity.explanation || (activeRun !== undefined && run === activeRun)) continue;
      const own = this.workNear(index, committed, (other) => other.activity.origin.run === run);
      if (own) {
        own.notes.push(item);
        continue;
      }
      const last = own === undefined && item.activity.explanation.title === undefined ? this.workNear(index, committed, () => true, true) : undefined;
      if (last) last.remarks.push(item);
      else alone.set(run ?? "", [...(alone.get(run ?? "") ?? []), item]);
    }
    return alone;
  }

  /** The change that was worked on near a position, or null when that work was thrown away later. */
  private workNear(index: number, committed: ReadonlyMap<string, WorkUnit>, wanted: (item: LedgerActivityRecord) => boolean, onlyBefore = false): WorkUnit | null | undefined {
    const from = (step: 1 | -1): WorkUnit | null | undefined => {
      const edits: string[] = [];
      let gone = false;
      const place = (): void => void (step === -1 && !onlyBefore && this.placed.add((this.items[index] as LedgerActivityRecord).id));
      for (let position = index + step; position >= 0 && position < this.items.length; position += step) {
        const item = this.items[position] as LedgerActivityRecord;
        if (!wanted(item)) continue;
        if (item.activity.explanation && edits.length + Number(gone) > 0) {
          place();
          break;
        }
        // What a run was asked comes before what it did.
        if (item.activity.type === "request") place();
        if (this.parts.has(item.id)) edits.push(item.id);
        else if ((this.dropped.get(item.id) ?? -1) > index) gone = true;
        const unit = committed.get(item.id);
        if (unit) place();
        // Files can be taken out of a commit again, and then it matters where most of them went.
        if (unit) return this.busiest(edits) ?? (gone ? null : (this.busiest(this.contents.get(item.id) ?? []) ?? unit));
      }
      return this.busiest(edits) ?? (gone ? null : undefined);
    };
    const before = from(-1);
    return before !== undefined || onlyBefore ? before : from(1);
  }
}

export function emptyUnit(): WorkUnit {
  return { commits: [], edits: [], files: [], moreFiles: 0, exact: false, listed: false, unsure: false, notes: [], remarks: [] };
}

/** The checkout something happened in. */
function placeOf(origin: LedgerOrigin): string {
  return origin.worktree === undefined ? "" : `${origin.computer ?? ""}\n${origin.worktree}`;
}

function wasDeleted({ path, edits }: OpenFile): boolean {
  return edits.some((edit) => edit.activity.files?.some((file) => file.path === path && file.kind === "deleted"));
}

/** Whether only the name of this file was recorded, because of what it holds. */
function isOmitted({ path, edits }: OpenFile): boolean {
  const file = edits.at(-1)?.activity.files?.find((item) => item.path === path || item.previousPath === path);
  return file?.omitted === "secret" || file?.omitted === "generated" || file?.omitted === "binary";
}

function distinct(items: readonly LedgerActivityRecord[]): readonly LedgerActivityRecord[] {
  return [...new Map(items.map((item) => [item.id, item])).values()].sort((left, right) => compareText(left.at, right.at) || compareText(left.clock, right.clock));
}
