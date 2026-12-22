import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { buildBriefing, buildHandoff, type LedgerBriefing, type LedgerHandoff } from "../../embedded/briefing.js";
import { openFileStore } from "../../embedded/fileStore.js";
import { openLedger, type Ledger, type LedgerSearchHit, type LedgerStatus } from "../../embedded/ledger.js";
import { exportRepository, importRepository, type ImportRepositoryResult } from "../../embedded/repository.js";
import { openSqliteStore } from "../../embedded/sqliteStore.js";
import {
  exportBundle,
  importBundle,
  localTransport,
  syncLedger,
  type LedgerBundleReport,
  type LedgerSyncReport,
} from "../../embedded/synchronize.js";
import { LedgerError } from "../../machine.js";
import { findProjectRoot } from "../../workspace.js";
import { looseRecord, pathString, plural, positiveInt, shortString } from "../shared.js";
import { defineOperation, type LedgerOperationContext } from "../types.js";

const maxBundleFileBytes = 512 * 1024 * 1024;

const storeShape = {
  store: pathString.optional().describe("Embedded Ledger file. Defaults to LEDGER_STORE. A .jsonl file uses the plain-text store."),
};
const storeFlag = { store: { type: "string", description: "Embedded Ledger file. Defaults to LEDGER_STORE." } } as const;

export interface MemoryStoreInput extends Record<string, unknown> {
  readonly store?: string;
}

function storePath(context: LedgerOperationContext, store: string | undefined): string {
  const chosen = store ?? process.env.LEDGER_STORE;
  if (!chosen) throw new LedgerError("invalid-argument", "Pass --store <file> or set LEDGER_STORE");
  return path.resolve(context.cwd, chosen);
}

async function withLedger<T>(file: string, create: boolean, run: (ledger: Ledger) => Promise<T>, options: { readonly ledger?: string } = {}): Promise<T> {
  if (!create && !(await stat(file).catch(() => undefined))) {
    throw new LedgerError("record-not-found", `No embedded Ledger at ${file}`, { path: file });
  }
  const ledger = await openLedger({
    store: file.endsWith(".jsonl") ? openFileStore({ path: file }) : openSqliteStore({ path: file }),
    ...options,
  });
  try {
    return await run(ledger);
  } finally {
    await ledger.close();
  }
}

export const memoryStatusOperation = defineOperation<MemoryStoreInput, LedgerStatus>({
  name: "memory.status",
  title: "Show an embedded Ledger",
  description: "Report an embedded Ledger's identity, size, conflicts, and gaps.",
  workspace: "none",
  mutates: false,
  input: z.strictObject(storeShape),
  output: looseRecord({ ledger: z.string(), replica: z.string(), conflicts: z.number(), gaps: z.number() }),
  cli: {
    path: ["memory", "status"],
    usage: "ledger memory status [--store <file>] [--json]",
    flags: { ...storeFlag },
    json: true,
    help: `Reports what an embedded Ledger holds. An embedded Ledger is one file kept
outside the repository, used by applications that record history themselves
through @kylebegeman/ledger/engine.`,
  },
  run: async (context, input) => ({ data: await withLedger(storePath(context, input.store), false, (ledger) => ledger.status()) }),
  format: (data) =>
    [
      `Ledger ${data.ledger} (${data.store}, ${data.stats.bytes} bytes)`,
      `${data.stats.records} ${plural(data.stats.records, "record", "records")}, ${data.stats.activity} ${plural(data.stats.activity, "activity", "activities")}, ${data.computers.length} ${plural(data.computers.length, "computer", "computers")}`,
      `Conflicts: ${data.conflicts}. Gaps: ${data.gaps}. Erased: ${data.stats.erased}.${data.expiredBefore ? ` Activity before ${data.expiredBefore.slice(0, 10)} has expired.` : ""}`,
    ].join("\n"),
});

export interface MemoryImportInput extends MemoryStoreInput {
  readonly bundle?: string;
  readonly repository?: string;
}

export interface MemoryImportOutput {
  readonly repository?: ImportRepositoryResult;
  readonly bundle?: LedgerBundleReport;
}

export const memoryImportOperation = defineOperation<MemoryImportInput, MemoryImportOutput>({
  name: "memory.import",
  title: "Import into an embedded Ledger",
  description: "Copy this repository's records, or a bundle, into an embedded Ledger.",
  workspace: "none",
  mutates: true,
  input: z.strictObject({
    ...storeShape,
    bundle: pathString.optional().describe("Bundle file written by memory export."),
    repository: shortString.optional().describe("Repository identity shared by every checkout, for example github.com/owner/name."),
  }),
  output: looseRecord({}),
  cli: {
    path: ["memory", "import"],
    usage: "ledger memory import [--store <file>] [--repository <identity> | --bundle <file>] [--json]",
    flags: {
      ...storeFlag,
      bundle: { type: "string", description: "Bundle file written by memory export." },
      repository: { type: "string", description: "Repository identity, for example github.com/owner/name." },
    },
    json: true,
    help: `Without --bundle, reads the Markdown records of the repository in the current
directory. The repository is only read, and importing again updates the same
records. --repository names it so that every checkout imports one set of
records; it defaults to the project directory's name. The store is created
when it does not exist. Exits 1 when part of a bundle could not be read.`,
  },
  async run(context, input) {
    if (input.bundle && input.repository) throw new LedgerError("invalid-argument", "--bundle cannot be combined with --repository");
    const store = storePath(context, input.store);
    if (input.bundle) {
      const file = path.resolve(context.cwd, input.bundle);
      if ((await stat(file)).size > maxBundleFileBytes) throw new LedgerError("resource-limit-exceeded", `${file} is larger than ${maxBundleFileBytes} bytes`);
      const content = await readFile(file);
      const fresh = !(await stat(store).catch(() => undefined));
      // A new store takes the bundle's identity, so it can sync with where the bundle came from.
      const bundle = await withLedger(store, true, async (ledger) => {
        const summary = await importBundle(ledger, content, { anyLedger: fresh });
        if (fresh) await ledger.setIdentity(summary.ledger);
        return summary;
      });
      return { data: { bundle }, exitCode: bundle.rejected.length > 0 ? 1 : 0 };
    }
    const root = await findProjectRoot(context.cwd);
    const repository = input.repository ?? path.basename(root);
    return { data: { repository: await withLedger(store, true, (ledger) => importRepository(ledger, { root, repository })) } };
  },
  format: (data) =>
    data.bundle
      ? [
          `Imported ${data.bundle.events} ${plural(data.bundle.events, "event", "events")} from ${data.bundle.ledger}.`,
          ...data.bundle.rejected.slice(0, 20).map(({ event, reason }) => `Could not read ${event}: ${reason}`),
        ].join("\n")
      : `Added ${data.repository?.added ?? 0}, updated ${data.repository?.updated ?? 0}, unchanged ${data.repository?.unchanged ?? 0}.`,
});

export interface MemoryExportInput extends MemoryStoreInput {
  readonly bundle?: string;
  readonly markdown?: string;
}

export interface MemoryExportOutput {
  readonly path: string;
  readonly files: number;
}

export const memoryExportOperation = defineOperation<MemoryExportInput, MemoryExportOutput>({
  name: "memory.export",
  title: "Export an embedded Ledger",
  description: "Write an embedded Ledger as a bundle or as Markdown records.",
  workspace: "none",
  mutates: true,
  input: z.strictObject({
    ...storeShape,
    bundle: pathString.optional().describe("Bundle file to create."),
    markdown: pathString.optional().describe("New directory for Markdown records."),
  }),
  output: looseRecord({ path: z.string(), files: z.number() }),
  cli: {
    path: ["memory", "export"],
    usage: "ledger memory export [--store <file>] (--bundle <file> | --markdown <directory>) [--json]",
    flags: {
      ...storeFlag,
      bundle: { type: "string", description: "Bundle file to create." },
      markdown: { type: "string", description: "New directory for Markdown records." },
    },
    json: true,
    help: `A bundle is a complete, self-checking copy that memory import reads back.
--markdown writes receipts and knowledge as ordinary Ledger Markdown files
under .ledger/ in a new directory; individual activity is left out. Existing
files are never replaced.`,
  },
  async run(context, input) {
    if (Boolean(input.bundle) === Boolean(input.markdown)) throw new LedgerError("invalid-argument", "Pass either --bundle or --markdown");
    return withLedger(storePath(context, input.store), false, async (ledger) => {
      if (input.bundle) {
        const file = path.resolve(context.cwd, input.bundle);
        await writeFile(file, await exportBundle(ledger), { flag: "wx", mode: 0o600 });
        return { data: { path: file, files: 1 } };
      }
      const directory = path.resolve(context.cwd, input.markdown as string);
      const files = await exportRepository(ledger);
      for (const file of files) {
        const target = path.join(directory, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.content, { flag: "wx" });
      }
      return { data: { path: directory, files: files.length } };
    });
  },
  format: (data) => `Wrote ${data.files} ${plural(data.files, "file", "files")} to ${data.path}`,
});

export interface MemorySyncInput extends MemoryStoreInput {
  readonly with: string;
}

export const memorySyncOperation = defineOperation<MemorySyncInput, LedgerSyncReport>({
  name: "memory.sync",
  title: "Sync two embedded Ledgers",
  description: "Bring two copies of one embedded Ledger level.",
  workspace: "none",
  mutates: true,
  input: z.strictObject({ ...storeShape, with: pathString.describe("The other copy. Created when it does not exist.") }),
  output: looseRecord({ pulled: z.number(), pushed: z.number() }),
  cli: {
    path: ["memory", "sync"],
    usage: "ledger memory sync --with <file> [--store <file>] [--json]",
    flags: { ...storeFlag, with: { type: "string", description: "The other copy." } },
    json: true,
    help: `Exchanges events both ways, so each file ends up with everything. It exits 1
and says so when something had to be left out. Running it again, or after an
interruption, is safe. The other file can live on a shared
or removable drive; a missing one is created as a copy.`,
  },
  async run(context, input) {
    const own = storePath(context, input.store);
    const other = path.resolve(context.cwd, input.with);
    if (own === other) throw new LedgerError("invalid-argument", "--with must name another file");
    const data = await withLedger(own, false, async (ledger) => {
      const fresh = !(await stat(other).catch(() => undefined));
      return withLedger(other, true, (host) => syncLedger(ledger, localTransport(host)), fresh ? { ledger: ledger.id } : {});
    });
    return { data, exitCode: data.complete ? 0 : 1 };
  },
  format: (data) => {
    const problems = data.rejected.length;
    return `Received ${data.pulled}, sent ${data.pushed}.${problems > 0 ? ` ${problems} ${plural(problems, "problem", "problems")} left history out; see --json.` : ""}`;
  },
});

export interface MemoryBriefInput extends MemoryStoreInput {
  readonly task?: string;
  readonly files?: readonly string[];
  readonly budget?: number;
}

export const memoryBriefOperation = defineOperation<MemoryBriefInput, LedgerBriefing>({
  name: "memory.brief",
  title: "Brief an agent from an embedded Ledger",
  description: "Collect decisions, constraints, failed approaches, and checks for a task.",
  workspace: "none",
  mutates: false,
  input: z.strictObject({
    ...storeShape,
    task: z.string().max(4_000).optional().describe("The task, in words."),
    files: z.array(pathString).max(200).optional().describe("Files the task touches."),
    budget: positiveInt.max(20_000).optional().describe("Approximate token budget."),
  }),
  output: looseRecord({ text: z.string(), tokens: z.number(), omitted: z.number() }),
  cli: {
    path: ["memory", "brief"],
    usage: "ledger memory brief [task] [--file <path>] [--budget <tokens>] [--store <file>] [--json]",
    positionals: { field: "task", min: 0, join: true },
    flags: {
      ...storeFlag,
      file: { type: "string[]", field: "files", description: "File the task touches (repeatable)." },
      budget: { type: "number", description: "Approximate token budget." },
    },
    json: true,
    help: `Every line names the record it comes from. Records that no longer hold are
left out, and unverified ones say so. An unrelated task gets no briefing.`,
    prepare: (input) => (input.task === "" ? { ...input, task: undefined } : input),
  },
  run: async (context, input) => ({
    data: await withLedger(storePath(context, input.store), false, (ledger) =>
      buildBriefing(ledger, { task: input.task, files: input.files, ...(input.budget ? { budgetTokens: input.budget } : {}) }),
    ),
  }),
  format: (data) => data.text || "Nothing recorded is relevant to this task.",
});

export interface MemorySearchInput extends MemoryStoreInput {
  readonly query: string;
  readonly limit?: number;
}

export const memorySearchOperation = defineOperation<MemorySearchInput, { readonly results: readonly LedgerSearchHit[] }>({
  name: "memory.search",
  title: "Search an embedded Ledger",
  description: "Rank an embedded Ledger's receipts and knowledge against words.",
  workspace: "none",
  mutates: false,
  input: z.strictObject({
    ...storeShape,
    query: z.string().min(1).max(1_000).describe("Words to search for."),
    limit: positiveInt.max(200).optional().describe("Maximum results."),
  }),
  output: looseRecord({ results: z.array(looseRecord({ score: z.number() })) }),
  cli: {
    path: ["memory", "search"],
    usage: "ledger memory search <words> [--limit <n>] [--store <file>] [--json]",
    positionals: { field: "query", min: 1, join: true },
    flags: { ...storeFlag, limit: { type: "number", description: "Maximum results." } },
    json: true,
    help: "Searches titles, areas, symbols, files, and statements. Records that hold rank above ones that were replaced.",
  },
  run: async (context, input) => ({
    data: { results: await withLedger(storePath(context, input.store), false, (ledger) => ledger.search(input.query, { limit: input.limit ?? 10 })) },
  }),
  format: (data) =>
    data.results.length === 0
      ? "No matching records."
      : data.results.map(({ record }) => `${record.label} ${record.fields.title} (${record.truth.status}, ${record.updatedAt.slice(0, 10)})`).join("\n"),
});

export const memoryHandoffOperation = defineOperation<MemoryStoreInput, LedgerHandoff>({
  name: "memory.handoff",
  title: "Hand a project over",
  description: "Summarize recent work, open work, known problems, and decisions in force.",
  workspace: "none",
  mutates: false,
  input: z.strictObject(storeShape),
  output: looseRecord({ text: z.string() }),
  cli: {
    path: ["memory", "handoff"],
    usage: "ledger memory handoff [--store <file>] [--json]",
    flags: { ...storeFlag },
    json: true,
    help: "Prints the project's current state for whoever picks it up next.",
  },
  run: async (context, input) => ({ data: await withLedger(storePath(context, input.store), false, (ledger) => buildHandoff(ledger)) }),
  format: (data) => data.text || "Nothing is recorded yet.",
});
