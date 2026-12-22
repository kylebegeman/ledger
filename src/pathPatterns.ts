/**
 * Path normalization and Ledger's coverage patterns, shared by Node and the
 * reader runtime (src/reader/runtime.ts), which bundles this module with
 * esbuild. Keep this file free of Node-only dependencies.
 */

export function normalizePath(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizePath(filePath);
  const normalizedPattern = normalizePath(pattern);

  if (normalizedPattern === "**") return true;
  if (normalizedPattern.endsWith("/**") && !normalizedPattern.startsWith("**/")) {
    const prefix = normalizedPattern.slice(0, -3);
    return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`);
  }
  if (normalizedPattern.startsWith("**/") && !normalizedPattern.slice(3).includes("*")) {
    const suffix = normalizedPattern.slice(3);
    return normalizedPath === suffix || normalizedPath.endsWith(`/${suffix}`);
  }
  if (normalizedPattern.includes("*")) return wildcardMatches(normalizedPath, normalizedPattern);
  return normalizedPath === normalizedPattern;
}

export function coveragePatternMatches(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizePath(filePath);
  const normalizedPattern = normalizePath(pattern);
  if (normalizedPattern.startsWith("glob:")) {
    return matchesGlob(normalizedPath, normalizedPattern.slice("glob:".length));
  }
  if (normalizedPattern.startsWith("prefix:")) {
    return matchesPrefix(normalizedPath, normalizedPattern.slice("prefix:".length));
  }
  if (normalizedPattern.endsWith("/")) {
    return matchesPrefix(normalizedPath, normalizedPattern);
  }
  if (normalizedPattern.includes("*")) {
    return matchesGlob(normalizedPath, normalizedPattern);
  }
  return normalizedPath === normalizedPattern;
}

export function isCoveragePattern(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  return (
    normalized.startsWith("glob:") ||
    normalized.startsWith("prefix:") ||
    normalized.includes("*") ||
    normalized.endsWith("/")
  );
}

/**
 * Match `*` within a path segment and `**` across segments. The work grows with
 * the path times the pattern, so a pattern from elsewhere cannot stall it the
 * way a backtracking expression with several `**` would.
 */
function wildcardMatches(text: string, pattern: string): boolean {
  let reachable = new Uint8Array(text.length + 1);
  reachable[0] = 1;
  for (let index = 0; index < pattern.length; index += 1) {
    const next = new Uint8Array(text.length + 1);
    if (pattern[index] === "*") {
      const across = pattern[index + 1] === "*";
      if (across) index += 1;
      let open = false;
      for (let position = 0; position <= text.length; position += 1) {
        if (position > 0 && !across && text[position - 1] === "/") open = false;
        if (reachable[position]) open = true;
        if (open) next[position] = 1;
      }
    } else {
      for (let position = 0; position < text.length; position += 1) {
        if (reachable[position] && text[position] === pattern[index]) next[position + 1] = 1;
      }
    }
    reachable = next;
  }
  return reachable[text.length] === 1;
}

function matchesPrefix(filePath: string, prefix: string): boolean {
  const normalizedPrefix = normalizePath(prefix).replace(/\/$/, "");
  return filePath === normalizedPrefix || filePath.startsWith(`${normalizedPrefix}/`);
}
