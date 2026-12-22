import { LedgerError } from "../machine.js";
import { coveragePatternMatches } from "../pathPatterns.js";
import { canonicalJson, clockAt, compareText, createId, createSalt, hashEvent, LedgerClock, linkAfter, parseClock, sha256, stableId } from "./identity.js";
import {
  eachEvent,
  eachEventOf,
  ErasureFilter,
  erasedDescendants,
  projectAll,
  projectBatch,
  projectionVersion,
  storedRecord,
} from "./indexing.js";
import {
  isRecordId,
  ledgerEventVersion,
  shortHash,
  type LedgerActivity,
  type LedgerActivityType,
  type LedgerAssessmentEvidence,
  type LedgerErasure,
  type LedgerEvent,
  type LedgerEventBody,
  type LedgerKnowledgeFields,
  type LedgerKnowledgeType,
  type LedgerOrigin,
  type LedgerReceiptFields,
  type LedgerReceiptOutcome,
  type LedgerRecordFields,
  type LedgerRecordKind,
  type LedgerRelation,
  type LedgerTruthStatus,
  type LedgerVector,
  type LedgerWithheldRange,
} from "./model.js";
import {
  canConfirm,
  currentJudgments,
  foldRecord,
  truthRelations,
  type FoldedRecord,
  type LedgerKnowledge,
  type LedgerReceipt,
  type LedgerRecord,
  type TruthGraph,
} from "./project.js";
import { redactSecrets } from "./redact.js";
import { isUnderstood, maxAnswers, maxBlobBytes, maxEventBlobBytes, maxEventBytes, maxParents, maxRecordNumber, parseEventBody } from "./schema.js";
import {
  clockedBlobs,
  eventSubject,
  mergeRanges,
  rangeHash,
  storeConflict,
  withheldAt,
  withholdEvents,
  type LedgerFindQuery,
  type LedgerStore,
  type LedgerStoreBatch,
  type LedgerStoreStats,
  type LedgerTermCount,
} from "./store.js";
import { queryTokens, tokenize } from "./text.js";

export interface OpenLedgerOptions {
  readonly store: LedgerStore;
  /** Shared identity of this history. Required to match when the store already has one. */
  readonly ledger?: string;
  readonly now?: () => number;
  /** Replaces the built-in secret redaction for text this replica writes. */
  readonly redact?: (text: string) => string;
  /** Whether this replica hands out receipt numbers. A connected client leaves that to its host. */
  readonly numbering?: boolean;
}

export interface LedgerActivityInput {
  readonly activity: LedgerActivity;
  /** When it happened. Defaults to now. */
  readonly at?: string;
  /** Unified diffs by path, stored once per distinct content. */
  readonly patches?: Readonly<Record<string, string>>;
  /** Command output. */
  readonly output?: string;
}

export interface LedgerActivityRecord {
  readonly id: string;
  readonly at: string;
  readonly clock: string;
  readonly activity: LedgerActivity;
}

export interface LedgerPage<T> {
  readonly items: readonly T[];
  /** Pass as `cursor` to continue. Absent on the last page. */
  readonly next?: string;
}

export interface LedgerActivityQuery {
  readonly types?: readonly LedgerActivityType[];
  readonly path?: string;
  readonly thread?: string;
  readonly session?: string;
  readonly run?: string;
  readonly text?: string;
  readonly since?: string;
  readonly until?: string;
  readonly order?: "newest" | "oldest";
  readonly cursor?: string;
  readonly limit?: number;
}

export interface LedgerRecordQuery {
  readonly kind?: LedgerRecordKind;
  readonly types?: readonly LedgerKnowledgeType[];
  readonly outcomes?: readonly LedgerReceiptOutcome[];
  readonly status?: readonly LedgerTruthStatus[];
  /** Only records that can still guide new work. */
  readonly inForce?: boolean;
  readonly openWork?: boolean;
  readonly conflicted?: boolean;
  readonly areas?: readonly string[];
  readonly path?: string;
  readonly symbol?: string;
  readonly thread?: string;
  readonly session?: string;
  readonly release?: string;
  readonly since?: string;
  readonly until?: string;
  readonly order?: "newest" | "oldest";
  readonly cursor?: string;
  readonly limit?: number;
}

export interface LedgerSearchHit {
  readonly record: LedgerRecord;
  readonly score: number;
}

export interface LedgerAssessInput {
  readonly status: LedgerTruthStatus;
  readonly reason: string;
  readonly origin: LedgerOrigin;
  /** Activity ids that support the judgment. */
  readonly evidence?: readonly string[];
  readonly scope?: readonly string[];
  readonly at?: string;
}

export interface LedgerRevision {
  readonly event: string;
  readonly at: string;
  readonly parents: readonly string[];
  readonly by: LedgerOrigin;
  readonly fields: LedgerRecordFields;
}

export interface LedgerStatus {
  readonly ledger: string;
  readonly replica: string;
  readonly numbering: boolean;
  readonly vector: LedgerVector;
  readonly store: string;
  readonly stats: LedgerStoreStats;
  readonly conflicts: number;
  readonly gaps: number;
  /** Events accounted for without content, by reason. */
  readonly withheld: { readonly erased: number; readonly expired: number };
}

export interface LedgerChangeNotice {
  readonly events: number;
  readonly records: readonly string[];
}

interface BranchPlace {
  /** Short hash of the event at this place. */
  readonly hash: string;
  readonly event?: LedgerEvent;
  readonly reason?: LedgerWithheldRange["reason"];
  readonly id?: string;
}

interface BodyInput {
  readonly body: LedgerEventBody;
  readonly at?: string;
}

const defaultLimit = 50;
const maxLimit = 500;
/** Fields that identify things. Redaction would break references without protecting anything. */
const identityKeys = new Set([
  "record", "target", "parents", "answers", "reverts", "patch", "output", "activity", "sha", "commit", "commits", "thread", "session", "run", "kind",
]);
const maxNumberJump = 100_000;
/** Set when removed text may still be in the file. */
const scrubKey = "scrub";

/** Open an embedded Ledger, creating it in an empty store. */
export async function openLedger(options: OpenLedgerOptions): Promise<Ledger> {
  const ledger = new Ledger(options.store, options.now ?? Date.now, options.redact ?? redactSecrets);
  try {
    await ledger.transact(() => ledger.start(options));
  } catch (error) {
    await ledger.close();
    throw error;
  }
  return ledger;
}

/** One replica of a Ledger. Create it with `openLedger`. */
export class Ledger {
  private clock: LedgerClock;
  private replicaId = "";
  private ledgerId = "";
  private numbers = true;
  /** The store generation this process's state matches. */
  private generation = -1;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly listeners = new Set<(notice: LedgerChangeNotice) => void>();
  /** @internal */
  erasures = new ErasureFilter();

  /** @internal */
  constructor(
    /** @internal */
    readonly store: LedgerStore,
    /** @internal */
    readonly now: () => number,
    private readonly redact: (text: string) => string,
  ) {
    this.clock = new LedgerClock(now);
  }

  get id(): string {
    return this.ledgerId;
  }

  get replica(): string {
    return this.replicaId;
  }

  get numbering(): boolean {
    return this.numbers;
  }

  /** @internal Claim an empty store, or check that a used one is the Ledger that was asked for. */
  async start(options: Pick<OpenLedgerOptions, "ledger" | "numbering">): Promise<void> {
    if (!this.ledgerId) {
      await this.commit({
        meta: {
          ledger: options.ledger ?? createId("led", this.now()),
          replica: createId("rep", this.now()),
          numbering: options.numbering === false ? "off" : "on",
          projection: String(projectionVersion),
        },
      });
      await this.load();
    } else if (options.ledger && options.ledger !== this.ledgerId) {
      throw new LedgerError("invalid-argument", `This store holds ${this.ledgerId}, not ${options.ledger}`, { found: this.ledgerId });
    }
    if (options.numbering !== undefined && options.numbering !== this.numbers) {
      await this.commit({ meta: { numbering: options.numbering ? "on" : "off" } });
      this.numbers = options.numbering;
    }
  }

  /**
   * @internal Run a change against the current state, one at a time. When
   * another process commits first, everything is read again and the change is
   * worked out from the start, so it must not keep anything between attempts.
   */
  transact<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new LedgerError("operational-error", "This Ledger is closed"));
    const attempt = async (): Promise<T> => {
      for (let tries = 0; ; tries += 1) {
        try {
          if ((await this.store.generation()) !== this.generation) await this.load();
          return await run();
        } catch (error) {
          if (!(error instanceof LedgerError) || error.code !== "store-conflict" || tries >= 20) throw error;
          this.generation = -1;
        }
      }
    };
    const result = this.tail.then(attempt, attempt);
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** @internal Read several things from one state. Call it inside `transact`, which starts over when another process wrote in between. */
  async consistent<T>(read: () => Promise<T>): Promise<T> {
    const changed = async (): Promise<boolean> => (await this.store.generation()) !== this.generation;
    let result: T;
    try {
      result = await read();
    } catch (error) {
      if (await changed()) throw storeConflict();
      throw error;
    }
    if (await changed()) throw storeConflict();
    return result;
  }

  /** @internal Commit against the generation this process has read. */
  async commit(batch: Omit<LedgerStoreBatch, "generation">): Promise<void> {
    this.generation = await this.store.commit({ ...batch, generation: this.generation });
  }

  /** @internal */
  async compact(options: { readonly scrub?: boolean } = {}): Promise<void> {
    this.generation = await this.store.compact({ ...options, generation: this.generation });
  }

  /** Read everything that decides how this process writes. */
  private async load(): Promise<void> {
    this.generation = await this.store.generation();
    const [ledger, replica, numbering, clock] = await Promise.all(
      ["ledger", "replica", "numbering", "clock"].map((key) => this.store.meta(key)),
    );
    if (!ledger || !replica) return;
    this.ledgerId = ledger;
    this.replicaId = replica;
    this.numbers = numbering !== "off";
    this.clock = new LedgerClock(this.now, clock);
    this.erasures = new ErasureFilter();
    for (const event of await this.store.about("erasure")) {
      if (event.body.kind === "erasure") this.erasures.add(event.body.erasure);
    }
    if (!this.store.durableIndex || (await this.store.meta("projection")) !== String(projectionVersion)) await this.reindex();
    if (await this.store.meta(scrubKey)) await this.scrub();
  }

  /** Recompute every derived view from the stored events. */
  async rebuildIndex(): Promise<void> {
    await this.transact(() => this.reindex());
  }

  /** One commit, so readers see the old index or the new one, and two processes cannot keep undoing each other. */
  private async reindex(): Promise<void> {
    const { index, relabel } = await projectAll(this.store);
    await this.commit({
      clearIndex: true,
      index,
      ...(relabel.length > 0 ? { relabel } : {}),
      ...(this.store.durableIndex ? { meta: { projection: String(projectionVersion) } } : {}),
    });
  }

  /** @internal Clear removed text from the file. The mark was committed with the removal, so a crash only delays this. */
  async scrub(): Promise<void> {
    await this.compact({ scrub: true });
    await this.commit({ meta: { [scrubKey]: null } });
  }

  /** Be told after each change this process stores. Returns a function that stops the notices. */
  subscribe(listener: (notice: LedgerChangeNotice) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Join another history, for example once a local project is linked to a shared one. */
  async setIdentity(ledger: string, options: { readonly numbering?: boolean } = {}): Promise<void> {
    if (!/^led_[0-9a-z]{26}$/.test(ledger)) throw new LedgerError("invalid-argument", `Not a Ledger id: ${ledger}`);
    await this.transact(async () => {
      const numbering = options.numbering ?? this.numbers;
      await this.commit({ meta: { ledger, numbering: numbering ? "on" : "off" } });
      this.ledgerId = ledger;
      this.numbers = numbering;
    });
  }

  // Writing

  /**
   * Record activity and return its ids. An input whose key is already recorded
   * returns the existing id, and one from an erased conversation is dropped.
   */
  async append(inputs: readonly LedgerActivityInput[]): Promise<readonly (string | undefined)[]> {
    return this.transact(async () => {
      const ids: (string | undefined)[] = [];
      const bodies: (BodyInput & { readonly position: number })[] = [];
      const blobs = new Map<string, Uint8Array>();
      const keys = new Map<string, number>();
      for (const [position, input] of inputs.entries()) {
        if (this.erasures.matches({ body: { kind: "activity", activity: input.activity } })) continue;
        const key = input.activity.key && this.redact(input.activity.key);
        if (key) {
          const [known] = await this.store.about(`key:${key}`);
          if (known) {
            ids[position] = known.id;
            continue;
          }
          const earlier = keys.get(key);
          if (earlier !== undefined) {
            ids[position] = `@${earlier}`;
            continue;
          }
          keys.set(key, position);
        }
        bodies.push({ position, at: input.at, body: { kind: "activity", activity: this.withBlobs(input, blobs) } });
      }
      const events = await this.write(bodies, blobs);
      for (const [index, body] of bodies.entries()) ids[body.position] = (events[index] as LedgerEvent).id;
      return inputs.map((_, position) => {
        const id = ids[position];
        return id?.startsWith("@") ? ids[Number(id.slice(1))] : id;
      });
    });
  }

  async addReceipt(fields: LedgerReceiptFields, options: { readonly id?: string; readonly at?: string } = {}): Promise<LedgerReceipt> {
    return (await this.addRecord("receipt", "rcp", fields, options)) as LedgerReceipt;
  }

  async addKnowledge(fields: LedgerKnowledgeFields, options: { readonly id?: string; readonly at?: string } = {}): Promise<LedgerKnowledge> {
    return (await this.addRecord("knowledge", "knw", fields, options)) as LedgerKnowledge;
  }

  /**
   * Change fields of a record. A field set to undefined is removed. When the
   * record has conflicts, the patch must settle every conflicting field.
   */
  async revise(
    ref: string,
    patch: Partial<LedgerReceiptFields> | Partial<LedgerKnowledgeFields>,
    options: { readonly origin: LedgerOrigin; readonly at?: string },
  ): Promise<LedgerRecord> {
    return this.transact(async () => {
      const record = await this.require(ref);
      const open = record.conflicts.filter((conflict) => !(conflict.field in patch)).map((conflict) => conflict.field);
      if (open.length > 0) {
        throw new LedgerError("record-conflict", `${record.label} has concurrent edits to ${open.join(", ")}. Choose a value for each.`, {
          record: record.id,
          fields: open,
        });
      }
      const fields = {
        ...record.fields,
        // A title someone chose is theirs; consolidation passes draftTitle to keep replacing its own.
        ...("title" in patch ? { draftTitle: undefined } : {}),
        ...patch,
        origin: record.fields.origin,
      } as LedgerRecordFields;
      if (canonicalJson(fields) === canonicalJson(record.fields) && record.heads.length === 1) return record;
      const known = new Set((record.fields.relations ?? []).map((relation) => `${relation.type}\n${relation.target}`));
      const answers = await this.answersTo((fields.relations ?? []).filter((relation) => !known.has(`${relation.type}\n${relation.target}`)));
      // One revision merges a limited number of others, so many concurrent ones take a few steps.
      for (let heads = record.heads; ; heads = (await this.require(record.id)).heads) {
        const parents = heads.slice(0, maxParents);
        const body = { kind: record.kind, record: record.id, parents, fields, by: options.origin, ...answers } as LedgerEventBody;
        await this.write([{ body, at: options.at }]);
        if (parents.length === heads.length) return this.require(record.id);
      }
    });
  }

  /** Judge whether a record still holds. An agent can confirm only with evidence a tool observed. */
  async assess(ref: string, input: LedgerAssessInput): Promise<LedgerRecord> {
    return this.transact(async () => {
      const record = await this.require(ref);
      const evidence: LedgerAssessmentEvidence[] = [];
      for (const id of input.evidence ?? []) {
        const found = await this.activityById(id);
        if (!found) throw new LedgerError("record-not-found", `No recorded activity ${id}`, { activity: id });
        const { activity } = found;
        const passed = activity.basis === "observed" && (activity.command?.outcome === "passed" || activity.commit !== undefined);
        evidence.push({
          activity: id,
          type: activity.type,
          outcome: passed ? "passed" : (activity.command?.outcome ?? "unknown"),
          at: found.at,
        });
      }
      const assessment = {
        target: record.id,
        status: input.status,
        reason: input.reason,
        origin: input.origin,
        ...(evidence.length > 0 ? { evidence } : {}),
        ...(input.scope ? { scope: input.scope } : {}),
        ...(await this.answersTo([{ type: "disputes", target: record.id }])),
      };
      if (input.status === "confirmed" && !canConfirm(assessment)) {
        throw new LedgerError(
          "confirmation-needs-evidence",
          `Confirming ${record.label} needs a recorded passing check or commit, or a person.`,
          { record: record.id },
        );
      }
      await this.write([{ body: { kind: "assessment", assessment }, at: input.at }]);
      return this.require(record.id);
    });
  }

  /** A setting shared by every replica, or undefined when nobody chose one. */
  async setting(name: string): Promise<unknown> {
    return (await this.currentSetting(name)).value;
  }

  /** Change a setting for every replica that syncs. Two concurrent changes settle on the later one. */
  async setSetting(name: string, value: unknown, options: { readonly origin: LedgerOrigin }): Promise<void> {
    await this.transact(async () => {
      const current = await this.currentSetting(name);
      if (current.events.length > 0 && canonicalJson(current.value) === canonicalJson(value)) return;
      const answers = current.events.slice(0, maxAnswers);
      await this.write([{ body: { kind: "setting", name, value, by: options.origin, ...(answers.length > 0 ? { answers } : {}) } }]);
    });
  }

  private async currentSetting(name: string): Promise<{ readonly value: unknown; readonly events: readonly string[] }> {
    const events = (await this.store.about(`setting:${name}`)).filter((event) => event.body.kind === "setting");
    const answered = new Set(events.flatMap((event) => (event.body.kind === "setting" ? (event.body.answers ?? []) : [])));
    const open = events.filter((event) => !answered.has(event.id));
    const latest = open.at(-1);
    return { value: latest?.body.kind === "setting" ? latest.body.value : undefined, events: open.map((event) => event.id).reverse() };
  }

  /**
   * Erase history here and on every replica that syncs, including events that
   * have not arrived yet. A host refuses erasures from clients it does not
   * trust with them, and stops accepting that client's later history, so check
   * first that the host allows it.
   */
  async erase(erasure: LedgerErasure): Promise<{ readonly events: number; readonly records: readonly string[] }> {
    const result = await this.transact(async () => {
      const filter = new ErasureFilter();
      filter.add(erasure);
      if (filter.empty) throw new LedgerError("invalid-argument", "Nothing was selected to erase");
      const events = await this.collect(filter);
      await this.write([{ body: { kind: "erasure", erasure } }], new Map(), events);
      const touched = new Set(events.map((event) => eventSubject(event.body)).filter(isRecordId));
      const records: string[] = [];
      for (const id of [...touched].sort()) if (!(await storedRecord(this.store, id))) records.push(id);
      return { events: events.length, records };
    });
    await this.transact(() => this.scrubIfMarked());
    return result;
  }

  /** @internal */
  async scrubIfMarked(): Promise<void> {
    if (await this.store.meta(scrubKey)) await this.scrub();
  }

  // Reading

  /** Find a record by its id or its label, such as `R12`. */
  async record(ref: string): Promise<LedgerRecord | undefined> {
    if (isRecordId(ref)) return storedRecord(this.store, ref);
    const [row] = await this.store.find({ scope: "record", all: [`label:${ref.trim().toLowerCase()}`], limit: 1 });
    return row?.doc ? (JSON.parse(row.doc) as LedgerRecord) : undefined;
  }

  async revisions(ref: string): Promise<readonly LedgerRevision[]> {
    const record = await this.require(ref);
    return (await this.store.about(record.id)).flatMap((event) =>
      event.body.kind === "receipt" || event.body.kind === "knowledge"
        ? [{ event: event.id, at: event.at, parents: event.body.parents, by: event.body.by ?? event.body.fields.origin, fields: event.body.fields }]
        : [],
    );
  }

  /** Receipts for a commit, given its full hash. */
  async recordsForCommit(sha: string): Promise<readonly LedgerReceipt[]> {
    const records = await this.docs({ scope: "record", all: ["kind:receipt", `commit:${sha}`], order: "oldest", limit: 20 });
    return records.filter((record): record is LedgerReceipt => record.kind === "receipt");
  }

  /** Records that point at this one, such as its replacements and fixes. */
  async linkedFrom(ref: string): Promise<readonly LedgerRecord[]> {
    const record = await this.require(ref);
    return this.docs({ scope: "record", all: [`link:${record.id}`], limit: maxLimit });
  }

  async records(query: LedgerRecordQuery = {}): Promise<LedgerPage<LedgerRecord>> {
    const all = [
      ...(query.kind ? [`kind:${query.kind}`] : []),
      ...(query.inForce ? ["in-force"] : []),
      ...(query.openWork ? ["open-work"] : []),
      ...(query.conflicted ? ["conflict"] : []),
      ...(query.symbol ? [`symbol:${query.symbol}`] : []),
      ...(query.thread ? [`thread:${query.thread}`] : []),
      ...(query.session ? [`session:${query.session}`] : []),
      ...(query.release ? [`release:${query.release}`] : []),
    ];
    const choices = [
      (query.types ?? []).map((type) => `type:${type}`),
      (query.outcomes ?? []).map((outcome) => `outcome:${outcome}`),
      (query.status ?? []).map((status) => `status:${status}`),
      (query.areas ?? []).map((area) => `area:${area}`),
      query.path ? await this.pathTermsFor(query.path) : [],
    ].filter((terms) => terms.length > 0);
    return this.page(query, { scope: "record", all }, choices, (row) => (row.doc ? (JSON.parse(row.doc) as LedgerRecord) : undefined));
  }

  async activity(query: LedgerActivityQuery = {}): Promise<LedgerPage<LedgerActivityRecord>> {
    const all = [
      ...(query.thread ? [`thread:${query.thread}`] : []),
      ...(query.session ? [`session:${query.session}`] : []),
      ...(query.run ? [`run:${query.run}`] : []),
    ];
    const choices = [
      (query.types ?? []).map((type) => `type:${type}`),
      query.path ? [`path:${query.path}`, `dir:${query.path.replace(/\/$/, "")}`] : [],
    ].filter((terms) => terms.length > 0);
    const page = await this.page(
      query,
      { scope: "activity", all, ...(query.text ? { tokens: queryTokens(query.text) } : {}) },
      choices,
      (row) => row.id,
    );
    const items = (await Promise.all(page.items.map((id) => this.activityById(id)))).flatMap((item) => (item ? [item] : []));
    return { ...page, items };
  }

  async activityById(id: string): Promise<LedgerActivityRecord | undefined> {
    const event = await this.store.event(id);
    if (event?.body.kind !== "activity") return undefined;
    return { id, at: event.at, clock: event.clock, activity: event.body.activity };
  }

  /** Rank records against words. Exact names and titles count most, and records in force lead ties. */
  async search(
    text: string,
    options: { readonly kind?: LedgerRecordKind; readonly inForce?: boolean; readonly limit?: number } = {},
  ): Promise<readonly LedgerSearchHit[]> {
    const tokens = queryTokens(text);
    if (tokens.length === 0) return [];
    const base = {
      scope: "record" as const,
      all: [...(options.kind ? [`kind:${options.kind}`] : []), ...(options.inForce ? ["in-force"] : [])],
      tokens,
      limit: 300,
    };
    const exact = await this.docs({ ...base, match: "all" });
    const partial = exact.length >= (options.limit ?? 20) || tokens.length === 1 ? [] : await this.docs({ ...base, match: "any" });
    const records = new Map([...exact, ...partial].map((record) => [record.id, record]));
    return [...records.values()]
      .map((record) => ({ record, score: scoreRecord(record, tokens) }))
      .filter((hit) => hit.score > 0)
      .sort((left, right) => right.score - left.score || compareText(right.record.clock, left.record.clock))
      .slice(0, options.limit ?? 20);
  }

  async areas(limit = 200): Promise<readonly LedgerTermCount[]> {
    return (await this.store.terms("record", "area:", limit)).map(({ term, count }) => ({ term: term.slice(5), count }));
  }

  async blobText(hash: string): Promise<string | undefined> {
    const data = await this.store.blob(hash);
    return data ? Buffer.from(data).toString("utf8") : undefined;
  }

  /** Highest contiguous sequence number held per replica. */
  async vector(): Promise<LedgerVector> {
    return Object.fromEntries(Object.entries(await this.store.heads()).map(([replica, head]) => [replica, head.seq]));
  }

  async status(): Promise<LedgerStatus> {
    const [vector, stats, conflicted, gaps, ranges] = await Promise.all([
      this.vector(),
      this.store.stats(),
      this.store.find({ scope: "record", all: ["conflict"], limit: maxLimit }),
      this.store.find({ scope: "activity", all: ["type:gap"], limit: maxLimit }),
      this.store.withheld(),
    ]);
    const withheld = {
      erased: new Set(ranges.flatMap((range) => range.ids ?? [])).size,
      expired: ranges.reduce((sum, range) => sum + (range.reason === "expired" ? range.last - range.first + 1 : 0), 0),
    };
    return {
      ledger: this.ledgerId,
      replica: this.replicaId,
      numbering: this.numbers,
      vector,
      store: this.store.kind,
      stats,
      conflicts: conflicted.length,
      gaps: gaps.length,
      withheld,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.tail.catch(() => undefined);
    this.listeners.clear();
    await this.store.close();
  }

  // Shared with sync and retention

  /** @internal Store events with the index rows they change, then notify listeners. */
  async putEvents(batch: Omit<LedgerStoreBatch, "generation"> & { readonly events: readonly LedgerEvent[] }, removed: readonly LedgerEvent[] = []): Promise<void> {
    const change = await projectBatch({ store: this.store, added: batch.events, removed });
    const erased = (batch.withhold ?? []).some((range) => range.reason === "erased");
    await this.commit({ ...batch, ...change, meta: { ...batch.meta, ...(erased && removed.length > 0 ? { [scrubKey]: "pending" } : {}) } });
    for (const event of batch.events) {
      if (event.body.kind === "erasure" && eventSubject(event.body) === "erasure") this.erasures.add(event.body.erasure);
    }
    if (batch.events.length === 0 && removed.length === 0) return;
    const records = change.index.flatMap((row) => (row.scope === "record" ? [row.id] : []));
    for (const listener of this.listeners) listener({ events: batch.events.length, records });
  }

  /** @internal The latest clock, stored with a batch so it survives a restart. */
  get clockText(): string {
    return this.clock.current();
  }

  /** @internal Move the clock past an event from elsewhere. False when its clock is too far ahead. */
  observe(event: LedgerEvent): boolean {
    return this.clock.observe(event.clock);
  }

  /** @internal Everything stored that a filter erases, with the revisions written from it. */
  async collect(filter: ErasureFilter): Promise<readonly LedgerEvent[]> {
    const events = new Map<string, LedgerEvent>();
    await eachEvent(this.store, async (page) => {
      for (const event of page) if (filter.matches(event)) events.set(event.id, event);
    });
    for (const [id, event] of await erasedDescendants(this.store, events.keys())) events.set(id, event);
    return [...events.values()];
  }

  /** @internal Append bodies to this replica's log. Call it inside `transact`. */
  async write(
    inputs: readonly BodyInput[],
    blobs: ReadonlyMap<string, Uint8Array> = new Map(),
    removed: readonly LedgerEvent[] = [],
  ): Promise<readonly LedgerEvent[]> {
    if (inputs.length === 0) return [];
    // Every other replica would drop this, so storing it here would only make this one different.
    if (inputs.some((input) => this.erasures.matches(input))) {
      throw new LedgerError("history-erased", "This record or conversation was erased");
    }
    const { events, counters } = await this.compose(inputs, inputs.map((input) => input.body));
    await this.putEvents(
      {
        events,
        withhold: withholdEvents(removed, "erased"),
        blobs: clockedBlobs(blobs, events),
        meta: { ...counters, clock: this.clock.current() },
      },
      removed,
    );
    return events.slice(0, inputs.length);
  }

  /** @internal Follow numbers handed out elsewhere, but not one so far off that it would use the range up. */
  async numberCounters(arrived: readonly LedgerEvent[]): Promise<Record<string, string>> {
    const counters: Record<string, string> = {};
    for (const { body } of arrived) {
      if (body.kind !== "number" || !isUnderstood(body)) continue;
      const key = `last-number:${body.record.startsWith("rcp_") ? "receipt" : "knowledge"}`;
      const current = Number(counters[key] ?? (await this.store.meta(key)) ?? 0);
      if (body.number > current && body.number < current + maxNumberJump) counters[key] = String(body.number);
    }
    return counters;
  }

  /**
   * @internal Number records that arrived without one. This runs after an
   * exchange, never during it: a replica that is still getting its own later
   * events back must not write over their places.
   */
  async numberArrivals(): Promise<void> {
    if (!this.numbers) return;
    for (let found = true; found; ) {
      found = await this.transact(async () => {
        const rows = await this.store.find({ scope: "record", all: ["unnumbered"], order: "oldest", limit: 500 });
        const records = rows.flatMap((row) => (row.doc ? [JSON.parse(row.doc) as LedgerRecord] : []));
        const { events, counters } = await this.compose([], records.map((record) => ({ kind: record.kind, record: record.id })));
        if (events.length === 0) return false;
        await this.putEvents({ events, meta: { ...counters, clock: this.clock.current() } });
        return true;
      });
    }
  }

  /** Build this replica's next events, with numbers for the records they create. */
  private async compose(
    inputs: readonly BodyInput[],
    records: readonly { readonly kind: string; readonly record?: string }[],
  ): Promise<{ readonly events: readonly LedgerEvent[]; readonly counters: Record<string, string> }> {
    const head = (await this.store.heads())[this.replicaId];
    const start = head?.seq ?? 0;
    let prev = head?.link;
    const events: LedgerEvent[] = [];
    const add = ({ body, at }: BodyInput): void => {
      const id = createId("evt", this.now());
      const content = {
        v: ledgerEventVersion,
        id,
        clock: this.clock.tick(id),
        at: new Date(at ?? this.now()).toISOString(),
        body: this.clean(body),
        salt: createSalt(),
      };
      const event = { ...content, hash: hashEvent(content), replica: this.replicaId, seq: start + events.length + 1, ...(prev ? { prev } : {}) };
      if (Buffer.byteLength(JSON.stringify(event)) > maxEventBytes) {
        throw new LedgerError("resource-limit-exceeded", `A Ledger event may hold at most ${maxEventBytes} bytes`);
      }
      prev = linkAfter(prev, event.hash);
      events.push(event);
    };
    inputs.forEach(add);
    const counters: Record<string, string> = {};
    if (this.numbers) await this.assignNumbers(records, counters, add);
    return { events, counters };
  }

  /** Give numbers to records that have none, after the events that created them. */
  private async assignNumbers(
    records: readonly { readonly kind: string; readonly record?: string }[],
    counters: Record<string, string>,
    add: (input: BodyInput) => void,
  ): Promise<void> {
    const done = new Set<string>();
    for (const body of records) {
      if ((body.kind !== "receipt" && body.kind !== "knowledge") || !body.record || done.has(body.record)) continue;
      done.add(body.record);
      if ((await this.store.about(body.record)).some((event) => event.body.kind === "number")) continue;
      const key = `last-number:${body.kind}`;
      const next = Number(counters[key] ?? (await this.store.meta(key)) ?? 0) + 1;
      if (next > maxRecordNumber) continue;
      counters[key] = String(next);
      add({ body: { kind: "number", record: body.record, number: next } });
    }
  }

  /**
   * @internal Two copies of a replica hold different events after a place.
   * Move the events here to another log, so both copies can be kept.
   *
   * The new log's id comes from where the branch starts, and an event's
   * content does not include its place. So every computer that holds this
   * branch builds the same log from it, and moving it twice adds nothing.
   */
  async moveBranch(replica: string, after: number): Promise<number> {
    let branch = await this.readBranch(replica, after);
    if (branch.length === 0) return 0;
    const moved = branch.length;
    const name = (log: string, seq: number, hash: string): string => stableId("rep", ["branch", log, String(seq), hash]);
    let log = name(replica, after + 1, (branch[0] as BranchPlace).hash);
    let held = await this.readBranch(log, 0);
    for (;;) {
      const parted = branch.findIndex((place, index) => index < held.length && held[index]?.hash !== place.hash);
      if (parted < 0) break;
      // Another copy of this branch went on differently in turn. Only what differs moves again.
      branch = branch.slice(parted);
      log = name(log, parted + 1, (branch[0] as BranchPlace).hash);
      held = await this.readBranch(log, 0);
    }
    // The log here is a beginning of this branch, or the other way round. Continue where it ends, or
    // sooner when it holds places whose content is only in the log this leaves.
    const missing = held.findIndex((place, index) => !place.event && branch[index]?.event);
    const start = missing < 0 ? Math.min(held.length, branch.length) : missing;
    const places = missing < 0 ? branch : Array.from({ length: Math.max(held.length, branch.length) }, (_, index) => (branch[index]?.event ? branch[index] : (held[index] ?? branch[index])) as BranchPlace);
    let prev = start > 0 ? await this.store.linkAt(log, start) : undefined;
    const events: LedgerEvent[] = [];
    const ranges: LedgerWithheldRange[] = [];
    for (const [index, place] of places.entries()) {
      if (index < start) continue;
      const seq = index + 1;
      if (place.event) {
        const { prev: _prev, ...rest } = place.event;
        events.push({ ...rest, replica: log, seq, ...(prev ? { prev } : {}) });
      } else {
        const { reason = "moved", id } = place;
        ranges.push({ replica: log, first: seq, last: seq, reason, from: prev ?? "", hashes: place.hash, ...(reason === "erased" && id ? { ids: [id] } : {}) });
      }
      prev = linkAfter(prev, place.hash);
    }
    // This computer may have been the one writing that log, and another copy still is.
    const next = replica === this.replicaId ? createId("rep", this.now()) : undefined;
    await this.commit({
      truncate: [{ replica, from: after + 1 }, ...(missing < 0 ? [] : [{ replica: log, from: missing + 1 }])],
      events,
      withhold: mergeRanges(ranges),
      ...(next ? { meta: { replica: next } } : {}),
    });
    if (next) this.replicaId = next;
    return moved;
  }

  /** Every place of a log after one, with its event when the content is here. */
  private async readBranch(replica: string, after: number): Promise<readonly BranchPlace[]> {
    const head = (await this.store.heads())[replica]?.seq ?? 0;
    const events = new Map<number, LedgerEvent>();
    await eachEventOf(this.store, replica, after, async (page) => {
      for (const event of page) events.set(event.seq, event);
    });
    const ranges = await this.store.withheld(replica);
    return Array.from({ length: Math.max(0, head - after) }, (_, index): BranchPlace => {
      const seq = after + 1 + index;
      const event = events.get(seq);
      if (event) return { hash: shortHash(event.hash), event };
      const range = withheldAt(ranges, replica, seq);
      if (!range) throw new LedgerError("integrity-baseline-invalid", `${replica}:${seq} is missing from this Ledger`, { replica, seq });
      const id = range.ids?.[seq - range.first];
      return { hash: rangeHash(range, seq), reason: range.reason, ...(id ? { id } : {}) };
    });
  }

  /** What a new judgment of these records replaces. */
  private async answersTo(relations: readonly LedgerRelation[]): Promise<{ readonly answers?: readonly string[] }> {
    const fold = async (id: string): Promise<FoldedRecord | undefined> => foldRecord(id, await this.store.about(id));
    const graph: TruthGraph = {
      record: fold,
      sources: async (id) => {
        const rows = await this.store.find({ scope: "record", all: [`judges:${id}`], limit: maxAnswers });
        return (await Promise.all(rows.map((row) => fold(row.id)))).filter((record): record is FoldedRecord => record !== undefined);
      },
    };
    const targets = new Set(relations.filter((relation) => truthRelations.includes(relation.type)).map((relation) => relation.target));
    const answers = (await Promise.all([...targets].map((target) => currentJudgments(target, graph)))).flat();
    return answers.length > 0 ? { answers: [...new Set(answers)].slice(0, maxAnswers) } : {};
  }

  private async addRecord(
    kind: LedgerRecordKind,
    prefix: "rcp" | "knw",
    fields: LedgerRecordFields,
    options: { readonly id?: string; readonly at?: string },
  ): Promise<LedgerRecord> {
    const id = options.id ?? createId(prefix, this.now());
    if (!isRecordId(id) || !id.startsWith(prefix)) throw new LedgerError("invalid-argument", `Not a ${kind} id: ${id}`);
    return this.transact(async () => {
      const existing = await storedRecord(this.store, id);
      if (existing) return existing;
      const body = { kind, record: id, parents: [], fields } as LedgerEventBody;
      await this.write([{ body: { ...body, ...(await this.answersTo(fields.relations ?? [])) } as LedgerEventBody, at: options.at }]);
      return this.require(id);
    });
  }

  private async require(ref: string): Promise<LedgerRecord> {
    const record = await this.record(ref);
    if (!record) throw new LedgerError("record-not-found", `No Ledger record ${ref}`, { record: ref });
    return record;
  }

  private withBlobs(input: LedgerActivityInput, blobs: Map<string, Uint8Array>): LedgerActivity {
    let left = maxEventBlobBytes;
    const store = (text: string): string | undefined => {
      if (text.length > maxBlobBytes) return undefined;
      const data = Buffer.from(this.redact(text), "utf8");
      if (data.byteLength === 0 || data.byteLength > Math.min(maxBlobBytes, left)) return undefined;
      left -= data.byteLength;
      const hash = sha256(data);
      blobs.set(hash, data);
      return hash;
    };
    const { activity, patches, output } = input;
    const files = activity.files?.map((file) => {
      const patch = patches && !file.omitted ? patches[file.path] : undefined;
      if (patch === undefined) return file;
      const hash = store(patch);
      return hash ? { ...file, patch: hash } : { ...file, omitted: "too-large" as const };
    });
    const hash = output && activity.command ? store(output) : undefined;
    return {
      ...activity,
      ...(files ? { files } : {}),
      ...(activity.command && hash ? { command: { ...activity.command, output: hash } } : {}),
    };
  }

  private clean(body: LedgerEventBody): LedgerEventBody {
    return parseEventBody(this.sanitize(body));
  }

  /** @internal What a value looks like once stored: redacted, and without undefined fields. */
  sanitize<T>(input: T): T {
    const visit = (value: unknown, key: string): unknown => {
      if (identityKeys.has(key) && (typeof value === "string" || Array.isArray(value))) return value;
      if (Array.isArray(value)) return value.map((item) => visit(item, ""));
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).flatMap(([name, item]) => (item === undefined ? [] : [[name, visit(item, name)]])),
        );
      }
      return typeof value === "string" ? this.redact(value) : value;
    };
    return visit(input, "") as T;
  }

  private async pathTermsFor(path: string): Promise<readonly string[]> {
    const target = path.replace(/^\.\//, "").replace(/\/$/, "");
    const patterns = await this.store.terms("record", "pattern:", 2_000);
    return [
      `path:${target}`,
      `dir:${target}`,
      ...patterns.map(({ term }) => term).filter((term) => coveragePatternMatches(target, term.slice("pattern:".length))),
    ].slice(0, 500);
  }

  private async docs(query: LedgerFindQuery): Promise<readonly LedgerRecord[]> {
    return (await this.store.find(query)).flatMap((row) => (row.doc ? [JSON.parse(row.doc) as LedgerRecord] : []));
  }

  /** Page through index rows. The first group of alternatives runs in the store, the rest filter its rows. */
  private async page<T>(
    query: { readonly since?: string; readonly until?: string; readonly order?: "newest" | "oldest"; readonly cursor?: string; readonly limit?: number },
    base: Pick<LedgerFindQuery, "scope" | "all" | "tokens">,
    choices: readonly (readonly string[])[],
    map: (row: Awaited<ReturnType<LedgerStore["find"]>>[number]) => T | undefined,
  ): Promise<LedgerPage<T>> {
    const limit = Math.min(Math.max(1, query.limit ?? defaultLimit), maxLimit);
    const order = query.order ?? "newest";
    const [first, ...rest] = choices;
    let from = query.since ? clockAt(Date.parse(query.since)) : undefined;
    let before = query.until ? clockAt(Date.parse(query.until)) : undefined;
    if (query.cursor) {
      if (!parseClock(query.cursor)) throw new LedgerError("invalid-argument", "Invalid page cursor");
      // "~" sorts after every clock character, so the row at the cursor is not repeated.
      if (order === "newest") before = query.cursor;
      else from = `${query.cursor}~`;
    }
    const items: T[] = [];
    for (;;) {
      const rows = await this.store.find({ ...base, ...(first ? { any: first } : {}), from, before, order, limit: limit + 1 });
      for (const [index, row] of rows.entries()) {
        const item = rest.every((terms) => terms.some((term) => row.terms.includes(term))) ? map(row) : undefined;
        if (item !== undefined) items.push(item);
        if (items.length === limit) return index < rows.length - 1 ? { items, next: row.clock } : { items };
      }
      const last = rows.at(-1);
      if (!last || rows.length <= limit) return { items };
      if (order === "newest") before = last.clock;
      else from = `${last.clock}~`;
    }
  }
}

function scoreRecord(record: LedgerRecord, tokens: readonly string[]): number {
  const { fields } = record;
  const groups: readonly (readonly [readonly string[], number])[] = [
    [tokenize([record.label, fields.title].join(" ")), 6],
    [tokenize([...(fields.symbols ?? []), ...(fields.areas ?? []), ...(fields.tags ?? [])].join(" ")), 4],
    [tokenize((fields.files ?? []).slice(0, 200).join(" ")), 3],
    [tokenize(statementTexts(record).join(" ")), 2],
  ];
  let score = 0;
  let matched = 0;
  for (const token of tokens) {
    const best = Math.max(
      0,
      ...groups.map(([words, weight]) => (words.includes(token) ? weight : words.some((word) => word.startsWith(token)) ? weight * 0.6 : 0)),
    );
    if (best > 0) matched += 1;
    score += best;
  }
  const coverage = matched / tokens.length;
  return Math.round(score * coverage * (record.truth.status === "confirmed" ? 1.15 : isReliable(record) ? 1 : 0.6) * 100) / 100;
}

function isReliable(record: LedgerRecord): boolean {
  return !["superseded", "reverted", "invalidated"].includes(record.truth.status);
}

function statementTexts(record: LedgerRecord): readonly string[] {
  if (record.kind === "knowledge") return record.fields.body.map((item) => item.text);
  const { request, summary, why, decisions, invariants, failedApproaches, alternatives, followUps } = record.fields;
  return [
    ...(request ? [request] : []),
    ...[summary, why, decisions, invariants, failedApproaches].flatMap((items) => (items ?? []).map((item) => item.text)),
    ...(alternatives ?? []).map((item) => `${item.option} ${item.reason}`),
    ...(followUps ?? []).map((item) => item.text),
  ];
}
