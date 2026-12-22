import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LedgerError } from "../machine.js";
import { uncommittedFiles } from "./consolidate.js";
import { sha256 } from "./identity.js";
import type { Ledger } from "./ledger.js";
import type { LedgerFileChange, LedgerOrigin } from "./model.js";
import type { LedgerCapturePolicy } from "./policy.js";
import { LedgerRecorder, type CommitInput } from "./recorder.js";

const run = promisify(execFile);

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
  return stdout;
}

async function tryGit(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return await git(root, args);
  } catch {
    return undefined;
  }
}

const commitPage = 200;
const defaultMaxCommits = 1_000;
const commitPattern = /^[0-9a-f]{40,64}$/;

export interface ReadCommitsOptions {
  readonly root: string;
  /** Leave out commits reachable from here. */
  readonly since?: string;
  readonly until?: string;
  /** Most commits to read, counting from the oldest. */
  readonly limit?: number;
  /** Commits to pass over first, counting from the oldest. */
  readonly skip?: number;
  /** Follow the branch itself: a merge counts as one commit with everything it brought in. */
  readonly firstParent?: boolean;
}

/** Commits with their changed files, oldest first. */
export async function readCommits(options: ReadCommitsOptions): Promise<readonly CommitInput[]> {
  const until = options.until ?? "HEAD";
  for (const revision of [options.since, until]) {
    if (revision !== undefined && (revision.startsWith("-") || /[\s\0]/.test(revision))) {
      throw new LedgerError("invalid-argument", `Not a Git revision: ${revision}`);
    }
  }
  const range = options.since ? [`${options.since}..${until}`] : [until];
  // Git counts limits from the newest commit, so pick the ones to read by name.
  const parents = options.firstParent ? ["--first-parent"] : [];
  const listed = (await git(options.root, ["rev-list", "--reverse", ...parents, ...range, "--"])).split("\n").filter(Boolean);
  const skip = Math.max(0, Math.floor(options.skip ?? 0));
  return describeCommits(options.root, listed.slice(skip, skip + Math.max(1, Math.floor(options.limit ?? 500))), options.firstParent === true);
}

async function describeCommits(root: string, wanted: readonly string[], firstParent: boolean): Promise<readonly CommitInput[]> {
  if (wanted.length === 0) return [];
  const output = await git(root, [
    "log",
    "--no-walk=unsorted",
    ...(firstParent ? ["--diff-merges=first-parent"] : []),
    "--no-renames",
    "--no-ext-diff",
    "--raw",
    "--numstat",
    "--abbrev=40",
    "--format=%x1e%H%x1f%P%x1f%cI%x1f%aI%x1f%ae%x1f%s%x1f%b%x1d",
    ...wanted,
    "--",
  ]);
  const authors = await ownAuthors(root);
  return output.split("\x1e").slice(1).map((text) => parseCommit(text, authors));
}

/** What Git notes when a commit is made in a checkout, and not when one is fetched or checked out, or when a rebase begins on one. */
const madeHere = /^(?:commit|cherry-pick|revert|rebase(?!.*(?:\((?:start|finish|abort)\)|finished|: checkout )))\b/;
/** A commit of something new. Amending and rebasing keep the author of what they change. */
const writtenHere = /^commit(?: \((?:initial|merge)\))?:/;

interface MadeCommit {
  readonly sha: string;
  readonly author: string;
  /** What Git did, such as `commit` or `rebase (pick)`. */
  readonly action: string;
}

/** Commits that were made in this checkout, latest first, whatever branch they were on. */
async function madeCommits(root: string, since?: string): Promise<readonly MadeCommit[]> {
  const log = await tryGit(root, ["log", "-g", "-n", "2000", ...(since ? [`--since=${since}`] : []), "--format=%H%x1f%ae%x1f%gs", "HEAD", "--"]);
  return (log ?? "").split("\n").flatMap((line) => {
    const [sha = "", author = "", action = ""] = line.split("\x1f");
    return madeHere.test(action) ? [{ sha, author: author.toLowerCase(), action }] : [];
  });
}

/** Who commits in this checkout: the configured address, and any other that something new was committed with here. */
async function ownAuthors(root: string): Promise<ReadonlySet<string>> {
  const configured = [(await tryGit(root, ["config", "user.email"]))?.trim(), process.env.GIT_AUTHOR_EMAIL].flatMap((email) => (email ? [email.toLowerCase()] : []));
  return new Set([...configured, ...(await madeCommits(root)).flatMap(({ author, action }) => (writtenHere.test(action) ? [author] : []))]);
}

function parseCommit(text: string, authors: ReadonlySet<string>): CommitInput {
  const end = text.indexOf("\x1d");
  const [sha = "", parents = "", at = "", authoredAt = "", author = "", subject = "", body = ""] = text.slice(0, end).split("\x1f");
  const files = new Map<string, LedgerFileChange>();
  for (const line of text.slice(end + 1).split("\n")) {
    const raw = /^:\d+ \d+ [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*\t(.+)$/.exec(line);
    if (raw && !raw[2]?.startsWith('"')) {
      const kind = raw[1] === "A" ? "added" : raw[1] === "D" ? "deleted" : "modified";
      files.set(raw[2] as string, { path: raw[2] as string, kind });
      continue;
    }
    const counts = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    const file = counts ? files.get(counts[3] as string) : undefined;
    if (!counts || !file) continue;
    files.set(file.path, counts[1] === "-" ? { ...file, omitted: "binary" } : { ...file, additions: Number(counts[1]), deletions: Number(counts[2]) });
  }
  const reverts = [...body.matchAll(/This reverts commit ([0-9a-f]{40,64})/g)].map((match) => match[1] as string);
  return {
    sha,
    subject: subject || sha.slice(0, 12),
    at,
    ...(authoredAt ? { authoredAt } : {}),
    ...(authors.size > 0 && !authors.has(author.toLowerCase()) ? { foreign: true } : {}),
    parents: parents.split(" ").filter(Boolean),
    files: [...files.values()],
    ...(reverts.length > 0 ? { reverts } : {}),
  };
}

export interface CaptureTarget {
  readonly root: string;
  /** Names this checkout in the Ledger, for example a worktree id. */
  readonly checkout: string;
  readonly origin: LedgerOrigin;
  /** Who made a commit, when that can differ from `origin`, for example by when it was made. */
  readonly originOf?: (commit: CommitInput) => LedgerOrigin;
  readonly policy?: LedgerCapturePolicy;
  /** The host was running since the last checkpoint, so a changed working tree is not a gap. */
  readonly watched?: boolean;
  /** Most commits to record at once. More than that is an import, and Git keeps the rest. */
  readonly maxCommits?: number;
}

interface CaptureCheckpoint {
  readonly at: string;
  readonly head?: string;
  readonly tree?: string;
}

export interface ResumeResult {
  readonly commits: number;
  readonly gap?: "recorder-offline" | "history-rewritten" | "bulk-import";
}

/** Remember the state of a checkout, so the next start can tell what happened in between. */
export async function checkpointCapture(ledger: Ledger, target: Pick<CaptureTarget, "root" | "checkout">): Promise<void> {
  const state = await checkoutState(target.root);
  const checkpoint: CaptureCheckpoint = { at: new Date(ledger.now()).toISOString(), ...state };
  await ledger.transact(() => ledger.commit({ meta: { [checkpointKey(target.checkout)]: JSON.stringify(checkpoint) } }));
}

/**
 * Catch up with a checkout after nobody was watching. Commits come back from
 * Git. Uncommitted edits that were overwritten cannot, so a changed working
 * tree is recorded as a gap instead of being passed off as complete history.
 */
export async function resumeCapture(ledger: Ledger, target: CaptureTarget): Promise<ResumeResult> {
  const saved = await ledger.store.meta(checkpointKey(target.checkout));
  const previous = saved ? (JSON.parse(saved) as CaptureCheckpoint) : undefined;
  const current = await checkoutState(target.root);
  const branch = (await tryGit(target.root, ["symbolic-ref", "--short", "-q", "HEAD"]))?.trim();
  const recorderFor = (origin: LedgerOrigin): LedgerRecorder =>
    new LedgerRecorder(ledger, { origin: { ...origin, ...(branch ? { branch } : {}) }, ...(target.policy ? { policy: target.policy } : {}) });
  const recorder = recorderFor(target.origin);
  let result: ResumeResult = { commits: 0 };
  if (previous) {
    const to = new Date(ledger.now()).toISOString();
    const rewritten =
      previous.head !== undefined &&
      previous.head !== current.head &&
      (current.head === undefined || (await tryGit(target.root, ["merge-base", "--is-ancestor", previous.head, current.head])) === undefined);
    // Git may have removed the old commit since. Then nothing says which commits are new.
    const known = previous.head !== undefined && (await tryGit(target.root, ["cat-file", "-e", `${previous.head}^{commit}`])) !== undefined;
    let recovered = 0;
    let skipped = 0;
    if (known && previous.head && current.head && previous.head !== current.head) {
      const total = Number(await git(target.root, ["rev-list", "--count", "--first-parent", `${previous.head}..${current.head}`, "--"]));
      skipped = Math.max(0, total - (target.maxCommits ?? defaultMaxCommits));
      for (;;) {
        const commits = await readCommits({
          root: target.root, since: previous.head, until: current.head, skip: skipped + recovered, limit: commitPage, firstParent: true,
        });
        for (const commit of commits) await (target.originOf ? recorderFor(target.originOf(commit)) : recorder).commits([commit]);
        recovered += commits.length;
        if (commits.length < commitPage) break;
      }
    }
    const unseen = !target.watched && previous.tree !== current.tree;
    const gap = rewritten ? "history-rewritten" : skipped > 0 ? "bulk-import" : unseen ? "recorder-offline" : undefined;
    if (gap) {
      await recorder.gap(
        { reason: gap, from: previous.at, to, recoveredCommits: recovered },
        gap === "history-rewritten"
          ? known || !current.head
            ? "The branch history was rewritten, so earlier commits may no longer be on it."
            : "The last commit seen here is no longer in Git, so commits made since then were not recorded."
          : gap === "bulk-import"
            ? `${skipped} older ${skipped === 1 ? "commit" : "commits"} arrived at once and ${skipped === 1 ? "was" : "were"} left out. Git still has the full history.`
            : "Files changed while nothing was recording. Edits that were overwritten are not in this history.",
      );
    }
    result = { commits: recovered, ...(gap ? { gap } : {}) };
  }
  if (current.head) for (const release of await recentReleases(target.root, current.head)) await recorder.release(release);
  await checkpointCapture(ledger, target);
  return result;
}

const pathsAtOnce = 200;

export interface SettleResult {
  /** Commits that were made here and that nobody had recorded. */
  readonly commits: number;
  /** Files whose changes are gone. */
  readonly discarded: number;
}

/**
 * Compare what a conversation has not committed with its checkout. A file that
 * Git calls unchanged was either committed on a branch that is not checked out
 * any more, and then that commit is recorded, or its changes were undone, and
 * then that is. Otherwise it would count as unfinished work forever. Call it
 * after `resumeCapture`, with the origin the edits were recorded with.
 */
export async function settleCheckout(ledger: Ledger, target: Pick<CaptureTarget, "root" | "origin" | "originOf" | "policy">): Promise<SettleResult> {
  const nothing = { commits: 0, discarded: 0 };
  const { paths, since } = await uncommittedFiles(ledger, target.origin);
  const root = (await tryGit(target.root, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!root || since === undefined) return nothing;
  const clean = await unchangedFiles(root, paths);
  if (clean.length === 0) return nothing;
  const recorderFor = (origin: LedgerOrigin): LedgerRecorder => new LedgerRecorder(ledger, { origin, ...(target.policy ? { policy: target.policy } : {}) });
  const made = [...new Set((await madeCommits(root, new Date(Date.parse(since) - 1_000).toISOString())).map(({ sha }) => sha))].reverse();
  const missing: string[] = [];
  for (const sha of made) if ((await ledger.store.named(`key:commit:${sha}`, 1)).length === 0) missing.push(sha);
  let commits = 0;
  for (const commit of await describeCommits(root, missing, true)) {
    if (!commit.files?.some((file) => clean.includes(file.path))) continue;
    const branch = (await tryGit(root, ["for-each-ref", "--count=1", `--contains=${commit.sha}`, "--format=%(refname:short)", "refs/heads"]))?.trim();
    const { branch: _here, ...origin } = target.originOf?.(commit) ?? target.origin;
    await recorderFor({ ...origin, ...(branch ? { branch } : {}) }).commits([commit]);
    commits += 1;
  }
  const { paths: left, until = "" } = await uncommittedFiles(ledger, target.origin);
  const gone = clean.filter((file) => left.includes(file));
  // Edits can be dated later than now, by whatever saved them.
  const now = new Date(ledger.now()).toISOString();
  if (gone.length > 0) await recorderFor(target.origin).discard(gone, { at: until > now ? until : now });
  return { commits, discarded: gone.length };
}

/** The last commit of a branch that was pushed from this checkout or fetched into it, for `pullRequest`. */
export async function pushedHead(root: string, branch: string): Promise<string | undefined> {
  const listed = await tryGit(root, ["for-each-ref", "--count=1", "--sort=-committerdate", "--format=%(objectname)", `refs/remotes/*/${branch.replace(/[*?[\]\\]/g, "")}`]);
  const head = listed?.trim() ?? "";
  return commitPattern.test(head) ? head : undefined;
}

/** Which of these files have no changes that a commit would take. Ignored ones never get into a commit, so they say nothing. */
async function unchangedFiles(root: string, paths: readonly string[]): Promise<readonly string[]> {
  const unchanged: string[] = [];
  for (let start = 0; start < paths.length; start += pathsAtOnce) {
    const some = paths.slice(start, start + pathsAtOnce).filter((file) => !file.startsWith("/") && !file.startsWith("../"));
    if (some.length === 0) continue;
    const status = await tryGit(root, ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--no-renames", "--", ...some]);
    if (status === undefined) return [];
    const listed = status.split("\0").filter(Boolean).map((entry) => entry.slice(3));
    const named = new Set(listed);
    // A folder that is ignored as a whole is listed without what is in it.
    const folders = listed.filter((name) => name.endsWith("/"));
    unchanged.push(...some.filter((file) => !named.has(file) && !folders.some((folder) => file.startsWith(folder))));
  }
  return unchanged;
}

const recentTags = 10;
/** `v1.2.3`, `1.2.3-beta.1`, or `package@1.2.3`. */
const versionTag = /^(?:.+[@/-])?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/;

/**
 * The newest version tags in a branch's history. A tag can arrive long after
 * it was made, so its key decides whether it is new, not its date.
 */
async function recentReleases(root: string, head: string): Promise<readonly { readonly version: string; readonly commit: string; readonly at: string }[]> {
  const format = "--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)%09%(creatordate:iso-strict)";
  const listed = await tryGit(root, ["for-each-ref", "--merged", head, "--sort=-creatordate", "--count=100", format, "refs/tags"]);
  return (listed ?? "")
    .split("\n")
    .flatMap((line) => {
      const [version = "", object = "", commit = "", at = ""] = line.split("\t");
      return versionTag.test(version) && at ? [{ version, commit: commit || object, at }] : [];
    })
    .slice(0, recentTags)
    .reverse();
}

function checkpointKey(checkout: string): string {
  return `checkpoint:${checkout}`;
}

async function checkoutState(root: string): Promise<{ readonly head?: string; readonly tree?: string }> {
  const head = (await tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]))?.trim();
  const status = await tryGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--no-renames"]);
  if (status === undefined) return {};
  const entries = status.split("\0").filter(Boolean);
  const states = await Promise.all(
    entries.slice(0, 2_000).map(async (entry) => {
      const file = await stat(path.join(root, entry.slice(3))).catch(() => undefined);
      return `${entry}\0${file ? `${file.size}:${file.mtimeMs}` : "missing"}`;
    }),
  );
  return { ...(head && commitPattern.test(head) ? { head } : {}), tree: sha256([String(entries.length), ...states].join("\0")) };
}
