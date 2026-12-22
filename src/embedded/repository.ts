import { normalizeDocument, readLedgerDocuments } from "../documents.js";
import { extractBullets, getSectionBody } from "../query.js";
import { escapeYamlString, yamlStringArray } from "../template.js";
import type { NormalizedLedgerDocument, ParsedLedgerDocument } from "../types.js";
import { findWorkspace } from "../workspace.js";
import { canonicalJson, stableId } from "./identity.js";
import type { Ledger } from "./ledger.js";
import {
  isRecordId,
  type LedgerKnowledgeFields,
  type LedgerKnowledgeType,
  type LedgerOrigin,
  type LedgerReceiptFields,
  type LedgerReceiptOutcome,
  type LedgerRelation,
  type LedgerStatement,
} from "./model.js";
import type { LedgerKnowledge, LedgerReceipt, LedgerRecord } from "./project.js";
import { observedStatements } from "./receipt.js";
import { clip } from "./text.js";

export interface ImportRepositoryOptions {
  /** Project directory holding `.ledger/`. It is only read. */
  readonly root: string;
  /** Repository identity shared by every checkout, so two computers import one set of records. */
  readonly repository: string;
  readonly computer?: string;
}

export interface ImportRepositoryResult {
  readonly added: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly releases: number;
}

const idTag = "embedded:";

/**
 * Bring a repository's Markdown records into an embedded Ledger. The files stay
 * the source for what they say: importing again updates the records they
 * describe and leaves everything else alone.
 */
export async function importRepository(ledger: Ledger, options: ImportRepositoryOptions): Promise<ImportRepositoryResult> {
  const workspace = await findWorkspace(options.root);
  const documents = [...(await readLedgerDocuments(workspace, { cache: false }))];
  const origin: LedgerOrigin = {
    actor: { kind: "tool", name: "ledger import" },
    repository: options.repository,
    ...(options.computer ? { computer: options.computer } : {}),
  };
  const normalized = documents.map((document) => ({ document, record: normalizeDocument(document) }));
  const ids = new Map(normalized.flatMap(({ record }) => (record.id && record.kind !== "release" && record.kind !== "session" ? [[record.id, importedId(record, options.repository)] as const] : [])));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  let releases = 0;
  for (const { document, record } of normalized.sort((left, right) => (left.record.date < right.record.date ? -1 : left.record.date > right.record.date ? 1 : left.record.path < right.record.path ? -1 : 1))) {
    const at = isoDate(record.date);
    if (record.kind === "release") {
      if (record.status !== "released") continue;
      const version = record.release ?? record.id;
      await ledger.append([
        { at, activity: { type: "release", summary: `Released ${version}`, origin, basis: "observed", key: `release:${version}`, release: { version } } },
      ]);
      releases += 1;
      continue;
    }
    const id = ids.get(record.id);
    if (!id) continue;
    const receipt = id.startsWith("rcp_");
    const fields = ledger.sanitize(receipt ? receiptFrom(document, record, ids, origin) : knowledgeFrom(document, record, ids, origin));
    const existing = await ledger.record(id);
    if (!existing) {
      if (ledger.erasures.records.has(id)) continue;
      if (receipt) await ledger.addReceipt(fields as LedgerReceiptFields, { id, at });
      else await ledger.addKnowledge(fields as LedgerKnowledgeFields, { id, at });
      added += 1;
      continue;
    }
    const current = existing.fields as unknown as Record<string, unknown>;
    const patch = Object.fromEntries(
      Object.entries(fields).filter(([name, value]) => name !== "origin" && value !== undefined && canonicalJson(value) !== canonicalJson(current[name] ?? null)),
    );
    if (Object.keys(patch).length === 0) {
      unchanged += 1;
      continue;
    }
    const settled = Object.fromEntries(existing.conflicts.map((conflict) => [conflict.field, (fields as unknown as Record<string, unknown>)[conflict.field]]));
    await ledger.revise(id, { ...settled, ...patch }, { origin, at: isoDate(record.updated ?? record.date) });
    updated += 1;
  }
  return { added, updated, unchanged, releases };
}

function importedId(record: NormalizedLedgerDocument, repository: string): string {
  const exported = record.tags.find((tag) => tag.startsWith(idTag))?.slice(idTag.length);
  if (exported && isRecordId(exported)) return exported;
  return stableId(record.kind === "change" || record.kind === "backlog" ? "rcp" : "knw", ["repository", repository, record.id]);
}

const outcomes: Readonly<Record<string, LedgerReceiptOutcome>> = {
  landed: "landed", shipped: "landed", released: "landed", historical: "landed", superseded: "landed", done: "landed", complete: "completed",
  completed: "completed", ready: "completed", rejected: "abandoned", abandoned: "abandoned", dropped: "abandoned", cancelled: "abandoned",
};

function receiptFrom(document: ParsedLedgerDocument, record: NormalizedLedgerDocument, ids: ReadonlyMap<string, string>, origin: LedgerOrigin): LedgerReceiptFields {
  const verification = extractBullets(getSectionBody(document, "Verification")).flatMap((bullet) => {
    const command = /`([^`]+)`/.exec(bullet)?.[1]?.trim();
    // A Markdown record says how to check the work, not whether anyone saw it pass.
    return command ? [{ command, outcome: "unknown" as const }] : [];
  });
  const outcome = outcomes[record.status.toLowerCase()] ?? "attempted";
  const backlog = record.kind === "backlog";
  return clean({
    ...sharedFields(record, ids, origin),
    outcome,
    summary: statements(getSectionBody(document, backlog ? "Problem" : "Summary")),
    why: statements(getSectionBody(document, backlog ? "Desired Outcome" : "Why")),
    invariants: extractBullets(getSectionBody(document, "Invariants")).map(authored),
    followUps: backlog && outcome === "attempted" ? [{ text: clip(record.title, 500) }] : extractBullets(getSectionBody(document, "Follow-ups")).map((text) => ({ text })),
    verification,
    commits: record.commits,
    pullRequests: record.prs,
    release: record.release,
    completedAt: isoDate(record.updated ?? record.date),
  }) as unknown as LedgerReceiptFields;
}

function knowledgeFrom(document: ParsedLedgerDocument, record: NormalizedLedgerDocument, ids: ReadonlyMap<string, string>, origin: LedgerOrigin): LedgerKnowledgeFields {
  const decision = record.kind === "decision";
  const type: LedgerKnowledgeType = decision ? "decision" : "lesson";
  const body = decision ? ["Decision", "Context", "Consequences"] : ["Finding", "Impact", "Recommendation"];
  const found = body.flatMap((section) => statements(getSectionBody(document, section)));
  return clean({
    ...sharedFields(record, ids, origin),
    type,
    body: found.length > 0 ? found : [authored(record.title)],
  }) as unknown as LedgerKnowledgeFields;
}

function sharedFields(record: NormalizedLedgerDocument, ids: ReadonlyMap<string, string>, origin: LedgerOrigin): Record<string, unknown> {
  const own = ids.get(record.id);
  const relations = [
    ...record.supersedes.map((id) => ({ type: "supersedes" as const, id })),
    ...record.decisions.map((id) => ({ type: "implements" as const, id })),
    ...record.backlog.map((id) => ({ type: "implements" as const, id })),
    ...record.related.map((id) => ({ type: "related" as const, id })),
  ].flatMap(({ type, id }): LedgerRelation[] => {
    const target = ids.get(id);
    return target && target !== own ? [{ type, target }] : [];
  });
  return {
    title: record.title || record.id,
    areas: record.areas,
    files: record.files,
    symbols: record.symbols,
    docs: record.docs,
    tags: [...record.tags.filter((tag) => !tag.startsWith(idTag)), `ledger:${record.id}`],
    relations: [...new Map(relations.map((relation) => [`${relation.type}:${relation.target}`, relation])).values()].slice(0, 200),
    evidence: [{ kind: "git", ref: record.path }],
    origin,
  };
}

function clean(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([name, value]) => value !== undefined && (name === "body" || !Array.isArray(value) || value.length > 0)));
}

function authored(text: string): LedgerStatement {
  return { text: text.slice(0, 20_000), basis: "authored" };
}

function statements(section: string | undefined): readonly LedgerStatement[] {
  return section?.trim() ? [authored(section.trim())] : [];
}

function isoDate(date: string): string {
  const time = Date.parse(date);
  return new Date(Number.isFinite(time) ? time : 0).toISOString();
}

export interface ExportedLedgerFile {
  /** Path relative to a project root, under `.ledger/`. */
  readonly path: string;
  readonly content: string;
}

/**
 * Write the records as an ordinary Markdown Ledger, so the history can be read,
 * reviewed, and kept in Git without the application that recorded it.
 */
export async function exportRepository(ledger: Ledger): Promise<readonly ExportedLedgerFile[]> {
  const records: LedgerRecord[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await ledger.records({ order: "oldest", limit: 500, ...(cursor ? { cursor } : {}) });
    records.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
  }
  records.sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : left.id < right.id ? -1 : 1));
  const ids = new Map<string, string>();
  let entries = 0;
  let decisions = 0;
  for (const record of records) {
    const decision = record.kind === "knowledge" && record.fields.type === "decision";
    ids.set(record.id, decision ? `D${String((decisions += 1)).padStart(3, "0")}` : String((entries += 1)).padStart(4, "0"));
  }
  return records.map((record) => {
    const id = ids.get(record.id) as string;
    const directory = id.startsWith("D") ? "decisions" : "entries";
    const slug = record.fields.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "") || "record";
    return { path: `.ledger/${directory}/${id}-${slug}.md`, content: renderRecordMarkdown(record, id, ids) };
  });
}

/** One record as a Ledger Markdown document. */
export function renderRecordMarkdown(record: LedgerRecord, id: string, ids: ReadonlyMap<string, string> = new Map()): string {
  const { fields } = record;
  const linked = (...types: readonly LedgerRelation["type"][]): readonly string[] => [
    ...new Set((fields.relations ?? []).filter((relation) => types.includes(relation.type)).flatMap((relation) => ids.get(relation.target) ?? [])),
  ];
  const decision = record.kind === "knowledge" && record.fields.type === "decision";
  const kind = record.kind === "receipt" ? "change" : decision ? "decision" : "product-note";
  const decisions = linked("implements").filter((target) => target.startsWith("D"));
  const supersedes = linked("supersedes", "partially-supersedes", "reverts", "invalidates");
  const related = linked("related", "fixes", "caused-by", "depends-on", "disputes", "implements").filter((target) => !decisions.includes(target) && !supersedes.includes(target));
  const list = (name: string, values: readonly string[] | undefined): string => `${name}:${yamlStringArray(values ?? [])}`;
  const frontmatter = [
    `id: "${id}"`,
    `kind: "${kind}"`,
    `title: "${escapeYamlString(fields.title)}"`,
    `date: "${record.createdAt.slice(0, 10)}"`,
    `updated: "${record.updatedAt.slice(0, 10)}"`,
    `status: "${markdownStatus(record)}"`,
    list("areas", fields.areas?.length ? fields.areas : ["general"]),
    list("files", fields.files),
    list("symbols", fields.symbols),
    list("docs", fields.docs),
    list("tags", [...(fields.tags ?? []), `${idTag}${record.id}`]),
    list("decisions", decisions),
    list("supersedes", supersedes),
    list("related", related),
    ...(record.kind === "receipt"
      ? [
          list("commits", record.fields.commits),
          list("prs", record.fields.pullRequests),
          ...(record.fields.release ? [`release: "${escapeYamlString(record.fields.release)}"`] : []),
          "docsImpact:",
          '  status: "none"',
          '  reason: "Exported from an embedded Ledger, which does not record docs impact."',
        ]
      : []),
  ];
  const sections = record.kind === "receipt" ? receiptSections(record) : knowledgeSections(record, decision);
  return `---\n${frontmatter.join("\n")}\n---\n\n# ${id}: ${fields.title.replace(/\s+/g, " ")}\n\n${sections
    .map(([title, body]) => `## ${title}\n\n${demoteHeadings(body.trim() || "Not recorded.")}`)
    .join("\n\n")}\n`;
}

function markdownStatus(record: LedgerRecord): string {
  if (record.truth.status === "superseded" || record.truth.status === "reverted" || record.truth.status === "invalidated") return "superseded";
  if (record.kind === "knowledge") return record.fields.type === "decision" ? (record.truth.status === "confirmed" ? "accepted" : "proposed") : "captured";
  return record.fields.outcome === "landed" ? "landed" : record.fields.outcome === "completed" ? "landed" : "draft";
}

function receiptSections(record: LedgerReceipt): readonly (readonly [string, string])[] {
  const { fields, truth } = record;
  const bullets = (items: readonly string[]): string => items.map((item) => `- ${item.replace(/\s*\n\s*/g, " ")}`).join("\n");
  const texts = (items: readonly LedgerStatement[] | undefined): readonly string[] => (items ?? []).map(sourced);
  return [
    ["Summary", texts([...(fields.summary ?? []), ...observedStatements(fields)]).join("\n\n") || fields.title],
    ["Why", [...texts(fields.why), ...texts(fields.decisions), ...(fields.alternatives ?? []).map((item) => `Rejected ${item.option}: ${item.reason}`)].join("\n\n") || (fields.request ? `Requested: ${fields.request}` : "Not recorded.")],
    ["Changed Files", bullets((fields.files ?? []).slice(0, 200).map((file) => `\`${file}\``)) || "No files recorded."],
    ["Behavior And UX Impact", "Not recorded."],
    ["Invariants", bullets(texts(fields.invariants)) || "- None recorded."],
    ["Verification", bullets((fields.verification ?? []).map((item) => `\`${item.command.replaceAll("`", "'")}\` ${item.outcome}${item.at ? ` on ${item.at.slice(0, 10)}` : ""}${item.activity ? ", observed" : ""}`)) || "- No checks were recorded."],
    ...(fields.failedApproaches?.length ? [["Tried And Rejected", bullets(texts(fields.failedApproaches))] as const] : []),
    ...(fields.followUps?.length ? [["Follow-ups", bullets(fields.followUps.map((item) => `${item.done ? "Done: " : ""}${item.text}`))] as const] : []),
    ["Notes", `Status: ${truth.status}. ${truth.reason}`],
  ];
}

function knowledgeSections(record: LedgerKnowledge, decision: boolean): readonly (readonly [string, string])[] {
  const body = record.fields.body.map(sourced).join("\n\n");
  const status = `Status: ${record.truth.status}. ${record.truth.reason}`;
  return decision
    ? [["Context", "Recorded in an embedded Ledger."], ["Decision", body], ["Consequences", (record.fields.alternatives ?? []).map((item) => `Rejected ${item.option}: ${item.reason}`).join("\n\n")], ["Revisit Criteria", status]]
    : [["Context", `A ${record.fields.type} recorded in an embedded Ledger.`], ["Finding", body], ["Impact", ""], ["Recommendation", ""], ["Follow-ups", status]];
}

function sourced(statement: LedgerStatement): string {
  return statement.basis === "inferred" ? `${statement.text} (inferred, not verified)` : statement.text;
}

/** Section bodies may not open sections of their own. */
function demoteHeadings(body: string): string {
  return body.replace(/^#{1,2}(?=\s)/gm, "###");
}
