import { LedgerError } from "../machine.js";
import { coveragePatternMatches } from "../pathPatterns.js";
import { canonicalJson, clockAt, compareEvents, compareText, createId, eventId, LedgerClock, parseClock, sha256 } from "./identity.js";
import {
  eachEvent,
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
} from "./model.js";
import {
  canConfirm,
  currentJudgments,
  foldRecord,
  isInForce,
  truthRelations,
  type FoldedRecord,
  type LedgerKnowledge,
  type LedgerReceipt,
  type LedgerRecord,
  type TruthGraph,
} from "./project.js";
import { authoredFields, consolidator, isConsolidator, receiptIds, withAuthored } from "./receipt.js";
import { redactSecrets } from "./redact.js";
import { isUnderstood, maxAnswers, maxBlobBytes, maxEventBlobBytes, maxEventBytes, maxParents, maxRecordNumber, parseEventBody } from "./schema.js";
import {
  clockedBlobs,
  eventSubject,
  storeConflict,
  type LedgerFindQuery,
  type LedgerFoundRow,
  type LedgerStore,
  type LedgerStoreBatch,
  type LedgerStoreStats,
  type LedgerTermCount,
} from "./store.js";
import { queryTokens, tokenize, wellFormed } from "./text.js";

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
  /** Activity in this checkout. */
  readonly worktree?: string;
  /** What happened to the pull request with this address. */
  readonly pullRequest?: string;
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
  /** Names this copy to the ones it syncs with. */
  readonly replica: string;
  readonly numbering: boolean;
  /** Computers that recorded something here. */
  readonly computers: readonly string[];
  readonly store: string;
  readonly stats: LedgerStoreStats;
  readonly conflicts: number;
  readonly gaps: number;
  /** Activity recorded before this has expired here. */
  readonly expiredBefore?: string;
  /**
   * Erased text may still be in the file, because another process was reading
   * it. Opening the Ledger, maintaining it, or erasing again clears it.
   */
  readonly uncleared: boolean;
}

export interface LedgerChangeNotice {
  readonly events: number;
  readonly records: readonly string[];
}

interface BodyInput {
  readonly body: LedgerEventBody;
  readonly at?: string;
}

const defaultLimit = 50;
const maxLimit = 500;
/** Fields that identify things. Redaction would break references without protecting anything. */
const identityKeys = new Set([
  "record", "target", "parents", "answers", "reverts", "patch", "output", "activity", "sha", "commit", "commits", "thread", "session", "run", "kind", "events",
]);
const maxNumberJump = 10_000;
/** Most records or events one erasure names. */
const maxErasedIds = 2_000;
/** Set when removed text may still be in the file. */
const scrubKey = "scrub";
/** Activity recorded before this clock has expired here. */
export const horizonKey = "horizon";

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
  /** This process removed text that may still be in the file. */
  private unclean = false;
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
    await this.clear();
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
  async compact(options: { readonly scrub?: boolean } = {}): Promise<boolean> {
    const { generation, clean } = await this.store.compact({ ...options, generation: this.generation });
    this.generation = generation;
    return clean;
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
    for (const event of await this.store.named("erasure")) {
      if (event.body.kind === "erasure") this.erasures.add(event.body.erasure);
    }
    if (!this.store.durableIndex || (await this.store.meta("projection")) !== String(projectionVersion)) await this.reindex();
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

  /**
   * @internal Clear removed text from the file. The mark was committed with the
   * removal, so a crash only delays this. It also stays while another process
   * keeps the text from being cleared, and the next removal, maintenance, or
   * open tries again.
   */
  async scrub(): Promise<void> {
    if (!(await this.store.meta(scrubKey))) return;
    if (await this.compact({ scrub: true })) await this.commit({ meta: { [scrubKey]: null } });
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
          // Another computer may have seen the same fact. It is recorded again for a conversation that had
          // no part in that one, so the conversation finds it among its own activity.
          const { session, branch } = input.activity.origin;
          const known = await this.store.named(`key:${key}`);
          const same = known.find(
            ({ body }) =>
              body.kind === "activity" &&
              (session === undefined || body.activity.origin.session === session) &&
              // Seeing a commit on another branch is news: that is how it reaches the main one.
              (!input.activity.commit || branch === undefined || body.activity.origin.branch === branch),
          );
          if (same) {
            ids[position] = same.id;
            continue;
          }
          const fact = input.activity.commit ? `${key}\n${branch ?? ""}` : key;
          const earlier = keys.get(fact);
          if (earlier !== undefined) {
            ids[position] = `@${earlier}`;
            continue;
          }
          keys.set(fact, position);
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

  /** Add a receipt. Consolidation leaves what it says alone, except fields left out of an explicit `authored`. */
  async addReceipt(fields: LedgerReceiptFields, options: { readonly id?: string; readonly at?: string } = {}): Promise<LedgerReceipt> {
    const marked = withAuthored(fields, fields.authored ?? authoredFields(undefined, fields));
    return (await this.addRecord("receipt", "rcp", marked, options)) as LedgerReceipt;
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
    return this.update(ref, async () => patch, options);
  }

  /**
   * Change a record depending on what it says now. Nothing else is written in
   * between, so two changes made at once both last. Undefined leaves it as it
   * is. The function may run again, and it must not write anything itself.
   */
  async update(
    ref: string,
    change: (record: LedgerRecord) => Promise<Partial<LedgerReceiptFields> | Partial<LedgerKnowledgeFields> | undefined>,
    options: { readonly origin: LedgerOrigin; readonly at?: string },
  ): Promise<LedgerRecord> {
    return this.transact(async () => {
      const record = await this.require(ref);
      const patch = await change(record);
      if (!patch) return record;
      const open = record.conflicts.filter((conflict) => !(conflict.field in patch)).map((conflict) => conflict.field);
      if (record.conflicts.length > 0 && isConsolidator(options.origin)) return this.reviseOne(record, patch, options);
      if (open.length > 0) {
        throw new LedgerError("record-conflict", `${record.label} has concurrent edits to ${open.join(", ")}. Choose a value for each.`, {
          record: record.id,
          fields: open,
        });
      }
      // Compared the way it is stored, so a secret in it does not make the same text look new.
      const changed = this.sanitize({ ...record.fields, ...patch, origin: record.fields.origin } as LedgerRecordFields);
      const fields = await this.withRealEvidence(
        record.kind === "receipt" && !("authored" in patch) && !isConsolidator(options.origin)
          ? withAuthored(changed, authoredFields(record.fields, pick(changed as LedgerReceiptFields, Object.keys(patch))))
          : changed,
        record.fields,
      );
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

  /** Add what was observed to the latest of several versions, and leave the choice between them open. */
  private async reviseOne(record: LedgerRecord, patch: object, options: { readonly origin: LedgerOrigin; readonly at?: string }): Promise<LedgerRecord> {
    const heads = (await Promise.all(record.heads.map((id) => this.store.event(id)))).filter((event) => event !== undefined).sort(compareEvents);
    const head = heads.at(-1);
    if (head?.body.kind !== record.kind) return record;
    const fields = await this.withRealEvidence(this.sanitize({ ...head.body.fields, ...patch, origin: record.fields.origin } as LedgerRecordFields), record.fields);
    if (canonicalJson(fields) === canonicalJson(head.body.fields)) return record;
    await this.write([{ body: { kind: record.kind, record: record.id, parents: [head.id], fields, by: options.origin } as LedgerEventBody, at: options.at }]);
    return this.require(record.id);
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
    const events = (await this.store.named(`setting:${name}`)).filter((event) => event.body.kind === "setting");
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
   *
   * A receipt goes with everything that would bring its words back: the request
   * and the explanations it was made from, what was explained about its work and
   * is in no receipt yet, the receipts it absorbed, and the ones that
   * consolidation would write for the same commits. What other receipts took over
   * from it goes from those as well.
   */
  async erase(selected: LedgerErasure): Promise<{ readonly events: number; readonly records: readonly string[] }> {
    const result = await this.transact(async () => {
      const receipts = await this.absorbedWith(selected.records ?? []);
      const erasures = inParts(await this.withSources({ ...selected, records: await this.recordsFrom(selected) }, receipts));
      const filter = new ErasureFilter();
      for (const erasure of erasures) filter.add(erasure);
      if (filter.empty) throw new LedgerError("invalid-argument", "Nothing was selected to erase");
      const events = await this.collect(filter);
      // What was not committed when its receipt was erased is not work to report on any more.
      const discards = receipts.flatMap(({ fields, truth }): readonly BodyInput[] => {
        const { files = [], origin: { thread, session } } = fields;
        // The work of one that was absorbed is in the other one, and one that somebody took the commits out of was committed.
        const open = truth.status !== "superseded" && !fields.commits?.length && !fields.authored?.includes("commits");
        if (!open || files.length === 0 || session === undefined) return [];
        // It must not say what the receipt was about. A conversation has one for everything it did not commit, so the time
        // it went up to is enough. What was done since then is other work.
        const until = fields.completedAt === undefined ? {} : { until: fields.completedAt };
        const activity: LedgerActivity = { type: "discard", ...until, summary: "Erased the receipt of uncommitted work", basis: "observed", origin: { ...consolidator, ...(thread === undefined ? {} : { thread }), session } };
        return [{ body: { kind: "activity", activity } }];
      });
      await this.write([...erasures.map((erasure) => ({ body: { kind: "erasure" as const, erasure } })), ...discards.filter(({ body }) => !filter.matches({ body }))], new Map(), events);
      const touched = new Set(events.map((event) => eventSubject(event.body)).filter(isRecordId));
      const records: string[] = [];
      for (const id of [...touched].sort()) if (!(await storedRecord(this.store, id))) records.push(id);
      return { events: events.length, records };
    });
    await this.transact(() => this.clearRemoved());
    return result;
  }

  /** The records of the conversations an erasure names. Others can have taken their words over. */
  private async recordsFrom({ records = [], sessions = [], threads = [] }: LedgerErasure): Promise<readonly string[]> {
    const ids = new Set(records);
    for (const query of [...sessions.map((session) => ({ session })), ...threads.map((thread) => ({ thread }))]) {
      await this.eachRecord(query, ({ id }) => ids.add(id));
    }
    return [...ids];
  }

  private async eachRecord(query: LedgerRecordQuery, use: (record: LedgerRecord) => void): Promise<void> {
    for (let cursor: string | undefined; ; ) {
      const { items, next } = await this.records({ ...query, limit: maxLimit, ...(cursor === undefined ? {} : { cursor }) });
      items.forEach(use);
      if (next === undefined) return;
      cursor = next;
    }
  }

  /** These receipts, with the ones they absorbed. */
  private async absorbedWith(ids: readonly string[]): Promise<readonly LedgerReceipt[]> {
    const found = new Map<string, LedgerReceipt>();
    for (const queue = [...ids]; queue.length > 0; ) {
      const id = queue.pop() as string;
      const record = found.has(id) ? undefined : await storedRecord(this.store, id);
      if (record?.kind !== "receipt") continue;
      found.set(id, record);
      queue.push(...(record.fields.relations ?? []).flatMap((relation) => (relation.type === "absorbs" ? [relation.target] : [])));
    }
    return [...found.values()];
  }

  private async withSources(erasure: LedgerErasure, receipts: readonly LedgerReceipt[]): Promise<LedgerErasure> {
    const records = new Set(erasure.records);
    const events = new Set(erasure.events);
    for (const { id, fields } of receipts) {
      records.add(id);
      for (const sha of fields.commits ?? []) {
        records.add(receiptIds.commit(sha));
        if (fields.origin.session !== undefined) records.add(receiptIds.committed(fields.origin.session, sha));
      }
      for (const { kind, ref } of fields.evidence ?? []) {
        const type = kind === "activity" ? (await this.activityById(ref))?.activity.type : undefined;
        if (type === "request" || type === "note") events.add(ref);
      }
      for (const note of await this.unwrittenAbout(fields)) events.add(note);
    }
    return { ...erasure, records: [...records], events: [...events] };
  }

  /** What a conversation explained while it did the work of a receipt, and that no receipt says yet. */
  private async unwrittenAbout(fields: LedgerReceiptFields): Promise<readonly string[]> {
    const { origin: { session }, startedAt } = fields;
    if (session === undefined || startedAt === undefined) return [];
    // Nobody has read what was explained since the receipt of open work was written, and it can be about the same.
    const until = fields.commits?.length || fields.outcome === "abandoned" ? fields.completedAt : undefined;
    const during = { session, types: ["note"] as const, since: startedAt, ...(until === undefined ? {} : { until }) };
    const written = new Set<string>();
    await this.eachRecord({ kind: "receipt", session }, ({ fields }) => fields.evidence?.forEach(({ ref }) => written.add(ref)));
    const found = (await this.activity({ ...during, limit: maxLimit })).items;
    return found.flatMap((item) => (item.activity.explanation && !written.has(item.id) ? [item.id] : []));
  }

  /** @internal Clear what this process removed, once its change is stored. */
  async clearRemoved(): Promise<void> {
    if (this.unclean) await this.clear();
  }

  /** The removal itself is stored by now, so a problem here is not the caller's. The mark stays, and maintenance reports it. */
  private async clear(): Promise<void> {
    try {
      await this.scrub();
    } catch (error) {
      if (error instanceof LedgerError && error.code === "store-conflict") throw error;
    }
    this.unclean = false;
  }

  /**
   * @internal The clock before which activity has expired here, or "" when none
   * has. One in the future was set while this computer's clock was wrong.
   */
  async horizon(): Promise<string> {
    const horizon = (await this.store.meta(horizonKey)) ?? "";
    return horizon.slice(0, clockAt(0).length) > clockAt(this.now()) ? "" : horizon;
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
    return (await this.store.named(record.id)).flatMap((event) =>
      event.body.kind === "receipt" || event.body.kind === "knowledge"
        ? [{ event: event.id, at: event.at, parents: event.body.parents, by: event.body.by ?? event.body.fields.origin, fields: event.body.fields }]
        : [],
    );
  }

  /** Receipts for a commit, given its full hash. The ones that hold come first, then the oldest. */
  async recordsForCommit(sha: string): Promise<readonly LedgerReceipt[]> {
    const records = await this.docs({ scope: "record", all: ["kind:receipt", `commit:${sha}`], order: "oldest", limit: 100 });
    return records
      .filter((record): record is LedgerReceipt => record.kind === "receipt")
      .sort((left, right) => Number(isInForce(right.truth.status)) - Number(isInForce(left.truth.status)) || compareText(left.createdAt, right.createdAt) || compareText(left.id, right.id));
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
      ...(query.worktree ? [`worktree:${query.worktree}`] : []),
      ...(query.pullRequest ? [`pull-request:${query.pullRequest}`] : []),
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

  /** The recorded activity a receipt was made from, oldest first, as far as it has not expired. */
  async activityBehind(ref: string): Promise<readonly LedgerActivityRecord[]> {
    const { fields } = await this.require(ref);
    const ids = new Set((fields.evidence ?? []).flatMap((item) => (item.kind === "activity" ? [item.ref] : [])));
    if ("verification" in fields) for (const item of fields.verification ?? []) if (item.activity) ids.add(item.activity);
    const found = await Promise.all([...ids].map((id) => this.activityById(id)));
    const commits = "commits" in fields ? await Promise.all((fields.commits ?? []).map((sha) => this.docIds(`commit:${sha}`))) : [];
    const made = await Promise.all(commits.flat().filter((id) => !ids.has(id)).map((id) => this.activityById(id)));
    return [...found, ...made].filter((item) => item !== undefined).sort((left, right) => compareText(left.at, right.at) || compareText(left.clock, right.clock));
  }

  private async docIds(term: string): Promise<readonly string[]> {
    return (await this.store.find({ scope: "activity", all: [term], limit: 20 })).map((row) => row.id);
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
      .sort((left, right) => right.score - left.score || compareText(right.record.clock, left.record.clock) || compareText(left.record.id, right.record.id))
      .slice(0, options.limit ?? 20);
  }

  async areas(limit = 200): Promise<readonly LedgerTermCount[]> {
    return (await this.store.terms("record", "area:", limit)).map(({ term, count }) => ({ term: term.slice(5), count }));
  }

  async blobText(hash: string): Promise<string | undefined> {
    const data = await this.store.blob(hash);
    return data ? Buffer.from(data).toString("utf8") : undefined;
  }

  async status(): Promise<LedgerStatus> {
    const [stats, unclear, conflicted, gaps, horizon, ...computers] = await Promise.all([
      this.store.stats(),
      this.store.meta(scrubKey),
      this.store.find({ scope: "record", all: ["conflict"], limit: maxLimit }),
      this.store.find({ scope: "activity", all: ["type:gap"], limit: maxLimit }),
      this.horizon(),
      this.store.terms("activity", "computer:", maxLimit),
      this.store.terms("record", "computer:", maxLimit),
    ]);
    return {
      ledger: this.ledgerId,
      replica: this.replicaId,
      numbering: this.numbers,
      computers: [...new Set(computers.flat().map(({ term }) => term.slice("computer:".length)))].sort(),
      store: this.store.kind,
      stats,
      conflicts: conflicted.length,
      gaps: gaps.length,
      uncleared: unclear !== undefined,
      ...(horizon ? { expiredBefore: new Date(Number(horizon.slice(0, clockAt(0).length))).toISOString() } : {}),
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
    const cleared = (batch.erase ?? []).length > 0 && removed.length > 0;
    await this.commit({ ...batch, ...change, meta: { ...batch.meta, ...(cleared ? { [scrubKey]: "pending" } : {}) } });
    this.unclean ||= cleared;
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

  /** @internal Write new events. Call it inside `transact`. */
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
        erase: removed.map((event) => event.id),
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

  /** @internal Number records that arrived without one. This runs after an exchange, when their own numbers would have arrived too. */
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

  /** Build new events, with numbers for the records they create. */
  private async compose(
    inputs: readonly BodyInput[],
    records: readonly { readonly kind: string; readonly record?: string }[],
  ): Promise<{ readonly events: readonly LedgerEvent[]; readonly counters: Record<string, string> }> {
    const events: LedgerEvent[] = [];
    const add = ({ body, at }: BodyInput): void => {
      const content = { v: ledgerEventVersion, clock: this.clock.tick(), at: new Date(at ?? this.now()).toISOString(), body: this.clean(body) };
      const event = { ...content, id: eventId(content) };
      if (Buffer.byteLength(JSON.stringify(event)) > maxEventBytes) {
        throw new LedgerError("resource-limit-exceeded", `A Ledger event may hold at most ${maxEventBytes} bytes`);
      }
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
      if ((await this.store.named(body.record)).some((event) => event.body.kind === "number")) continue;
      const key = `last-number:${body.kind}`;
      const next = Number(counters[key] ?? (await this.store.meta(key)) ?? 0) + 1;
      if (next > maxRecordNumber) continue;
      counters[key] = String(next);
      add({ body: { kind: "number", record: body.record, number: next } });
    }
  }

  /** What a new judgment of these records replaces. */
  private async answersTo(relations: readonly LedgerRelation[]): Promise<{ readonly answers?: readonly string[] }> {
    const fold = async (id: string): Promise<FoldedRecord | undefined> => foldRecord(id, await this.store.named(id));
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
      const body = { kind, record: id, parents: [], fields: await this.withRealEvidence(fields) } as LedgerEventBody;
      await this.write([{ body: { ...body, ...(await this.answersTo(fields.relations ?? [])) } as LedgerEventBody, at: options.at }]);
      return this.require(id);
    });
  }

  /**
   * A check counts as observed when it names the activity that saw it run. One
   * that names something else, or says it went differently, is only a claim.
   */
  private async withRealEvidence(fields: LedgerRecordFields, before?: LedgerRecordFields): Promise<LedgerRecordFields> {
    if (!("verification" in fields) || !fields.verification) return fields;
    const earlier = new Set(before && "verification" in before ? before.verification?.map((item) => canonicalJson(item)) : []);
    const verification = await Promise.all(
      fields.verification.map(async (item) => {
        if (item.activity === undefined || earlier.has(canonicalJson(item))) return item;
        const seen = (await this.activityById(item.activity))?.activity;
        if (seen?.basis === "observed" && seen.command?.outcome === item.outcome) return item;
        const { activity: _activity, ...claim } = item;
        return claim;
      }),
    );
    return { ...fields, verification };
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

  /** @internal What a value looks like once stored: redacted, in whole characters, and without undefined fields. */
  sanitize<T>(input: T): T {
    const visit = (value: unknown, key: string): unknown => {
      if (typeof value === "string") return wellFormed(identityKeys.has(key) ? value : this.redact(value));
      if (Array.isArray(value)) return value.map((item) => visit(item, identityKeys.has(key) && typeof item === "string" ? key : ""));
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).flatMap(([name, item]) => (item === undefined ? [] : [[wellFormed(name), visit(item, name)]])),
        );
      }
      return value;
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

  private async page<T>(
    query: { readonly since?: string; readonly until?: string; readonly order?: "newest" | "oldest"; readonly cursor?: string; readonly limit?: number },
    base: Pick<LedgerFindQuery, "scope" | "all" | "tokens">,
    choices: readonly (readonly string[])[],
    map: (row: LedgerFoundRow) => T | undefined,
  ): Promise<LedgerPage<T>> {
    const limit = Math.min(Math.max(1, query.limit ?? defaultLimit), maxLimit);
    const order = query.order ?? "newest";
    const rows = await this.store.find({
      ...base,
      ...(choices.length > 0 ? { any: choices } : {}),
      ...(query.since ? { from: clockAt(Date.parse(query.since)) } : {}),
      ...(query.until ? { before: clockAt(Date.parse(query.until)) } : {}),
      ...(query.cursor ? { after: readCursor(query.cursor) } : {}),
      order,
      limit: limit + 1,
    });
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { items: rows.slice(0, limit).flatMap((row) => map(row) ?? []), ...(last ? { next: `${last.clock}/${last.id}` } : {}) };
  }
}

/** The named fields, with undefined for the ones that are not there. */
function pick<T extends object>(value: T, names: readonly string[]): Partial<T> {
  return Object.fromEntries(names.map((name) => [name, (value as Readonly<Record<string, unknown>>)[name]])) as Partial<T>;
}

/** One erasure names a limited number of ids, so a large one is written as several. */
function inParts({ records = [], events = [], ...rest }: LedgerErasure): readonly LedgerErasure[] {
  const parts: LedgerErasure[] = [];
  for (let from = 0; from === 0 || from < Math.max(records.length, events.length); from += maxErasedIds) {
    const some = { records: records.slice(from, from + maxErasedIds), events: events.slice(from, from + maxErasedIds) };
    parts.push({ ...(from === 0 ? rest : { reason: rest.reason }), ...(some.records.length > 0 ? { records: some.records } : {}), ...(some.events.length > 0 ? { events: some.events } : {}) });
  }
  return parts;
}

function readCursor(cursor: string): { readonly clock: string; readonly id: string } {
  const [clock, id, ...rest] = cursor.split("/");
  if (!clock || !parseClock(clock) || !id || rest.length > 0) throw new LedgerError("invalid-argument", "Invalid page cursor");
  return { clock, id };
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
