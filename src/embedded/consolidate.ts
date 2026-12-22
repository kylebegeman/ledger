import { LedgerError } from "../machine.js";
import { compareText, stableId } from "./identity.js";
import type { Ledger, LedgerActivityRecord } from "./ledger.js";
import type {
  LedgerAlternative,
  LedgerFollowUp,
  LedgerOrigin,
  LedgerReceiptFields,
  LedgerReceiptOutcome,
  LedgerRelation,
  LedgerStatement,
  LedgerVerificationResult,
} from "./model.js";
import type { LedgerReceipt } from "./project.js";
import { areaOf, areasOf } from "./recorder.js";
import { clip } from "./text.js";

export interface ConsolidateOptions {
  /** The conversation whose activity to turn into receipts. */
  readonly session: string;
  /** Branches whose commits count as landed. */
  readonly landedBranches?: readonly string[];
  /** Most receipts to write for work that is not committed yet. */
  readonly maxOpenReceipts?: number;
}

interface WorkUnit {
  readonly key: string;
  readonly commit?: LedgerActivityRecord;
  readonly edits: readonly LedgerActivityRecord[];
  readonly files: readonly string[];
}

const maxActivity = 20_000;

/**
 * Turn a session's activity into receipts, without calling a model. A commit
 * closes a unit of work, and edits that are not committed are grouped by the
 * part of the project they touch. Running it again updates the same receipts,
 * and it only ever replaces what it observed, never what someone wrote.
 */
export async function consolidateSession(ledger: Ledger, options: ConsolidateOptions): Promise<readonly LedgerReceipt[]> {
  const activity = await sessionActivity(ledger, options.session);
  const units = workUnits(activity, options.maxOpenReceipts ?? 6);
  if (units.length === 0) return [];
  const existing = (await ledger.records({ kind: "receipt", session: options.session, limit: 500, order: "oldest" })).items as readonly LedgerReceipt[];
  const assigned = await assignReceipts(ledger, options.session, units, existing);
  const receipts: LedgerReceipt[] = [];
  for (const [index, unit] of units.entries()) {
    const current = assigned[index];
    const observed = await observedFields(ledger, unit, activity, options);
    const oldest = activity[0]?.at ?? "";
    if (!current) {
      const id = stableId("rcp", unit.commit ? ["commit", unit.key] : ["session", options.session, unit.key, unit.edits[0]?.id ?? ""]);
      const known = (await ledger.record(id)) as LedgerReceipt | undefined;
      const { title, ...rest } = observed;
      receipts.push(known ? await refresh(ledger, known, observed, oldest) : await ledger.addReceipt({ ...rest, title, draftTitle: true }, { id, at: observed.completedAt }));
      continue;
    }
    receipts.push(await refresh(ledger, current, observed, oldest));
  }
  return receipts;
}

async function refresh(ledger: Ledger, receipt: LedgerReceipt, observed: LedgerReceiptFields, oldest: string): Promise<LedgerReceipt> {
  // Someone has to settle concurrent edits first; the next run picks the changes up.
  if (receipt.conflicts.length > 0) return receipt;
  const { fields } = receipt;
  // Some of the activity behind this receipt has expired, so what is left tells less than the receipt does.
  const partial = fields.startedAt !== undefined && fields.startedAt < oldest;
  if (partial && (observed.completedAt ?? "") <= (fields.completedAt ?? "")) return receipt;
  const authored = (items: readonly LedgerStatement[] | undefined): readonly LedgerStatement[] => (items ?? []).filter((item) => item.basis !== "observed");
  const relations = new Map([...(fields.relations ?? []), ...(observed.relations ?? [])].map((relation) => [`${relation.type}:${relation.target}`, relation]));
  const order: readonly LedgerReceiptOutcome[] = ["attempted", "completed", "landed"];
  const advanced = order.indexOf(observed.outcome) > order.indexOf(fields.outcome);
  const patch: Partial<LedgerReceiptFields> = {
    files: partial ? union(fields.files, observed.files) : observed.files,
    symbols: union(fields.symbols, observed.symbols),
    areas: union(fields.areas, observed.areas),
    summary: [...(partial ? (fields.summary ?? []) : authored(fields.summary)), ...(observed.summary ?? [])],
    verification:
      partial && !observed.verification
        ? fields.verification
        : [...(fields.verification ?? []).filter((item) => !item.activity), ...(observed.verification ?? [])],
    commits: union(fields.commits, observed.commits),
    pullRequests: union(fields.pullRequests, observed.pullRequests),
    relations: [...relations.values()],
    activity: observed.activity,
    startedAt: partial ? fields.startedAt : observed.startedAt,
    completedAt: observed.completedAt,
    ...(fields.request ? {} : { request: observed.request }),
    // Work can move forward here. Only a person or agent can say it was abandoned.
    ...(advanced && fields.outcome !== "abandoned" ? { outcome: observed.outcome } : {}),
    ...(fields.draftTitle ? { title: observed.title, draftTitle: true } : {}),
  };
  const present = Object.fromEntries(
    Object.entries(patch).filter(([name, value]) => name in fields || (value !== undefined && !(Array.isArray(value) && value.length === 0))),
  );
  const { thread, session, run } = observed.origin;
  const origin = { actor: { kind: "tool" as const, name: "ledger" }, thread, session, run };
  return (await ledger.revise(receipt.id, present, { origin, at: observed.completedAt })) as LedgerReceipt;
}

function union(left: readonly string[] | undefined, right: readonly string[] | undefined): readonly string[] {
  return [...new Set([...(left ?? []), ...(right ?? [])])];
}

async function sessionActivity(ledger: Ledger, session: string): Promise<readonly LedgerActivityRecord[]> {
  const items: LedgerActivityRecord[] = [];
  for (let cursor: string | undefined; items.length < maxActivity; ) {
    const page = await ledger.activity({ session, order: "oldest", limit: 500, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
  }
  // A host can report a turn's edits and commands after the fact, so go by when they happened.
  return items.sort((left, right) => compareText(happened(left), happened(right)) || compareText(left.clock, right.clock));
}

/** Git dates commits in whole seconds, so one comes after whatever else happened in its second. */
function happened({ at, activity }: LedgerActivityRecord): string {
  return activity.commit ? at.replace(/\.000Z$/, ".999Z") : at;
}

function workUnits(activity: readonly LedgerActivityRecord[], maxOpen: number): readonly WorkUnit[] {
  const units: WorkUnit[] = [];
  let open = new Map<string, LedgerActivityRecord[]>();
  for (const item of activity) {
    const { type, commit, files = [] } = item.activity;
    if (type === "edit") {
      for (const file of files) {
        const edits = open.get(file.path);
        if (edits) edits.push(item);
        else open.set(file.path, [item]);
      }
    } else if (type === "commit" && commit) {
      const named = files.map((file) => file.path);
      const claimed = named.length > 0 ? named : [...open.keys()];
      const edits = claimed.flatMap((file) => open.get(file) ?? []);
      units.push({ key: commit.sha, commit: item, edits: distinct(edits), files: claimed });
      open = new Map([...open].filter(([file]) => !claimed.includes(file)));
    }
  }
  // A lockfile or a credentials file on its own says nothing worth a receipt.
  const described = [...open].some(([path, edits]) => !isOmitted(path, edits));
  return described ? [...units, ...openUnits(open, maxOpen)] : units;
}

/** Whether only the name of this file was recorded, because of what it holds. */
function isOmitted(path: string, edits: readonly LedgerActivityRecord[]): boolean {
  const file = edits.at(-1)?.activity.files?.find((item) => item.path === path);
  return file?.omitted === "secret" || file?.omitted === "generated" || file?.omitted === "binary";
}

function openUnits(open: ReadonlyMap<string, readonly LedgerActivityRecord[]>, maxOpen: number): readonly WorkUnit[] {
  const groups = new Map<string, string[]>();
  for (const file of [...open.keys()].sort()) {
    const area = areaOf(file);
    const files = groups.get(area);
    if (files) files.push(file);
    else groups.set(area, [file]);
  }
  // Tests, docs, and stray files belong with the work they accompany.
  const merge = (from: string, into: string): void => {
    groups.set(into, [...(groups.get(into) ?? []), ...(groups.get(from) ?? [])]);
    groups.delete(from);
  };
  const bySize = (): readonly string[] =>
    [...groups].sort(([leftArea, left], [rightArea, right]) => right.length - left.length || compareText(leftArea, rightArea)).map(([area]) => area);
  for (const area of ["tests", "docs", "root"]) {
    const main = bySize().find((candidate) => !["tests", "docs", "root"].includes(candidate));
    if (main && groups.has(area)) merge(area, main);
  }
  for (const area of [...bySize()].reverse()) {
    if (groups.size === 1) break;
    if ((groups.get(area)?.length ?? 0) > 1 && groups.size <= maxOpen) continue;
    const target = bySize().find((candidate) => candidate !== area) as string;
    if (sharesRun(groups.get(area) ?? [], groups.get(target) ?? [], open) || groups.size > maxOpen) merge(area, target);
  }
  return [...groups].map(([area, files]) => ({
    key: `open:${area}`,
    edits: distinct(files.flatMap((file) => open.get(file) ?? [])),
    files: [...files].sort(),
  }));
}

function sharesRun(left: readonly string[], right: readonly string[], open: ReadonlyMap<string, readonly LedgerActivityRecord[]>): boolean {
  const runs = (files: readonly string[]): ReadonlySet<string> =>
    new Set(files.flatMap((file) => (open.get(file) ?? []).map((edit) => edit.activity.origin.run ?? edit.id)));
  const others = runs(right);
  return [...runs(left)].some((run) => others.has(run));
}

function distinct(items: readonly LedgerActivityRecord[]): readonly LedgerActivityRecord[] {
  return [...new Map(items.map((item) => [item.id, item])).values()].sort((left, right) => compareText(left.at, right.at) || compareText(left.clock, right.clock));
}

/**
 * Match units to receipts this session already has: first by commit, then by
 * the files they share, then a receipt someone annotated before its first edit
 * was recorded.
 */
async function assignReceipts(
  ledger: Ledger,
  session: string,
  units: readonly WorkUnit[],
  existing: readonly LedgerReceipt[],
): Promise<readonly (LedgerReceipt | undefined)[]> {
  const assigned: (LedgerReceipt | undefined)[] = units.map(() => undefined);
  const used = new Set<string>();
  const take = (index: number, receipt: LedgerReceipt | undefined): void => {
    if (!receipt || used.has(receipt.id)) return;
    assigned[index] = receipt;
    used.add(receipt.id);
  };
  for (const [index, unit] of units.entries()) {
    const sha = unit.commit?.activity.commit?.sha;
    if (!sha) continue;
    take(index, existing.find((receipt) => receipt.fields.commits?.includes(sha)));
    // Another session or computer may have written this commit's receipt.
    if (!assigned[index]) {
      const [other] = await ledger.recordsForCommit(sha);
      if (other && other.fields.origin.session !== session) take(index, other);
    }
  }
  const open = existing.filter((receipt) => (receipt.fields.commits ?? []).length === 0);
  const pairs = units.flatMap((unit, index) =>
    open.flatMap((receipt) => {
      const files = receipt.fields.files ?? [];
      const shared = files.filter((file) => unit.files.includes(file)).length;
      const run = receipt.fields.origin.run;
      const annotated = files.length === 0 && run !== undefined && unit.edits.some((edit) => edit.activity.origin.run === run);
      const score = shared > 0 ? 1 + shared : annotated ? unit.files.length / 10_000 : 0;
      return score > 0 ? [{ index, receipt, score }] : [];
    }),
  );
  for (const { index, receipt } of pairs.sort((left, right) => right.score - left.score || left.index - right.index)) {
    if (!assigned[index]) take(index, receipt);
  }
  return assigned;
}

async function observedFields(
  ledger: Ledger,
  unit: WorkUnit,
  activity: readonly LedgerActivityRecord[],
  options: ConsolidateOptions,
): Promise<LedgerReceiptFields> {
  const last = unit.edits.at(-1) ?? unit.commit;
  const first = unit.edits[0] ?? unit.commit;
  if (!last || !first) throw new LedgerError("operational-error", "A unit of work has no activity");
  const files = new Set(unit.files);
  const position = new Map(activity.map((item, index) => [item.id, index]));
  const at = (item: LedgerActivityRecord): number => position.get(item.id) ?? 0;

  // A check counts for this work when it ran after the last edit to it and before the next one.
  const nextEdit = activity.find(
    (item) => at(item) > at(last) && item.activity.type === "edit" && !unit.edits.includes(item) && item.activity.files?.some((file) => files.has(file.path)),
  );
  const checks = activity.filter((item) => (item.activity.type === "test" || item.activity.type === "build") && item.activity.command);
  const relevant = checks.filter((item) => at(item) > at(last) && (!nextEdit || at(item) < at(nextEdit)));
  const latest = new Map(relevant.map((item) => [item.activity.command?.text ?? "", item]));
  const verification = [...latest.values()].map(
    (item): LedgerVerificationResult => ({
      command: item.activity.command?.text ?? "",
      outcome: item.activity.command?.outcome ?? "unknown",
      at: item.at,
      activity: item.id,
      ...(unit.commit?.activity.commit ? { commit: unit.commit.activity.commit.sha } : {}),
    }),
  );

  const evidence = [...unit.edits.slice(-20), ...(unit.commit ? [unit.commit] : [])].map((item) => item.id);
  const summary: LedgerStatement[] = [{ text: describeChange(unit), basis: "observed", evidence }];
  for (const passed of latest.values()) {
    if (passed.activity.command?.outcome !== "passed") continue;
    const failed = checks.filter(
      (item) => item.activity.command?.text === passed.activity.command?.text && item.activity.command?.outcome === "failed" && at(item) >= at(first) && at(item) < at(passed),
    );
    const edited = failed[0] && unit.edits.some((edit) => at(edit) > at(failed[0] as LedgerActivityRecord));
    if (failed.length === 0 || !edited) continue;
    summary.push({
      text: `\`${clip(passed.activity.command.text, 200)}\` failed ${failed.length === 1 ? "once" : `${failed.length} times`} during this work, then passed.`,
      basis: "observed",
      evidence: [...failed.slice(-5).map((item) => item.id), passed.id],
    });
  }

  const requests = activity.filter((item) => item.activity.type === "request" && at(item) < at(first));
  const request = requests.at(-1)?.activity.summary ?? activity.find((item) => item.activity.type === "request" && at(item) < at(last))?.activity.summary;
  const commit = unit.commit?.activity.commit;
  const pullRequests = activity.flatMap((item) => (item.activity.pullRequest && at(item) > at(first) ? [item.activity.pullRequest] : []));
  const branch = unit.commit?.activity.origin.branch;
  const landed =
    commit !== undefined &&
    ((branch !== undefined && (options.landedBranches ?? ["main", "master"]).includes(branch)) || pullRequests.some((item) => item.state === "merged"));
  const verified = verification.some((item) => item.outcome === "passed") && !verification.some((item) => item.outcome === "failed");
  const outcome: LedgerReceiptOutcome = landed ? "landed" : commit || verified ? "completed" : "attempted";
  const areas = areasOf(unit.files);
  const relations: LedgerRelation[] = [];
  for (const sha of commit?.reverts ?? []) {
    for (const reverted of await ledger.recordsForCommit(sha)) relations.push({ type: "reverts", target: reverted.id, note: clip(commit?.subject ?? "", 500) });
  }
  const symbols = [...new Set(unit.edits.flatMap((edit) => (edit.activity.files ?? []).filter((file) => files.has(file.path)).flatMap((file) => file.symbols ?? [])))].slice(0, 200);
  const runs = new Set(unit.edits.map((edit) => edit.activity.origin.run));
  const commands = activity.filter((item) => item.activity.command && (runs.has(item.activity.origin.run) || relevant.includes(item))).length;
  return {
    title: commit ? clip(commit.subject, 200) : request ? clip(request, 100) : `Changes to ${areas.slice(0, 3).join(", ") || "the project"}`,
    outcome,
    origin: last.activity.origin,
    ...(request ? { request } : {}),
    summary,
    areas,
    files: unit.files.slice(0, 1_000),
    ...(symbols.length > 0 ? { symbols } : {}),
    ...(verification.length > 0 ? { verification } : {}),
    ...(commit ? { commits: [commit.sha] } : {}),
    ...(pullRequests.length > 0 ? { pullRequests: [...new Set(pullRequests.map((item) => item.url))] } : {}),
    ...(relations.length > 0 ? { relations } : {}),
    startedAt: first.at,
    completedAt: [unit.commit?.at, last.at, ...verification.map((item) => item.at)].filter((value): value is string => value !== undefined).sort().at(-1),
    activity: { edits: unit.edits.length, commands, files: unit.files.length },
  };
}

function describeChange(unit: WorkUnit): string {
  const files = new Set(unit.files);
  let additions = 0;
  let deletions = 0;
  for (const item of unit.commit?.activity.files ? [unit.commit] : unit.edits) {
    for (const file of item.activity.files ?? []) {
      if (!files.has(file.path)) continue;
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
  }
  const lines = additions + deletions > 0 ? ` (+${additions} -${deletions})` : "";
  const edits = unit.edits.length > 1 ? ` in ${unit.edits.length} edits` : "";
  return `Changed ${unit.files.length} ${unit.files.length === 1 ? "file" : "files"}${lines}${edits}.`;
}

export interface AnnotateInput {
  readonly origin: LedgerOrigin;
  readonly title?: string;
  readonly outcome?: LedgerReceiptOutcome;
  readonly summary?: readonly string[];
  readonly why?: readonly string[];
  readonly decisions?: readonly string[];
  readonly alternatives?: readonly LedgerAlternative[];
  readonly invariants?: readonly string[];
  readonly failedApproaches?: readonly string[];
  readonly followUps?: readonly LedgerFollowUp[];
  readonly relations?: readonly LedgerRelation[];
  /** Statements are the writer's own account by default. */
  readonly basis?: "authored" | "inferred";
}

/**
 * Add an explanation to the receipt of the work in progress. Without a
 * reference it goes to the current run's receipt, creating one that
 * consolidation later fills with what was observed.
 */
export async function annotateReceipt(ledger: Ledger, input: AnnotateInput, ref?: string): Promise<LedgerReceipt> {
  const { origin } = input;
  const scope = origin.run ?? origin.session ?? origin.thread;
  if (!ref && !scope) throw new LedgerError("invalid-argument", "Name a receipt, or a run or session to annotate");
  const id = ref ? undefined : stableId("rcp", ["annotated", origin.session ?? "", scope as string]);
  let receipt = ref
    ? await ledger.record(ref)
    : ((await ledger.record(id as string)) ?? (await latestInRun(ledger, origin)));
  if (ref && receipt?.kind !== "receipt") throw new LedgerError("record-not-found", `No receipt ${ref}`, { record: ref });
  receipt ??= await ledger.addReceipt(
    { title: input.title ?? "Work in progress", outcome: input.outcome ?? "attempted", origin, ...(input.title ? {} : { draftTitle: true }) },
    { id },
  );
  const fields = (receipt as LedgerReceipt).fields;
  const basis = input.basis ?? "authored";
  const add = (current: readonly LedgerStatement[] | undefined, texts: readonly string[] | undefined): readonly LedgerStatement[] | undefined => {
    const fresh = (texts ?? []).map((text) => text.trim()).filter((text) => text && !current?.some((item) => item.text === text));
    return fresh.length > 0 ? [...(current ?? []), ...fresh.map((text) => ({ text, basis }))] : current;
  };
  const followUps = new Map([...(fields.followUps ?? []), ...(input.followUps ?? [])].map((item) => [item.text, item]));
  const relations = new Map([...(fields.relations ?? []), ...(input.relations ?? [])].map((item) => [`${item.type}:${item.target}`, item]));
  const alternatives = new Map([...(fields.alternatives ?? []), ...(input.alternatives ?? [])].map((item) => [item.option, item]));
  const patch = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    summary: add(fields.summary, input.summary),
    why: add(fields.why, input.why),
    decisions: add(fields.decisions, input.decisions),
    invariants: add(fields.invariants, input.invariants),
    failedApproaches: add(fields.failedApproaches, input.failedApproaches),
    ...(followUps.size > 0 ? { followUps: [...followUps.values()] } : {}),
    ...(relations.size > 0 ? { relations: [...relations.values()] } : {}),
    ...(alternatives.size > 0 ? { alternatives: [...alternatives.values()] } : {}),
  };
  const present = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  return (await ledger.revise(receipt.id, present, { origin })) as LedgerReceipt;
}

async function latestInRun(ledger: Ledger, origin: LedgerOrigin): Promise<LedgerReceipt | undefined> {
  if (!origin.run || !origin.session) return undefined;
  const { items } = await ledger.records({ kind: "receipt", session: origin.session, limit: 20 });
  return items.find((item): item is LedgerReceipt => item.kind === "receipt" && item.fields.origin.run === origin.run);
}
