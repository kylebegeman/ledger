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
  /** Which files it changed depends on what happened before the first thing here. */
  unsure: boolean;
  /** Explanations given while it was the work at hand. */
  readonly notes: LedgerActivityRecord[];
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
  private readonly files = new Map<string, OpenFile[]>();
  private readonly commits = new Map<string, LedgerActivityRecord>();
  private readonly owners = new Map<number, WorkUnit>();

  constructor(
    readonly items: readonly LedgerActivityRecord[],
    /** Commits that somebody else made in the same checkout. */
    private readonly outside: ReadonlySet<string>,
    /** What was explained in this run waits, because its work is not all recorded yet. */
    activeRun?: string,
  ) {
    this.position = new Map(items.map((item, index) => [item.id, index]));
    const units: WorkUnit[] = [];
    for (const item of items) {
      const { type } = item.activity;
      if (type === "edit") this.edit(item);
      else if (type === "discard") for (const file of this.claim(item, false)) this.close(file);
      else if (type === "commit" || type === "merge") this.commit(item, units);
    }
    this.open = this.openUnit();
    if (this.open) units.push(this.open);
    for (const unit of units) for (const item of [...unit.edits, ...unit.commits]) this.owners.set(this.at(item), unit);
    for (const notes of this.explained(activeRun).values()) units.push({ commits: [], edits: [], files: [], moreFiles: 0, exact: true, unsure: false, notes });
    this.units = units;
  }

  at(item: LedgerActivityRecord): number {
    return this.position.get(item.id) ?? 0;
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

  /** Files with uncommitted changes in one checkout, and when the first of those was made. */
  uncommittedIn(origin: LedgerOrigin): { readonly paths: readonly string[]; readonly since?: string } {
    const place = placeOf(origin);
    const files = [...this.files.values()].flat().filter((file) => file.place === place && (file.repository === undefined || origin.repository === undefined || file.repository === origin.repository));
    const [since] = files.flatMap((file) => file.edits.map((edit) => edit.at)).sort();
    return { paths: files.map((file) => file.path), ...(since === undefined ? {} : { since }) };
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
        this.keep({ path: previousPath, place, repository: origin.repository, edits: [...(moved?.edits ?? []), item], created: false });
      }
      if (known) this.close(known);
      if (kind === "deleted" && known?.created) continue;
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

  /**
   * The open files a commit or a discard is about. Somebody else's takes only
   * what is in its own checkout. A conversation can have moved to another one
   * with its changes, so for its own the checkout does not matter.
   */
  private claim(item: LedgerActivityRecord, everything: boolean): readonly OpenFile[] {
    const { origin, files = [] } = item.activity;
    const place = placeOf(origin);
    const paths = everything ? this.files.keys() : new Set(files.map((file) => file.path));
    return [...paths].flatMap((path) => {
      const open = (this.files.get(path) ?? []).filter((file) => file.repository === undefined || origin.repository === undefined || file.repository === origin.repository);
      return this.outside.has(item.id) ? open.filter((file) => file.place === place) : open;
    });
  }

  private commit(item: LedgerActivityRecord, units: WorkUnit[]): void {
    const { type, commit, files, moreFiles = 0 } = item.activity;
    if (!commit) return;
    this.commits.set(commit.sha, item);
    const own = !this.outside.has(item.id);
    // A long list of files is cut, so a commit that says so can hold anything that was open.
    const cut = type === "commit" && (files === undefined || moreFiles > 0);
    const claimed = this.claim(item, cut && own);
    const named = [...new Set((files ?? []).map((file) => file.path))];
    const edits = distinct(claimed.flatMap((file) => file.edits));
    const earlier = type === "commit" ? this.earlierVersion(item, units) : undefined;
    // What a merge or somebody else brings in is not this conversation's work, and an empty commit is no work.
    if (!earlier && edits.length === 0 && (type === "merge" || !own || (named.length === 0 && !cut))) return;
    for (const file of claimed) this.close(file);
    // Somebody else's commit can hold other work as well, so only this conversation's files count.
    const listed = type === "commit" && (own || earlier !== undefined);
    const paths = [...new Set([...(listed ? named : []), ...(!listed || cut ? claimed.map((file) => file.path) : [])])];
    // An open file that a cut list may hold is one of those it does not name.
    const unnamed = listed ? Math.max(0, moreFiles - (paths.length - named.length)) : 0;
    if (!earlier) return void units.push({ commits: [item], edits: [...edits], files: paths, moreFiles: unnamed, exact: listed && !cut, unsure: false, notes: [] });
    earlier.commits.push(item);
    earlier.edits.splice(0, earlier.edits.length, ...distinct([...earlier.edits, ...edits]));
    if (paths.length > 0) Object.assign(earlier, { files: paths, moreFiles: unnamed, exact: !cut });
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
      return last?.type === "commit" && last.commit?.authoredAt === commit.authoredAt && unit.commits.every((other) => !this.isAncestor(other.activity.commit?.sha, commit.sha));
    });
    const lastOf = (unit: WorkUnit): LedgerActivityRecord["activity"] | undefined => unit.commits.at(-1)?.activity;
    const touched = new Set((item.activity.files ?? []).map((file) => file.path));
    return (
      candidates.find((unit) => lastOf(unit)?.commit?.subject === commit.subject) ??
      candidates.find((unit) => lastOf(unit)?.files?.some((file) => touched.has(file.path)))
    );
  }

  private isAncestor(sha: string | undefined, of: string): boolean {
    const seen = new Set<string>();
    for (const queue = [of]; queue.length > 0; ) {
      const next = queue.pop() as string;
      if (next === sha) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(this.commits.get(next)?.activity.commit?.parents ?? []));
    }
    return false;
  }

  private openUnit(): WorkUnit | undefined {
    const files = [...this.files.values()].flat();
    // A lockfile or a credentials file on its own says nothing worth a receipt.
    if (!files.some((file) => !isOmitted(file))) return undefined;
    return { commits: [], edits: [...distinct(files.flatMap((file) => file.edits))], files: [...new Set(files.map((file) => file.path))].sort(), moreFiles: 0, exact: false, unsure: files.some((file) => file.unsure), notes: [] };
  }

  /**
   * Give each explanation to the change its run was busy with: the last one it
   * touched before, or the next one after. One from a run without any work is
   * about the last thing the conversation did. What is left belongs to no work.
   */
  private explained(activeRun: string | undefined): ReadonlyMap<string, LedgerActivityRecord[]> {
    const alone = new Map<string, LedgerActivityRecord[]>();
    const owned = [...this.owners.keys()].sort((left, right) => left - right);
    for (const [index, item] of this.items.entries()) {
      const { run = "" } = item.activity.origin;
      if (!item.activity.explanation || (activeRun !== undefined && run === activeRun)) continue;
      const before = owned.filter((position) => position < index).reverse();
      const sameRun = (position: number): boolean => (this.items[position] as LedgerActivityRecord).activity.origin.run === item.activity.origin.run;
      const position = before.find(sameRun) ?? owned.find((other) => other > index && sameRun(other)) ?? before[0];
      if (position !== undefined) (this.owners.get(position) as WorkUnit).notes.push(item);
      else alone.set(run, [...(alone.get(run) ?? []), item]);
    }
    return alone;
  }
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
