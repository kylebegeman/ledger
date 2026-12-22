import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ledgerOperationTable } from "../../src/operations/registry.js";
import { apiOperations } from "../../src/engine.js";
import { initWorkspace } from "../../src/workspace.js";
import { exportBundle } from "../../src/embedded/synchronize.js";
import { eventsOf, hasSqlite, openTestLedger, receipt, temporaryDirectory } from "./support.js";

const run = promisify(execFile);

async function invoke<K extends keyof typeof ledgerOperationTable>(name: K, cwd: string, input: Record<string, unknown>) {
  const operation = ledgerOperationTable[name];
  const context = { cwd, version: "0.0.0", log: () => undefined, logError: () => undefined };
  const outcome = await operation.run(context as never, operation.input.parse(input) as never);
  return outcome.data as Awaited<ReturnType<(typeof ledgerOperationTable)[K]["run"]>>["data"];
}

describe("ledger memory", () => {
  it.each(hasSqlite ? ["memory.jsonl", "memory.sqlite"] : ["memory.jsonl"])("imports, syncs, briefs, and exports with %s", async (file) => {
    const root = await temporaryDirectory();
    const project = path.join(root, "project");
    await mkdir(project);
    await initWorkspace(project);
    await writeFile(
      path.join(project, ".ledger/decisions/D001-events.md"),
      '---\nid: "D001"\nkind: "decision"\ntitle: "Use events"\ndate: "2026-12-01"\nupdated: "2026-12-01"\nstatus: "accepted"\nareas: ["sync"]\nfiles: ["src/sync.ts"]\n---\n\n# D001\n\n## Context\n\nPolling lagged.\n\n## Decision\n\nPush events.\n\n## Consequences\n\nFaster.\n',
    );
    const store = path.join(root, file);
    await expect(invoke("memory.status", project, { store })).rejects.toMatchObject({ code: "record-not-found" });
    expect(await invoke("memory.import", project, { store, repository: "example/project" })).toMatchObject({ repository: { added: 1 } });
    expect(await invoke("memory.import", project, { store, repository: "example/project" })).toMatchObject({ repository: { added: 0, unchanged: 1 } });

    const copy = path.join(root, `copy-${file}`);
    expect(await invoke("memory.sync", root, { store, with: copy })).toMatchObject({ pushed: 2, complete: true, rejected: [] });
    expect((await invoke("memory.brief", root, { store: copy, files: ["src/sync.ts"] })).text).toContain("Use events");
    expect((await invoke("memory.search", root, { store: copy, query: "polling" })).results).toHaveLength(1);
    expect((await invoke("memory.handoff", root, { store: copy })).text).toContain("Decisions and constraints");

    const bundle = path.join(root, "history.ledger");
    await invoke("memory.export", root, { store, bundle });
    await expect(invoke("memory.export", root, { store, bundle })).rejects.toMatchObject({ code: "EEXIST" });
    const restored = path.join(root, `restored-${file}`);
    await invoke("memory.import", root, { store: restored, bundle });
    // A restored copy keeps the history's identity, so it can sync with the original.
    expect(await invoke("memory.sync", root, { store: restored, with: store })).toMatchObject({ pulled: 0, pushed: 0 });
    await invoke("memory.export", root, { store, markdown: path.join(root, "markdown") });
    expect(await readdir(path.join(root, "markdown/.ledger/decisions"))).toEqual(["D001-use-events.md"]);
  });

  it("imports what it can read of a bundle and exits 1 for the rest", async () => {
    const root = await temporaryDirectory();
    const ledger = await openTestLedger();
    await ledger.addReceipt(receipt("Readable"));
    const [event] = await eventsOf(ledger);
    await ledger.transact(() => ledger.commit({ events: [{ ...event!, id: `evt_${"0".repeat(26)}` }] }));
    const bundle = path.join(root, "history.ledger");
    await writeFile(bundle, await exportBundle(ledger));
    const operation = ledgerOperationTable["memory.import"];
    const outcome = await operation.run({ cwd: root, version: "0.0.0" } as never, { store: path.join(root, "restored.jsonl"), bundle });
    expect(outcome).toMatchObject({ exitCode: 1, data: { bundle: { events: 2, rejected: [{ event: `evt_${"0".repeat(26)}` }] } } });
    expect(operation.format(outcome.data, {} as never)).toMatch(/^Imported 2 events from led_0+\.\nCould not read evt_0+: /);
  });

  it("takes file paths, so the HTTP API never offers it", () => {
    expect(apiOperations().filter((operation) => operation.name.startsWith("memory."))).toEqual([]);
  });

  it("keeps no process waiting on the store", { timeout: 30_000 }, async () => {
    // A leaked database handle or timer would keep Node alive after the work is done.
    const store = path.join(await temporaryDirectory(), "ledger.jsonl");
    const script = `
      import { openFileStore } from ${JSON.stringify(path.resolve("src/embedded/fileStore.ts"))};
      import { openLedger } from ${JSON.stringify(path.resolve("src/embedded/ledger.ts"))};
      const ledger = await openLedger({ store: openFileStore({ path: ${JSON.stringify(store)} }) });
      await ledger.close();
      console.log("done");
    `;
    const { build } = await import("esbuild");
    const outfile = path.join(path.dirname(store), "run.mjs");
    await build({ stdin: { contents: script, resolveDir: process.cwd(), loader: "ts" }, bundle: true, outfile, platform: "node", format: "esm" });
    const { stdout } = await run(process.execPath, [outfile], { timeout: 20_000 });
    expect(stdout.trim()).toBe("done");
  });
});
