import { LedgerError } from "../machine.js";
import { compareText } from "./identity.js";
import type { Ledger, LedgerActivityRecord } from "./ledger.js";
import type { LedgerReceiptFields, LedgerRelationType, LedgerStatement } from "./model.js";
import {
  foldRecord,
  isInForce,
  resolveTruths,
  type FoldedRecord,
  type LedgerKnowledge,
  type LedgerReceipt,
  type LedgerRecord,
  type LedgerTruth,
  type TruthGraph,
} from "./project.js";
import { eachEvent } from "./indexing.js";
import { isUnderstood } from "./schema.js";
import { clip, estimateTextTokens } from "./text.js";

/** One sourced line of a briefing. */
export interface LedgerContextItem {
  readonly text: string;
  /** Label of the record it comes from, for example `R12`. */
  readonly source: string;
  readonly record: string;
  readonly status: LedgerTruth["status"];
  readonly at: string;
}

export const briefingSections = [
  "constraints",
  "decisions",
  "failedApproaches",
  "regressions",
  "openWork",
  "verification",
  "relatedChanges",
] as const;

export type LedgerBriefingSection = (typeof briefingSections)[number];

export interface LedgerBriefing {
  readonly sections: Readonly<Record<LedgerBriefingSection, readonly LedgerContextItem[]>>;
  /** Periods this history does not cover, newest first. */
  readonly gaps: readonly { readonly summary: string; readonly from?: string; readonly to?: string }[];
  readonly records: number;
  /** Items left out to fit the budget. */
  readonly omitted: number;
  readonly text: string;
  readonly tokens: number;
}

export interface BriefingRequest {
  /** The task, in words. */
  readonly task?: string;
  readonly files?: readonly string[];
  readonly symbols?: readonly string[];
  readonly budgetTokens?: number;
}

const sectionTitles: Readonly<Record<LedgerBriefingSection, string>> = {
  constraints: "Must stay true",
  decisions: "Decisions in force",
  failedApproaches: "Tried before, did not work",
  regressions: "Known regressions",
  openWork: "Unfinished work",
  verification: "How this was checked",
  relatedChanges: "Related changes",
};

/**
 * Collect what a coding agent should know before starting a task. Every line
 * names its source, records that no longer hold are left out, and unverified
 * ones say so. An unrelated task gets an empty briefing rather than filler.
 */
export async function buildBriefing(ledger: Ledger, request: BriefingRequest): Promise<LedgerBriefing> {
  const scores = new Map<string, { record: LedgerRecord; score: number }>();
  const add = (record: LedgerRecord, score: number): void => {
    const known = scores.get(record.id);
    scores.set(record.id, { record, score: Math.max(known?.score ?? 0, score) });
  };
  for (const file of (request.files ?? []).slice(0, 40)) {
    for (const record of (await ledger.records({ path: file, limit: 40 })).items) {
      // A record that names a few files says more about each than one that names hundreds.
      add(record, record.fields.files?.includes(file) ? 60 / Math.sqrt(record.fields.files.length) + 20 : 15);
    }
  }
  for (const symbol of (request.symbols ?? []).slice(0, 40)) {
    for (const record of (await ledger.records({ symbol, limit: 20 })).items) add(record, 50);
  }
  if (request.task) {
    const hits = await ledger.search(request.task, { limit: 30 });
    const best = hits[0]?.score ?? 0;
    for (const { record, score } of hits) if (score >= 4 && score >= best * 0.35) add(record, score * 2);
  }
  // Follow links one step, so a change brings the decision behind it.
  for (const { record, score } of [...scores.values()].sort((left, right) => right.score - left.score).slice(0, 15)) {
    for (const relation of record.fields.relations ?? []) {
      const target = await ledger.record(relation.target);
      if (target) add(target, score * 0.5);
    }
    for (const source of await ledger.linkedFrom(record.id)) add(source, score * 0.5);
  }
  const ranked = [...scores.values()].sort((left, right) => right.score - left.score || compareText(right.record.clock, left.record.clock)).map((item) => item.record);
  const sections = await briefingItems(ledger, ranked);
  const gaps = (await ledger.activity({ types: ["gap"], limit: 3 })).items.map((item) => ({
    summary: item.activity.summary,
    ...(item.activity.gap?.from ? { from: item.activity.gap.from } : {}),
    ...(item.activity.gap?.to ? { to: item.activity.gap.to } : {}),
  }));
  return fitBriefing(sections, gaps, ranked.length, request.budgetTokens ?? 1_200);
}

async function briefingItems(ledger: Ledger, records: readonly LedgerRecord[]): Promise<Record<LedgerBriefingSection, LedgerContextItem[]>> {
  const sections: Record<LedgerBriefingSection, LedgerContextItem[]> = {
    constraints: [], decisions: [], failedApproaches: [], regressions: [], openWork: [], verification: [], relatedChanges: [],
  };
  const commands = new Set<string>();
  for (const record of records) {
    const item = (text: string): LedgerContextItem => ({
      text: clip(text, 400),
      source: record.label,
      record: record.id,
      status: record.truth.status,
      at: record.updatedAt,
    });
    if (record.kind === "knowledge") {
      if (!isInForce(record.truth.status)) continue;
      const { type, title, body } = record.fields;
      const text = `${title}${body[0] ? `: ${body.map((statement) => statement.text).join(" ")}` : ""}`;
      if (type === "constraint") sections.constraints.push(item(text));
      else if (type === "regression") {
        const fixes = (await ledger.linkedFrom(record.id)).filter((other) => isInForce(other.truth.status) && relates(other, "fixes", record.id));
        sections.regressions.push(item(fixes[0] ? `${text} Fixed by ${fixes[0].label}.` : `${text} Not fixed yet.`));
      } else sections.decisions.push(item(text));
      continue;
    }
    const { fields } = record;
    // What failed stays useful even when the receipt itself was reverted.
    for (const statement of fields.failedApproaches ?? []) sections.failedApproaches.push(item(statement.text));
    if (fields.outcome === "abandoned" || record.truth.status === "reverted" || record.truth.status === "invalidated") {
      sections.failedApproaches.push(item(`${fields.title} (${fields.outcome === "abandoned" ? "abandoned" : record.truth.status}: ${record.truth.reason})`));
      continue;
    }
    if (record.truth.status === "superseded") continue;
    for (const statement of fields.invariants ?? []) sections.constraints.push(item(statement.text));
    for (const statement of fields.decisions ?? []) sections.decisions.push(item(statement.text));
    for (const { option, reason } of fields.alternatives ?? []) sections.decisions.push(item(`Rejected ${option}: ${reason}`));
    for (const followUp of fields.followUps ?? []) if (!followUp.done) sections.openWork.push(item(followUp.text));
    if (fields.outcome === "attempted") sections.openWork.push(item(`${fields.title} (not finished)`));
    for (const check of fields.verification ?? []) {
      if (check.outcome === "unknown" || commands.has(check.command)) continue;
      commands.add(check.command);
      sections.verification.push(item(`\`${clip(check.command, 200)}\` ${check.outcome}${check.activity ? "" : " (claimed, not observed)"}`));
    }
    const why = fields.why?.[0]?.text;
    sections.relatedChanges.push(item(why ? `${fields.title}. ${why}` : fields.title));
  }
  return sections;
}

const sectionLimits: Readonly<Record<LedgerBriefingSection, number>> = {
  constraints: 10, decisions: 10, failedApproaches: 8, regressions: 6, openWork: 6, verification: 5, relatedChanges: 8,
};

function fitBriefing(
  sections: Record<LedgerBriefingSection, LedgerContextItem[]>,
  gaps: LedgerBriefing["gaps"],
  records: number,
  budget: number,
): LedgerBriefing {
  const kept = Object.fromEntries(briefingSections.map((name) => [name, [] as LedgerContextItem[]])) as Record<LedgerBriefingSection, LedgerContextItem[]>;
  const total = briefingSections.reduce((sum, name) => sum + sections[name].length, 0);
  // Take one item per section in turn, so a long section cannot crowd out the others.
  let used = 40;
  for (let round = 0; ; round += 1) {
    let added = false;
    for (const name of briefingSections) {
      const item = round < sectionLimits[name] ? sections[name][round] : undefined;
      if (!item) continue;
      const cost = estimateTextTokens(renderItem(item)) + (round === 0 ? 8 : 0);
      if (used + cost > budget) continue;
      used += cost;
      kept[name].push(item);
      added = true;
    }
    if (!added) break;
  }
  const count = briefingSections.reduce((sum, name) => sum + kept[name].length, 0);
  const text = count === 0 ? "" : renderBriefing(kept, gaps);
  return { sections: kept, gaps, records, omitted: total - count, text, tokens: estimateTextTokens(text) };
}

function renderItem(item: LedgerContextItem): string {
  const doubt = item.status === "confirmed" ? "" : `, ${item.status.replace("-", " ")}`;
  return `- ${item.text} [${item.source}${doubt}]`;
}

function renderBriefing(sections: Readonly<Record<LedgerBriefingSection, readonly LedgerContextItem[]>>, gaps: LedgerBriefing["gaps"]): string {
  const lines: string[] = [];
  for (const name of briefingSections) {
    if (sections[name].length === 0) continue;
    lines.push(`${sectionTitles[name]}:`, ...sections[name].map(renderItem), "");
  }
  const [gap] = gaps;
  if (gap) lines.push(`History gap${gap.to ? ` before ${gap.to.slice(0, 10)}` : ""}: ${gap.summary}`);
  return lines.join("\n").trimEnd();
}

function relates(record: LedgerRecord, type: LedgerRelationType, target: string): boolean {
  return (record.fields.relations ?? []).some((relation) => relation.type === type && relation.target === target);
}

export interface LedgerHandoff {
  readonly recent: readonly LedgerReceipt[];
  readonly openWork: readonly LedgerReceipt[];
  readonly knowledge: readonly LedgerKnowledge[];
  /** Regressions nobody has fixed, and records in dispute. */
  readonly problems: readonly LedgerRecord[];
  readonly conflicts: readonly LedgerRecord[];
  readonly gaps: readonly LedgerActivityRecord[];
  readonly lastRelease?: { readonly version: string; readonly at: string };
  readonly text: string;
}

/** The current state of a project, for whoever picks it up next. */
export async function buildHandoff(ledger: Ledger, options: { readonly recent?: number } = {}): Promise<LedgerHandoff> {
  const limit = options.recent ?? 8;
  const [recentPage, openPage, knowledgePage, disputed, conflicted, gaps, releases] = await Promise.all([
    ledger.records({ kind: "receipt", inForce: true, limit: limit * 2 }),
    ledger.records({ kind: "receipt", inForce: true, openWork: true, limit: 20 }),
    ledger.records({ kind: "knowledge", inForce: true, limit: 100 }),
    ledger.records({ status: ["disputed"], limit: 20 }),
    ledger.records({ conflicted: true, limit: 20 }),
    ledger.activity({ types: ["gap"], limit: 5 }),
    ledger.activity({ types: ["release"], limit: 20 }),
  ]);
  const attempted = await ledger.records({ kind: "receipt", inForce: true, outcomes: ["attempted"], limit: 10 });
  const receipts = (records: readonly LedgerRecord[]): readonly LedgerReceipt[] => records.filter((record): record is LedgerReceipt => record.kind === "receipt");
  const recent = receipts(recentPage.items).filter((record) => record.fields.outcome !== "attempted").slice(0, limit);
  const openWork = [...new Map([...receipts(openPage.items), ...receipts(attempted.items)].map((record) => [record.id, record])).values()];
  const all = knowledgePage.items.filter((record): record is LedgerKnowledge => record.kind === "knowledge");
  const regressions: LedgerRecord[] = [];
  for (const record of all.filter((item) => item.fields.type === "regression")) {
    const fixed = (await ledger.linkedFrom(record.id)).some((other) => isInForce(other.truth.status) && relates(other, "fixes", record.id));
    if (!fixed) regressions.push(record);
  }
  const knowledge = all.filter((record) => record.fields.type !== "regression");
  const problems = [...regressions, ...disputed.items.filter((record) => !regressions.some((other) => other.id === record.id))];
  // An older tag can be fetched after a newer one was recorded.
  const [release] = [...releases.items].sort((left, right) => compareText(right.at, left.at));
  const handoff = {
    recent,
    openWork,
    knowledge,
    problems,
    conflicts: conflicted.items,
    gaps: gaps.items,
    ...(release?.activity.release ? { lastRelease: { version: release.activity.release.version, at: release.at } } : {}),
  };
  return { ...handoff, text: renderHandoff(handoff) };
}

function renderHandoff(handoff: Omit<LedgerHandoff, "text">): string {
  const line = (record: LedgerRecord, text = record.fields.title): string =>
    `- ${clip(text, 300)} [${record.label}${record.truth.status === "confirmed" ? "" : `, ${record.truth.status.replace("-", " ")}`}]`;
  const section = (title: string, lines: readonly string[]): readonly string[] => (lines.length > 0 ? [`## ${title}`, "", ...lines, ""] : []);
  return [
    ...(handoff.lastRelease ? [`Last release: ${handoff.lastRelease.version} on ${handoff.lastRelease.at.slice(0, 10)}`, ""] : []),
    ...section("Recent work", handoff.recent.map((record) => line(record))),
    ...section("Unfinished work", handoff.openWork.flatMap((record) => [
      ...(record.fields.outcome === "attempted" ? [line(record, `${record.fields.title} (not finished)`)] : []),
      ...(record.fields.followUps ?? []).filter((item) => !item.done).map((item) => line(record, item.text)),
    ])),
    ...section("Known problems", handoff.problems.map((record) => line(record))),
    ...section("Decisions and constraints", handoff.knowledge.map((record) => line(record))),
    ...section("Needs a choice", handoff.conflicts.map((record) => line(record, `${record.fields.title}: concurrent edits to ${record.conflicts.map((conflict) => conflict.field).join(", ")}`))),
    ...section("Gaps in this history", handoff.gaps.map((item) => `- ${item.at.slice(0, 10)}: ${item.activity.summary}`)),
  ].join("\n").trimEnd();
}

export interface LedgerReview {
  readonly receipts: readonly LedgerReceipt[];
  readonly knowledge: readonly LedgerKnowledge[];
  /** Records whose status changed in the period because of a later judgment. */
  readonly overturned: readonly LedgerRecord[];
  readonly releases: readonly LedgerActivityRecord[];
  readonly gaps: readonly LedgerActivityRecord[];
  readonly activity: Readonly<Record<string, number>>;
  readonly files: number;
}

/** Everything that happened in a period, for example while someone was away. */
export async function reviewPeriod(ledger: Ledger, period: { readonly since: string; readonly until?: string }): Promise<LedgerReview> {
  const range = { since: period.since, ...(period.until ? { until: period.until } : {}) };
  const records = await collectPages((cursor) => ledger.records({ ...range, limit: 500, ...cursor }));
  const activity = await collectPages((cursor) => ledger.activity({ ...range, limit: 500, ...cursor }));
  const counts: Record<string, number> = {};
  const files = new Set<string>();
  for (const { activity: item } of activity) {
    counts[item.type] = (counts[item.type] ?? 0) + 1;
    for (const file of item.files ?? []) files.add(file.path);
  }
  const since = new Date(period.since).toISOString();
  const until = period.until ? new Date(period.until).toISOString() : "9999";
  const judged = (await ledger.records({ status: ["superseded", "partially-superseded", "reverted", "invalidated", "disputed"], limit: 500 })).items;
  return {
    receipts: records.filter((record): record is LedgerReceipt => record.kind === "receipt"),
    knowledge: records.filter((record): record is LedgerKnowledge => record.kind === "knowledge"),
    overturned: judged.filter((record) => record.truth.since >= since && record.truth.since < until),
    releases: activity.filter((item) => item.activity.type === "release"),
    gaps: activity.filter((item) => item.activity.type === "gap"),
    activity: counts,
    files: files.size,
  };
}

async function collectPages<T>(
  read: (cursor: { readonly cursor?: string }) => Promise<{ readonly items: readonly T[]; readonly next?: string }>,
  limit = 5_000,
): Promise<readonly T[]> {
  const items: T[] = [];
  for (let cursor: string | undefined; items.length < limit; ) {
    const page = await read(cursor ? { cursor } : {});
    items.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
  }
  return items;
}

export interface LedgerSnapshot {
  readonly at: string;
  readonly records: readonly { readonly id: string; readonly kind: "receipt" | "knowledge"; readonly title: string; readonly truth: LedgerTruth }[];
  readonly lastRelease?: string;
  readonly lastCommit?: string;
}

/** What the project knew at a moment: the records that existed and whether they held then. */
export async function reconstructAt(ledger: Ledger, at: string): Promise<LedgerSnapshot> {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) throw new LedgerError("invalid-argument", `Not a date: ${at}`);
  const moment = new Date(time).toISOString();
  const subjects = new Set<string>();
  let release: { readonly at: string; readonly value: string } | undefined;
  let commit: { readonly at: string; readonly value: string } | undefined;
  await eachEvent(ledger.store, async (events) => {
    for (const { at: happened, body } of events) {
      if (happened > moment || !isUnderstood(body)) continue;
      if (body.kind === "receipt" || body.kind === "knowledge") subjects.add(body.record);
      if (body.kind !== "activity") continue;
      if (body.activity.release && (!release || release.at <= happened)) release = { at: happened, value: body.activity.release.version };
      if (body.activity.commit && (!commit || commit.at <= happened)) commit = { at: happened, value: body.activity.commit.sha };
    }
  });
  const folded = new Map<string, FoldedRecord>();
  const judges = new Map<string, readonly FoldedRecord[]>();
  for (const id of [...subjects].sort()) {
    const record = foldRecord(id, (await ledger.store.about(id)).filter((event) => event.at <= moment));
    if (!record) continue;
    folded.set(id, record);
    for (const target of new Set(record.relations.map(({ relation }) => relation.target))) judges.set(target, [...(judges.get(target) ?? []), record]);
  }
  const graph: TruthGraph = {
    record: async (id) => folded.get(id),
    sources: async (id) => judges.get(id) ?? [],
  };
  const truths = await resolveTruths(folded.keys(), graph);
  const records = [...folded.values()].map((record) => ({
    id: record.id,
    kind: record.kind,
    title: record.fields.title,
    truth: truths.get(record.id) as LedgerTruth,
  }));
  return {
    at: moment,
    records,
    ...(release ? { lastRelease: release.value } : {}),
    ...(commit ? { lastCommit: commit.value } : {}),
  };
}

export interface LedgerChangelog {
  readonly from?: { readonly version: string; readonly at: string };
  readonly to?: { readonly version: string; readonly at: string };
  readonly entries: readonly {
    readonly record: string;
    readonly label: string;
    readonly title: string;
    readonly areas: readonly string[];
    /** Whether a tool saw the change's checks pass. */
    readonly verified: boolean;
  }[];
}

/** Finished work between two releases. Without `to`, everything since `from`, or since the last release. */
export async function buildChangelog(ledger: Ledger, range: { readonly from?: string; readonly to?: string } = {}): Promise<LedgerChangelog> {
  const releases = [...(await collectPages((cursor) => ledger.activity({ types: ["release"], order: "oldest", limit: 500, ...cursor })))].sort((left, right) => compareText(left.at, right.at));
  const find = (version: string): number => {
    const index = releases.findIndex((item) => item.activity.release?.version === version);
    if (index < 0) throw new LedgerError("record-not-found", `No recorded release ${version}`, { version });
    return index;
  };
  const end = range.to ? find(range.to) : undefined;
  const start = range.from ? find(range.from) : end !== undefined ? end - 1 : releases.length - 1;
  const from = releases[start];
  const to = end === undefined ? undefined : releases[end];
  const receipts = await collectPages((cursor) => ledger.records({ kind: "receipt", inForce: true, outcomes: ["landed", "completed"], limit: 500, ...cursor }));
  const entries = receipts
    .filter((record): record is LedgerReceipt => record.kind === "receipt")
    .filter(({ fields, updatedAt }) => {
      if (fields.release) return to !== undefined && fields.release === to.activity.release?.version;
      if (fields.outcome !== "landed") return false;
      const finished = fields.completedAt ?? updatedAt;
      return (!from || finished > from.at) && (!to || finished <= to.at);
    })
    .sort((left, right) => compareText(left.fields.completedAt ?? left.updatedAt, right.fields.completedAt ?? right.updatedAt) || compareText(left.clock, right.clock))
    .map((record) => ({
      record: record.id,
      label: record.label,
      title: record.fields.title,
      areas: record.fields.areas ?? [],
      verified: observedPass(record.fields),
    }));
  const describe = (item: LedgerActivityRecord | undefined): { readonly version: string; readonly at: string } | undefined =>
    item?.activity.release ? { version: item.activity.release.version, at: item.at } : undefined;
  const fromRelease = describe(from);
  const toRelease = describe(to);
  return { ...(fromRelease ? { from: fromRelease } : {}), ...(toRelease ? { to: toRelease } : {}), entries };
}

function observedPass(fields: LedgerReceiptFields): boolean {
  const observed = (fields.verification ?? []).filter((item) => item.activity !== undefined);
  return observed.some((item) => item.outcome === "passed") && !observed.some((item) => item.outcome === "failed");
}

export interface LedgerInvestigation {
  /** The last time the check passed before it started failing. */
  readonly lastPassed?: LedgerActivityRecord;
  readonly firstFailed?: LedgerActivityRecord;
  /** The last release made while the check still passed. */
  readonly lastGoodRelease?: { readonly version: string; readonly at: string };
  /** Changes made between the two, most relevant first. */
  readonly suspects: readonly { readonly record?: LedgerRecord; readonly activity: LedgerActivityRecord; readonly shared: number }[];
}

/** Trace a failing check back to what changed since it last passed. */
export async function investigateRegression(ledger: Ledger, input: { readonly command: string; readonly paths?: readonly string[] }): Promise<LedgerInvestigation> {
  const runs = [...(await collectPages((cursor) => ledger.activity({ types: ["test", "build", "command"], limit: 500, ...cursor })))]
    .filter((item) => item.activity.command?.text === input.command && item.activity.command.outcome !== "unknown")
    .sort((left, right) => compareText(left.at, right.at) || compareText(left.clock, right.clock));
  const lastIndex = (outcome: "passed" | "failed"): number => runs.map((item) => item.activity.command?.outcome).lastIndexOf(outcome);
  const lastPassIndex = lastIndex("passed");
  // A check that passes again is fixed; look at the failure before that.
  const failIndex = lastPassIndex === runs.length - 1 ? lastIndex("failed") : lastPassIndex + 1;
  const failed = failIndex >= 0 ? runs[failIndex] : undefined;
  if (!failed) return { suspects: [], ...(runs[lastPassIndex] ? { lastPassed: runs[lastPassIndex] } : {}) };
  let first = failIndex;
  while (first > 0 && runs[first - 1]?.activity.command?.outcome === "failed") first -= 1;
  const firstFailed = runs[first] as LedgerActivityRecord;
  const lastPassed = first > 0 ? runs[first - 1] : undefined;
  const changes = (await collectPages((cursor) => ledger.activity({ types: ["edit", "commit", "merge"], limit: 500, ...cursor }))).filter(
    (item) => item.at < firstFailed.at && (!lastPassed || item.at > lastPassed.at),
  );
  const paths = input.paths ?? [];
  const suspects = await Promise.all(
    changes.map(async (activity) => {
      const { commit, files = [], origin } = activity.activity;
      const record = commit
        ? (await ledger.recordsForCommit(commit.sha))[0]
        : origin.session
          ? (await ledger.records({ kind: "receipt", session: origin.session, limit: 100 })).items.find((item) => files.some((file) => item.fields.files?.includes(file.path)))
          : undefined;
      const shared = files.filter((file) => paths.some((path) => file.path === path || file.path.startsWith(`${path}/`))).length;
      return { activity, shared, ...(record ? { record } : {}) };
    }),
  );
  const releases = (await collectPages((cursor) => ledger.activity({ types: ["release"], limit: 500, ...cursor }))).filter((item) => item.at < firstFailed.at);
  const good = lastPassed ? releases.filter((item) => item.at <= lastPassed.at).sort((left, right) => compareText(right.at, left.at))[0] : undefined;
  return {
    ...(lastPassed ? { lastPassed } : {}),
    firstFailed,
    ...(good?.activity.release ? { lastGoodRelease: { version: good.activity.release.version, at: good.at } } : {}),
    suspects: suspects.sort((left, right) => right.shared - left.shared || compareText(right.activity.at, left.activity.at)).slice(0, 50),
  };
}

export interface LedgerHistoryStep {
  readonly at: string;
  readonly record: LedgerRecord;
  /** Statements that explain it, most useful first. */
  readonly why: readonly LedgerStatement[];
}

/** The story of a file, symbol, or phrase, oldest first: why it is there and what changed it since. */
export async function traceSubject(ledger: Ledger, subject: { readonly path?: string; readonly symbol?: string; readonly text?: string }): Promise<readonly LedgerHistoryStep[]> {
  const records =
    subject.path || subject.symbol
      ? await collectPages((cursor) => ledger.records({ order: "oldest", limit: 500, ...(subject.path ? { path: subject.path } : {}), ...(subject.symbol ? { symbol: subject.symbol } : {}), ...cursor }))
      : (await ledger.search(subject.text ?? "", { limit: 50 })).map((hit) => hit.record);
  return [...records]
    .sort((left, right) => compareText(left.createdAt, right.createdAt))
    .map((record) => ({
      at: record.createdAt,
      record,
      why:
        record.kind === "knowledge"
          ? record.fields.body
          : [...(record.fields.why ?? []), ...(record.fields.decisions ?? []), ...(record.fields.summary ?? [])],
    }));
}

/** Records that say they depend on this one, directly or through others. */
export async function dependentsOf(ledger: Ledger, ref: string): Promise<readonly LedgerRecord[]> {
  const start = await ledger.record(ref);
  if (!start) throw new LedgerError("record-not-found", `No Ledger record ${ref}`, { record: ref });
  const found = new Map<string, LedgerRecord>();
  const queue = [start.id];
  for (let id = queue.shift(); id !== undefined && found.size < 500; id = queue.shift()) {
    for (const record of await ledger.linkedFrom(id)) {
      if (record.id === start.id || found.has(record.id)) continue;
      if (!relates(record, "depends-on", id) && !relates(record, "implements", id)) continue;
      found.set(record.id, record);
      queue.push(record.id);
    }
  }
  return [...found.values()];
}
