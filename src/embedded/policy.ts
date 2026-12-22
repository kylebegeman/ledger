import { coveragePatternMatches } from "../pathPatterns.js";
import type { LedgerActivityType, LedgerFileChange } from "./model.js";

/** What a project records. Everything runs locally, and nothing here calls a model. */
export interface LedgerCapturePolicy {
  /** Coverage patterns that are never recorded, not even by name. */
  readonly exclude?: readonly string[];
  /** Keep diffs of edited files. */
  readonly patches?: boolean;
  /** Keep the output of failed commands. */
  readonly failureOutput?: boolean;
  /** Also record commands that only read, such as listing and searching. */
  readonly readOnlyCommands?: boolean;
}

export type LedgerPathClass = "source" | "secret" | "generated" | "binary" | "ignored";

const secretPaths = [
  /(?:^|\/)\.env(?:\.(?!example$|sample$|template$|dist$)[^/]*)?$/i,
  /(?:^|\/)\.(?:npmrc|netrc|pypirc|pgpass|htpasswd|dockercfg)$/i,
  /(?:^|\/)\.(?:ssh|gnupg|aws|azure|kube)\//i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|age|mobileprovision|p8)$/i,
  /(?:^|\/)(?:credentials|secrets?)(?:\.[^/]*)?\.(?:json|ya?ml|toml|ini|env|txt)$/i,
  /(?:^|\/)(?:credentials|secrets?)$/i,
  /(?:^|\/)service-account[^/]*\.json$/i,
];

const ignoredPaths = [
  /(?:^|\/)\.git\//,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)\.DS_Store$/,
  /(?:^|\/)(?:\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.gradle|Pods|DerivedData)\//,
  /~$|\.(?:swp|swo|tmp|log|pid|lock\.tmp)$/i,
];

const generatedPaths = [
  /(?:^|\/)(?:dist|build|out|coverage|target|\.next|\.nuxt|\.output|\.turbo|\.cache|\.build|vendor|generated|__generated__|__snapshots__)\//,
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|Podfile\.lock|Package\.resolved|flake\.lock)$/,
  /\.(?:min\.(?:js|css)|map|snap|pb\.go|g\.dart|designer\.cs)$|\.generated\.[^/]+$|(?:^|\/)[^/]*\.gen\.[^/]+$/i,
];

const binaryPaths =
  /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|ai|sketch|fig|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|exe|dll|so|dylib|a|o|class|jar|war|wasm|node|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|avi|mkv|webm|wav|flac|ogg|aiff?|sqlite3?|db|bin|dat|onnx|safetensors|gguf|pt|pkl|parquet|usdz|glb|blend|xcuserstate)$/i;

/** Decide how much of a file may be recorded from its path alone. */
export function classifyPath(path: string, policy: LedgerCapturePolicy = {}): LedgerPathClass {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if ((policy.exclude ?? []).some((pattern) => coveragePatternMatches(normalized, pattern))) return "ignored";
  if (ignoredPaths.some((pattern) => pattern.test(normalized))) return "ignored";
  if (secretPaths.some((pattern) => pattern.test(normalized))) return "secret";
  if (binaryPaths.test(normalized)) return "binary";
  if (generatedPaths.some((pattern) => pattern.test(normalized))) return "generated";
  return "source";
}

/** Drop files that are not recorded, and mark the ones whose content is not. */
export function filterFiles(files: readonly LedgerFileChange[], policy: LedgerCapturePolicy = {}): readonly LedgerFileChange[] {
  return files.flatMap((file): LedgerFileChange[] => {
    const kind = classifyPath(file.path, policy);
    if (kind === "ignored") return [];
    // A rename's diff also shows what the file was before, so its old name decides too.
    const before = file.previousPath === undefined ? "source" : classifyPath(file.previousPath, policy);
    if (kind === "source" && before !== "ignored" && before !== "secret") return [file];
    const { patch: _patch, symbols: _symbols, previousPath, ...rest } = file;
    if (before === "ignored") return [{ ...rest, kind: "added", omitted: kind === "source" ? "excluded" : kind }];
    return [{ ...rest, ...(previousPath === undefined ? {} : { previousPath }), omitted: before === "secret" ? "secret" : (kind as "secret" | "generated" | "binary") }];
  });
}

export type LedgerCommandClass = "test" | "build" | "check" | "write" | "read" | "other";

const testCommand =
  /(?:^|[\s/])(?:vitest|jest|mocha|ava|pytest|tox|rspec|phpunit|ctest|playwright|cypress|bats|minitest|xctest|busted)(?:\s|$)|\b(?:npm|pnpm|yarn|bun|vp|deno|cargo|go|swift|dotnet|mix|gradle|gradlew|mvn|make|just|task|rake|flutter|dart|zig|bazel|sbt|lein|node)\b(?:\s+-\S+)*\s+(?:run\s+)?-{0,2}(?:\w+:)*(?:test|tests|e2e|spec|unit|integration)\b|\bxcodebuild\b.*\btest\b|\bpython3?\s+-m\s+(?:unittest|pytest)\b/;
const checkCommand =
  /(?:^|[\s/])(?:tsc|tsgo|eslint|oxlint|biome|prettier|ruff|mypy|pyright|flake8|clippy|golangci-lint|shellcheck|swiftlint|rubocop|stylelint|knip)(?:\s|$)|\b(?:npm|pnpm|yarn|bun|vp|make|just|task|cargo|go)\b\s+(?:run\s+)?(?:\w+:)*(?:lint|typecheck|type-check|check|vet|clippy|fmt|format)\b/;
const buildCommand =
  /\b(?:npm|pnpm|yarn|bun|vp|cargo|go|swift|dotnet|gradle|gradlew|mvn|make|just|task|docker|flutter|zig|bazel)\b\s+(?:run\s+)?(?:\w+:)*(?:build|compile|package|bundle|assemble|install)\b|\bxcodebuild\b|(?:^|[\s/])(?:webpack|rollup|esbuild|cmake|ninja)(?:\s|$)|^make$/;
const readPrograms = new Set([
  "ls", "cat", "head", "tail", "less", "more", "pwd", "echo", "printf", "rg", "grep", "egrep", "fgrep", "ag", "fd", "find", "tree", "wc", "file", "stat", "du",
  "df", "which", "type", "whereis", "env", "printenv", "date", "whoami", "id", "uname", "hostname", "ps", "top", "lsof", "sort", "uniq", "cut", "awk", "sed",
  "jq", "yq", "diff", "cmp", "md5", "shasum", "sha256sum", "xxd", "od", "strings", "nl", "column", "basename", "dirname", "realpath", "readlink", "test",
  "true", "false", "sleep", "cd", "export", "source", "set", "tput", "clear", "history", "man", "open", "pbpaste", "curl", "ping", "dig", "host",
]);
const readGit = /^git\s+(?:-\S+\s+(?:\S+\s+)?)*(?:status|log|show|diff|branch|blame|remote|rev-parse|rev-list|ls-files|ls-tree|ls-remote|cat-file|describe|config|grep|shortlog|reflog|fetch|stash\s+list|worktree\s+list|tag\s+-l)\b/;

/** Sort a shell command by what it was for, from its text. */
export function classifyCommand(text: string): LedgerCommandClass {
  const segments = splitCommand(text);
  const classes = segments.map((segment): LedgerCommandClass => {
    const command = segment.replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "").replace(/^(?:sudo|time|nice|npx|pnpx|bunx|command|exec)\s+(?:-\S+\s+)*/, "");
    if (command === "") return "read";
    const program = (command.split(/\s/)[0] ?? "").split("/").at(-1) ?? "";
    if (readPrograms.has(program)) return /(?:^|\s)-i\b/.test(command) && program === "sed" ? "write" : "read";
    if (readGit.test(command)) return "read";
    if (testCommand.test(command)) return "test";
    if (checkCommand.test(command)) return "check";
    if (buildCommand.test(command)) return "build";
    if (/^(?:git|gh|mv|cp|rm|mkdir|touch|ln|chmod|chown|tee|patch|rsync|scp)\b/.test(command)) return "write";
    return "other";
  });
  for (const kind of ["test", "build", "check", "write", "other"] as const) if (classes.includes(kind)) return kind;
  return "read";
}

/** Split on `&&`, `||`, `;`, `|`, and newlines outside quotes. */
function splitCommand(text: string): readonly string[] {
  const segments: string[] = [];
  let current = "";
  let quote = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] as string;
    if (character === "\\" && quote !== "'") {
      current += character + (text[index + 1] ?? "");
      index += 1;
    } else if (quote) {
      if (character === quote) quote = "";
      current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      current += character;
    } else if (character === ";" || character === "\n" || character === "|" || (character === "&" && text[index + 1] === "&")) {
      if (text[index + 1] === character) index += 1;
      segments.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  segments.push(current.trim());
  return segments.filter(Boolean);
}

export function commandActivityType(kind: LedgerCommandClass): LedgerActivityType {
  return kind === "test" ? "test" : kind === "build" || kind === "check" ? "build" : "command";
}
