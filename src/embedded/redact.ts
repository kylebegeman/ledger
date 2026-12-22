/**
 * Removes credentials from text before it is written. Ledger redacts at the
 * point of capture, because an event cannot be edited after it is hashed and
 * may already have been copied to other computers.
 *
 * Every pattern here has to run in time proportional to the text: names are
 * bounded and start at a word boundary, so long input cannot stall capture.
 */

const mask = "[redacted]";

interface SecretPattern {
  readonly pattern: RegExp;
  readonly replace: string | ((match: string, ...groups: string[]) => string);
}

const secretWord = /secret|password|passwd|passphrase|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth[_-]?key|signing[_-]?key/i;
/** Names such as `token_type` and `apiKeyName` say something about a secret, not what it is. */
const describingWord =
  /(?:type|name|names|reason|kind|count|counts|limit|url|uri|path|file|status|expiry|expires|expires_?at|store|header|length|scope|scopes|pattern|prefix|policy|delivery|label)$/i;

const patterns: readonly SecretPattern[] = [
  {
    // Tokens that name their provider.
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{16,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|hv[sbr]\.[A-Za-z0-9_-]{20,}|dop_v1_[a-f0-9]{40,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|ops_[A-Za-z0-9_-]{40,}|AGE-SECRET-KEY-1[A-Z0-9]{40,})/g,
    replace: mask,
  },
  {
    // JSON web tokens.
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
    replace: mask,
  },
  {
    // Passwords in URLs.
    pattern: /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/@:'"]{0,200}):([^\s/@'"]{1,500})@/gi,
    replace: (match, scheme, user, secret) => (isReference(secret) ? match : `${scheme}${user}:${mask}@`),
  },
  {
    pattern: /\b((?:proxy-)?authorization["']?\s{0,4}[:=]\s{0,4}["']?(?:bearer|basic|token)\s{1,4}|bearer\s{1,4})([A-Za-z0-9._~+/=-]{12,})/gi,
    replace: (_match, lead) => `${lead}${mask}`,
  },
  {
    // `--password value` and `--token=value`. Not after a letter, so "multi-token text" is prose.
    pattern: /(?<![\w-])(--?)([A-Za-z0-9][A-Za-z0-9_.-]{0,100})(=|[ \t]{1,8})("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g,
    replace: (match, dashes, name, separator, value) =>
      !namesSecret(name) || name.startsWith("no-") || isReference(value) || value.startsWith("-") ? match : `${dashes}${name}${separator}${mask}`,
  },
  {
    // `NAME=value`, `name: value`, and `"name": "value"`.
    pattern: /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,100})(["']?\s{0,8}(?::=|=|:)\s{0,8})("[^"\n]+"|'[^'\n]+'|[^\s"',;)}\]]+)/g,
    replace: (match, name, separator, value) => (namesSecret(name) && looksAssigned(name, separator, value) ? `${name}${separator}${mask}` : match),
  },
];

function namesSecret(name: string): boolean {
  return secretWord.test(name) && !describingWord.test(name);
}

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

/**
 * Source code names secrets constantly (`token: string`, `const key = readKey()`).
 * Quoted text and shell or env assignments are values; a bare identifier or
 * expression in code is not.
 */
function looksAssigned(name: string, separator: string, value: string): boolean {
  if (isReference(value)) return false;
  const quoted = /^["']/.test(value);
  const inner = value.replace(/^["']|["']$/g, "");
  if (quoted) return inner.length >= 6 && !/\s/.test(inner);
  if (inner.length < 8 || /[()[\]{}<>]/.test(inner)) return false;
  if (separator === "=" && /^[A-Z][A-Z0-9_]*$/.test(name)) return true;
  return /\d/.test(inner) && /[A-Za-z]/.test(inner) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(inner);
}

const keyMarker = /-----(BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const keyLine = /^[\s+>|-]*[A-Za-z0-9+/=]{16,}\s*$/;

/** Private key blocks, including ones whose beginning or end was cut off. */
function redactPrivateKeys(text: string): RedactionResult {
  if (!text.includes("PRIVATE KEY")) return { text, redactions: 0 };
  const markers = [...text.matchAll(keyMarker)].map((match) => ({ opens: match[1] === "BEGIN", start: match.index, end: match.index + match[0].length }));
  let output = "";
  let position = 0;
  let redactions = 0;
  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index] as (typeof markers)[number];
    let from = marker.start;
    let to = marker.end;
    if (marker.opens) {
      const close = markers[index + 1];
      to = close && !close.opens ? close.end : text.length;
      if (close && !close.opens) index += 1;
    } else {
      // Only the end is here, so the lines above it that look like key material go too.
      for (;;) {
        const lineStart = text.lastIndexOf("\n", from - 2) + 1;
        if (from <= position || lineStart < position || !keyLine.test(text.slice(lineStart, from).trimEnd())) break;
        from = lineStart;
      }
    }
    output += text.slice(position, from) + mask;
    position = to;
    redactions += 1;
  }
  return { text: output + text.slice(position), redactions };
}

export interface RedactionResult {
  readonly text: string;
  readonly redactions: number;
}

export function redactSecretsDetailed(text: string): RedactionResult {
  let { text: output, redactions } = redactPrivateKeys(text);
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
