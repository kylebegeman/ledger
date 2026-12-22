/**
 * Search text for the embedded Ledger. Every store indexes and queries the same
 * tokens, so results do not depend on the storage backend.
 */

const maxTokens = 4_000;

/** Lowercase words, with camelCase and snake_case names also split into their parts. */
export function tokenize(text: string): readonly string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    add(tokens, word.toLowerCase());
    if (/[a-z][A-Z]|[A-Z]{2}[a-z]/.test(word)) {
      const parts = word.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" ");
      for (const part of parts) add(tokens, part.toLowerCase());
    }
    if (tokens.size >= maxTokens) break;
  }
  return [...tokens];
}

function add(tokens: Set<string>, token: string): void {
  if (token.length > 0 && token.length <= 64) tokens.add(token);
}

const stopWords = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "change", "changes", "did", "do", "does", "for", "from",
  "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "just", "let", "make", "me", "my", "need", "not", "now",
  "of", "on", "or", "our", "please", "should", "so", "that", "the", "their", "them", "then", "there", "these", "this", "to",
  "up", "us", "want", "was", "we", "were", "what", "when", "where", "which", "why", "will", "with", "would", "you", "your",
]);

/** The words of a question or task worth searching for, in order, without filler. */
export function queryTokens(text: string, limit = 24): readonly string[] {
  return tokenize(text)
    .filter((token) => token.length > 1 && !stopWords.has(token))
    .slice(0, limit);
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Replace halves of characters, which no file or database can hold. */
export function wellFormed(text: string): string {
  return text.replace(/\p{Surrogate}/gu, "\ufffd");
}

/** Cut text to a length on a word boundary, with an ellipsis. */
export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
