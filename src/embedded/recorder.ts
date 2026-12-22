import type { Ledger } from "./ledger.js";
import type { LedgerActivity, LedgerCommandOutcome, LedgerExplanation, LedgerFileChange, LedgerOrigin } from "./model.js";
import { classifyCommand, classifyPath, commandActivityType, filterFiles, type LedgerCapturePolicy } from "./policy.js";
import { clip } from "./text.js";

export interface LedgerRecorderOptions {
  readonly origin: LedgerOrigin;
  readonly policy?: LedgerCapturePolicy;
}

export interface EditInput {
  readonly files: readonly LedgerFileChange[];
  readonly patches?: Readonly<Record<string, string>>;
  readonly summary?: string;
  readonly at?: string;
  /** Identity of this observation, so reading it twice records it once. */
  readonly key?: string;
}

export interface CommandInput {
  readonly text: string;
  readonly exitCode?: number;
  /** Overrides what the exit code says, for hosts that only know whether it failed. */
  readonly outcome?: LedgerCommandOutcome;
  readonly durationMs?: number;
  readonly output?: string;
  readonly at?: string;
  readonly key?: string;
}

export interface CommitInput {
  readonly sha: string;
  readonly subject: string;
  readonly parents?: readonly string[];
  /** Commits this one reverts. */
  readonly reverts?: readonly string[];
  readonly files?: readonly LedgerFileChange[];
  readonly at?: string;
  /** Git's author date, which survives amending and rebasing. */
  readonly authoredAt?: string;
  /** Somebody else wrote it. */
  readonly foreign?: boolean;
}

const maxCommandText = 2_000;
const maxOutput = 16_000;

/**
 * Turns what a host observes into Ledger activity. It applies the project's
 * policy, so a host can report everything and let the recorder decide.
 */
export class LedgerRecorder {
  constructor(
    private readonly ledger: Ledger,
    private readonly options: LedgerRecorderOptions,
  ) {}

  /** What someone asked for. It names the work that follows. */
  async request(text: string, options: { readonly at?: string; readonly key?: string } = {}): Promise<string | undefined> {
    if (!text.trim()) return undefined;
    return this.record({ type: "request", summary: this.short(text, 1_000), basis: "authored", ...keyed(options.key) }, options.at);
  }

  async edit(input: EditInput): Promise<string | undefined> {
    const all = filterFiles(input.files.map(withPlainPath), this.options.policy).map((file) => withSymbols(file, input.patches?.[file.path]));
    if (all.length === 0) return undefined;
    const { files, moreFiles } = capFiles(all);
    const [id] = await this.ledger.append([
      {
        activity: this.activity({ type: "edit", summary: input.summary ? this.short(input.summary, 1_000) : describeFiles(all), basis: "observed", files, ...moreFiles, ...keyed(input.key) }),
        at: input.at,
        ...(this.options.policy?.patches === false || !input.patches ? {} : { patches: input.patches }),
      },
    ]);
    return id;
  }

  /** Record a command. Commands that only read are skipped unless the policy keeps them. */
  async command(input: CommandInput): Promise<string | undefined> {
    const kind = classifyCommand(input.text);
    if (kind === "read" && !this.options.policy?.readOnlyCommands) return undefined;
    const outcome = input.outcome ?? (input.exitCode === undefined ? "unknown" : input.exitCode === 0 ? "passed" : "failed");
    const keepOutput = outcome === "failed" && this.options.policy?.failureOutput !== false && input.output;
    const [id] = await this.ledger.append([
      {
        activity: this.activity({
          type: commandActivityType(kind),
          summary: this.short(input.text, 200),
          basis: "observed",
          command: {
            text: this.short(input.text, maxCommandText),
            outcome,
            ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
            ...(input.durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(input.durationMs)) }),
          },
          ...keyed(input.key),
        }),
        at: input.at,
        // The end of a failure's output usually says what failed. Cutting first could hide the start of a secret.
        ...(keepOutput ? { output: this.ledger.sanitize(keepOutput.slice(-maxOutput * 8)).slice(-maxOutput) } : {}),
      },
    ]);
    return id;
  }

  /** Record commits. One commit seen by several computers is shown once. */
  async commits(commits: readonly CommitInput[]): Promise<readonly (string | undefined)[]> {
    return this.ledger.append(
      commits.map((commit) => ({
        activity: this.activity({
          type: (commit.parents?.length ?? 0) > 1 ? "merge" : "commit",
          summary: this.short(commit.subject, 1_000),
          basis: "observed",
          key: `commit:${commit.sha}`,
          commit: {
            sha: commit.sha,
            subject: this.short(commit.subject, 1_000),
            ...(commit.parents ? { parents: commit.parents } : {}),
            ...(commit.reverts?.length ? { reverts: commit.reverts } : {}),
            ...(commit.authoredAt ? { authoredAt: new Date(commit.authoredAt).toISOString() } : {}),
            ...(commit.foreign ? { foreign: true } : {}),
          },
          ...(commit.files ? spreadFiles(filterFiles(commit.files.map(withPlainPath), this.options.policy)) : {}),
        }),
        at: commit.at,
      })),
    );
  }

  /** Record that a pull request was opened, merged, closed, or opened again. Hearing the same twice records nothing. */
  async pullRequest(input: NonNullable<LedgerActivity["pullRequest"]> & { readonly at?: string }): Promise<string | undefined> {
    const { at, ...pullRequest } = input;
    const { session } = this.options.origin;
    const [last] = (await this.ledger.activity({ pullRequest: this.ledger.sanitize(pullRequest.url), ...(session === undefined ? {} : { session }), limit: 1 })).items;
    if (last?.activity.pullRequest?.state === pullRequest.state) return last.id;
    return this.record(
      {
        type: "pull-request",
        summary: this.short(`${pullRequest.state === "open" ? "Opened" : pullRequest.state === "merged" ? "Merged" : "Closed"} ${pullRequest.title ?? pullRequest.url}`, 1_000),
        basis: "observed",
        // Each step names the one before, so two computers that saw the same steps record the same facts.
        key: `pull-request:${pullRequest.url}:${pullRequest.state}${last ? `:${last.id}` : ""}`,
        pullRequest,
      },
      at,
    );
  }

  async release(input: NonNullable<LedgerActivity["release"]> & { readonly at?: string }): Promise<string | undefined> {
    const { at, ...release } = input;
    return this.record({ type: "release", summary: `Released ${release.version}`, basis: "observed", key: `release:${release.version}`, release }, at);
  }

  async note(text: string, options: { readonly at?: string; readonly key?: string } = {}): Promise<string | undefined> {
    return this.record({ type: "note", summary: this.short(text, 2_000), basis: "authored", ...keyed(options.key) }, options.at);
  }

  /**
   * Explain the work at hand. Consolidation puts it into the receipt of what
   * this run was doing at that moment, once that is recorded, and only once.
   */
  async explain(explanation: LedgerExplanation, options: { readonly at?: string; readonly key?: string } = {}): Promise<string | undefined> {
    const { title, summary, why, decisions, failedApproaches, invariants, followUps } = explanation;
    const text = title ?? [summary, why, decisions, failedApproaches, invariants].find((items) => items?.length)?.[0] ?? followUps?.[0]?.text ?? "Explained the work";
    return this.record({ type: "note", summary: this.short(text, 2_000) || "Explained the work", basis: "authored", explanation, ...keyed(options.key) }, options.at);
  }

  /** Say that uncommitted changes to these files are gone, so nobody waits for them to be finished. */
  async discard(paths: readonly string[], options: { readonly at?: string; readonly key?: string } = {}): Promise<string | undefined> {
    const files = filterFiles(paths.map((path) => withPlainPath({ path, kind: "modified" })), this.options.policy);
    if (files.length === 0) return undefined;
    return this.record({ type: "discard", summary: `Discarded changes to ${files.length} ${files.length === 1 ? "file" : "files"}`, basis: "observed", ...spreadFiles(files), ...keyed(options.key) }, options.at);
  }

  /** Say plainly that part of the history was not recorded. */
  async gap(gap: NonNullable<LedgerActivity["gap"]>, summary: string): Promise<string | undefined> {
    return this.record({ type: "gap", summary: this.short(summary, 1_000), basis: "observed", gap }, gap.to);
  }

  private async record(activity: Omit<LedgerActivity, "origin">, at?: string): Promise<string | undefined> {
    const [id] = await this.ledger.append([{ activity: this.activity(activity), at }]);
    return id;
  }

  /** Cutting first could leave the start of a secret that no longer looks like one. */
  private short(text: string, max: number): string {
    return clip(this.ledger.sanitize(text), max);
  }

  private activity(activity: Omit<LedgerActivity, "origin">): LedgerActivity {
    return { ...activity, origin: this.options.origin };
  }
}

const maxFiles = 1_000;
const maxFileBytes = 120_000;

/** A change can touch more files than one event can hold. Keep the first ones and count the rest. */
function capFiles(files: readonly LedgerFileChange[]): { readonly files: readonly LedgerFileChange[]; readonly moreFiles: { readonly moreFiles?: number } } {
  let bytes = 0;
  let kept = 0;
  for (const file of files) {
    bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
    if (kept >= maxFiles || bytes > maxFileBytes) break;
    kept += 1;
  }
  return { files: files.slice(0, kept), moreFiles: kept < files.length ? { moreFiles: files.length - kept } : {} };
}

function spreadFiles(all: readonly LedgerFileChange[]): Pick<LedgerActivity, "files" | "moreFiles"> {
  const { files, moreFiles } = capFiles(all);
  return { files, ...moreFiles };
}

function keyed(key: string | undefined): { readonly key?: string } {
  return key ? { key } : {};
}

/** One spelling for each path, or the same file would count as two. */
function withPlainPath(file: LedgerFileChange): LedgerFileChange {
  const plain = (path: string): string => path.replace(/\/(?:\.?\/)+/g, "/").replace(/^(?:\.\/)+/, "") || path;
  return { ...file, path: plain(file.path), ...(file.previousPath === undefined ? {} : { previousPath: plain(file.previousPath) }) };
}

function withSymbols(file: LedgerFileChange, patch: string | undefined): LedgerFileChange {
  if (file.symbols || file.omitted || !patch) return file;
  const symbols = symbolsFromPatch(patch);
  return symbols.length > 0 ? { ...file, symbols } : file;
}

export function describeFiles(files: readonly LedgerFileChange[]): string {
  const [first] = files;
  if (!first) return "No files";
  if (files.length === 1) return `${first.kind[0]?.toUpperCase()}${first.kind.slice(1)} ${first.path}`;
  return `Changed ${files.length} files`;
}

const declaration =
  /^(\s*)(?:(?:export|default|public|private|protected|internal|static|final|abstract|async|override|open|declare|pub(?:\([^)]*\))?|unsafe|const(?=\s+fn))\s+)*(function\*?|class|interface|type|enum|namespace|struct|trait|impl|fn|func|def|protocol|extension|actor|const|let|var)\s+(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]*)/;
const maxSymbolsPerFile = 40;

/** Names declared on changed lines, or enclosing them according to Git's hunk headers. */
export function symbolsFromPatch(patch: string): readonly string[] {
  const symbols = new Set<string>();
  for (const line of patch.split("\n")) {
    if (symbols.size >= maxSymbolsPerFile) break;
    if (/^(?:\+\+\+|---)/.test(line)) continue;
    const hunk = /^@@ [^@]*@@ ?(.*)$/.exec(line);
    const text = hunk ? hunk[1] : /^[+-]/.test(line) ? line.slice(1) : undefined;
    const match = text ? declaration.exec(text) : null;
    if (!match) continue;
    // A variable inside a function body is not something to look up later.
    if (/^(?:const|let|var)$/.test(match[2] as string) && (match[1] as string).length > 0) continue;
    symbols.add(match[3] as string);
  }
  return [...symbols];
}

const groupingDirectories = new Set(["apps", "packages", "libs", "lib", "crates", "services", "modules", "plugins", "tools", "src", "source", "Sources", "app", "internal", "cmd", "pkg"]);

/** A short name for the part of the project a path belongs to. */
export function areaOf(path: string): string {
  const directories = path.split("/").slice(0, -1).filter((part) => !/^\.{0,2}$/.test(part));
  if (directories.length === 0) return /\.(?:mdx?|txt|rst)$/i.test(path) ? "docs" : "root";
  if (/^docs?$/i.test(directories[0] as string)) return "docs";
  if (/^(?:tests?|spec|__tests__|e2e)$/i.test(directories[0] as string)) return "tests";
  const named = directories.find((part) => !groupingDirectories.has(part) && !part.startsWith("."));
  const area = named ?? (directories.find((part) => !part.startsWith(".")) as string | undefined) ?? (directories[0] as string).slice(1);
  return area.toLowerCase();
}

/** Areas of a set of files, most touched first. */
export function areasOf(paths: readonly string[], limit = 8): readonly string[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    if (classifyPath(path) === "generated") continue;
    const area = areaOf(path);
    counts.set(area, (counts.get(area) ?? 0) + 1);
  }
  return [...counts]
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .slice(0, limit)
    .map(([area]) => area);
}
