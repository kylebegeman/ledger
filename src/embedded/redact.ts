/**
 * Removes credentials from text before it is written. Ledger redacts at the
 * point of capture, because an event cannot be edited after it is hashed and
 * may already have been copied to other computers.
 */

const mask = "[redacted]";

interface SecretPattern {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replace: string | ((match: string, ...groups: string[]) => string);
}

const secretName =
  "(?:[A-Za-z0-9_.-]*(?:secret|password|passwd|passphrase|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|auth[_-]?key|signing[_-]?key)[A-Za-z0-9_.-]*)";

const patterns: readonly SecretPattern[] = [
  {
    name: "private-key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    replace: mask,
  },
  {
    name: "provider-token",
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{16,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|hv[sbr]\.[A-Za-z0-9_-]{20,}|dop_v1_[a-f0-9]{40,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|ops_[A-Za-z0-9_-]{40,}|AGE-SECRET-KEY-1[A-Z0-9]{40,})/g,
    replace: mask,
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
    replace: mask,
  },
  {
    name: "url-credentials",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:'"]*):([^\s/@'"]+)@/gi,
    replace: (match, scheme, user, secret) => (isReference(secret) ? match : `${scheme}${user}:${mask}@`),
  },
  {
    name: "authorization",
    pattern: /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+|bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    replace: (_match, lead) => `${lead}${mask}`,
  },
  {
    name: "secret-flag",
    // Not after a letter, so prose such as "multi-token text" is not a flag.
    pattern: new RegExp(`(?<![\\w-])(?!--?no-)(--?${secretName}(?:=|\\s+))("[^"\\n]*"|'[^'\\n]*'|[^\\s"']+)`, "gi"),
    replace: (match, lead, value) => (isReference(value) || value.startsWith("-") || describesSecret(lead) ? match : `${lead}${mask}`),
  },
  {
    name: "secret-assignment",
    pattern: new RegExp(`(\\b${secretName}["']?\\s*(?::=|=|:)\\s*)("[^"\\n]+"|'[^'\\n]+'|[^\\s"',;)}\\]]+)`, "gi"),
    replace: (match, lead, value) => (looksAssigned(lead, value) ? `${lead}${mask}` : match),
  },
];

/** `$TOKEN`, `${{ secrets.X }}`, `<token>`, `process.env.X`, and similar name a secret without holding it. */
function isReference(value: string): boolean {
  const inner = value.replace(/^["']|["']$/g, "");
  return (
    inner === "" ||
    inner === mask ||
    /^(?:\$|%|<|\{|\*+$|x{3,}$|\.{3})/i.test(inner) ||
    /^(?:process\.env|import\.meta|env|os\.environ|secrets?|vault|op:\/\/)\b/i.test(inner) ||
    /^(?:true|false|null|undefined|none|nil|string|number|boolean|unknown|any|required|optional|redacted|changeme|example|placeholder)$/i.test(inner)
  );
}

/** Names such as `token_type` and `apiKeyName` say something about a secret, not what it is. */
function describesSecret(lead: string): boolean {
  const name = lead.replace(/["'\s:=]+$/, "");
  return /(?:type|name|names|reason|kind|count|counts|limit|url|uri|path|file|status|expiry|expires|expires_?at|store|header|length|scope|scopes|pattern|prefix|policy|delivery|label)$/i.test(name);
}

/**
 * Source code names secrets constantly (`token: string`, `const key = readKey()`).
 * Quoted text and shell or env assignments are values; a bare identifier or
 * expression in code is not.
 */
function looksAssigned(lead: string, value: string): boolean {
  if (isReference(value) || describesSecret(lead)) return false;
  const quoted = /^["']/.test(value);
  const inner = value.replace(/^["']|["']$/g, "");
  if (quoted) return inner.length >= 6 && !/\s/.test(inner);
  if (inner.length < 8) return false;
  if (/[()[\]{}<>]/.test(inner)) return false;
  const envStyle = /^[A-Z][A-Z0-9_]*=$/.test(lead.trim());
  if (envStyle) return true;
  return /\d/.test(inner) && /[A-Za-z]/.test(inner) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(inner);
}

export interface RedactionResult {
  readonly text: string;
  readonly redactions: number;
}

export function redactSecretsDetailed(text: string): RedactionResult {
  let output = text;
  let redactions = 0;
  for (const { pattern, replace } of patterns) {
    output = output.replace(pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.filter((item): item is string => typeof item === "string").slice(0, -1);
      const next = typeof replace === "string" ? replace : replace(match, ...groups);
      if (next !== match) redactions += 1;
      return next;
    });
  }
  return { text: output, redactions };
}

export function redactSecrets(text: string): string {
  return redactSecretsDetailed(text).text;
}

/** Redact every string inside a JSON value. */
export function redactDeep<T>(value: T, redact: (text: string) => string = redactSecrets): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactDeep(item, redact)]),
    ) as T;
  }
  return value;
}
