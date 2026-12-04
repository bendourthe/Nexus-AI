/**
 * v2.17.0 T042 (DF-250, DF-252, DF-254) -- real repository, real native
 * `fs.watch` (recursive), real SQLite graph store, real RepoScanner and
 * WatchedRepoScanner. Nothing is injected.
 *
 *  - The full scan and the watched rescan omit the same ignored files
 *    (defaults, .gitignore, .nexusignore, extras, negation, wildcards).
 *  - Native watching is recursive, debounced to one batch about two seconds
 *    after the last event, deduplicated per path, and silent after stop().
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteGraphStore } from "../../../core/codegraph/store/index.js";
import { RepoScanner, WatchedRepoScanner } from "../../../core/codegraph/scanner/index.js";
import { FileWatcher, type FileChange } from "../../../core/storage/FileWatcher.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const stores: SqliteGraphStore[] = [];
const watchers: { stop(): void }[] = [];

afterEach(() => {
  for (const w of watchers.splice(0)) w.stop();
  for (const s of stores.splice(0)) s.close?.();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function put(root: string, rel: string, body = "export function f() { return 1; }\n"): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function repo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ignores-")));
  roots.push(root);
  fs.writeFileSync(path.join(root, ".gitignore"), "generated/\n*.gen.ts\n!keep.gen.ts\n/build-*\ndocs/**/draft.ts\n");
  fs.writeFileSync(path.join(root, ".nexusignore"), "scratch?.ts\n");
  for (const rel of [
    "src/a.ts", "src/keep.gen.ts", "docs/a/real.ts",
    "generated/x.ts", "src/y.gen.ts", "build-cache/z.ts", "docs/a/b/draft.ts", "scratch1.ts",
    "target/t.ts", ".nexus/n.ts", "node_modules/m/index.ts", "vendor-extra/v.ts",
  ]) {
    put(root, rel);
  }
  return root;
}

const EXPECTED = ["docs/a/real.ts", "src/a.ts", "src/keep.gen.ts"];

function graphFiles(store: SqliteGraphStore): string[] {
  return store.listFiles().map((f) => f.path.replace(/\\/g, "/")).sort();
}

function newStore(root: string, name: string): SqliteGraphStore {
  const store = new SqliteGraphStore({ dbPath: path.join(os.tmpdir(), `${path.basename(root)}-${name}.db`) });
  stores.push(store);
  return store;
}

describe("shared ignores: full scan and watched rescan", () => {
  it("the full scan omits every ignored file and keeps negated ones", () => {
    const root = repo();
    const store = newStore(root, "full");
    new RepoScanner({ store, extraExcludes: ["vendor-extra"] }).scan(root);
    expect(graphFiles(store)).toEqual(EXPECTED);
  });

  it("native watched rescans exclude the same files, and a newly ignored file leaves the graph", async () => {
    const root = repo();
    const store = newStore(root, "watched");
    const scanner = new RepoScanner({ store, extraExcludes: ["vendor-extra"] });
    scanner.scan(root);
    const batches: string[][] = [];
    const watched = new WatchedRepoScanner({
      store,
      rootPath: root,
      scanner,
      watcherOptions: { extraExcludes: ["vendor-extra"] },
      onReindex: () => batches.push(graphFiles(store)),
    });
    watched.start();
    watchers.push(watched);
    await sleep(300);

    put(root, "src/new.ts");
    put(root, "generated/new.ts");
    put(root, "src/new.gen.ts");
    put(root, "deep/a/b/c/nested.ts");
    put(root, "vendor-extra/w.ts");
    put(root, "target/u.ts");
    for (let i = 0; i < 50 && batches.length === 0; i += 1) await sleep(100);
    await sleep(2_500);
    expect(graphFiles(store)).toEqual([...EXPECTED, "deep/a/b/c/nested.ts", "src/new.ts"].sort());

    fs.appendFileSync(path.join(root, ".nexusignore"), "src/a.ts\n");
    put(root, "src/a.ts", "export function f() { return 2; }\n");
    for (let i = 0; i < 60 && graphFiles(store).includes("src/a.ts"); i += 1) await sleep(100);
    expect(graphFiles(store)).not.toContain("src/a.ts");

    // Parity: a fresh full scan of the same tree yields the same graph.
    const fresh = newStore(root, "fresh");
    new RepoScanner({ store: fresh, extraExcludes: ["vendor-extra"] }).scan(root);
    expect(graphFiles(fresh)).toEqual(graphFiles(store));
  }, 60_000);
});

describe("native FileWatcher qualification", () => {
  // The documented contract is a fixed window: the batch fires once,
  // debounceMs after the FIRST event of the window, so a stream of writes can
  // never postpone delivery indefinitely.
  it("is recursive, batches a burst into one callback about two seconds after its first event, and dedups by path", async () => {
    const root = repo();
    const fired: { at: number; changes: readonly FileChange[] }[] = [];
    const watcher = new FileWatcher(root);
    watchers.push(watcher);
    watcher.watch((changes) => {
      fired.push({ at: Date.now(), changes });
    });
    await sleep(300);
    const firstWrite = Date.now();
    for (let i = 0; i < 5; i += 1) {
      put(root, "src/burst.ts", `export const v = ${i};\n`);
      await sleep(150);
    }
    put(root, "deep/x/y/z/leaf.ts");
    put(root, "generated/ignored.ts");
    expect(watcher.pendingChanges().map((c) => c.path)).toContain("src/burst.ts");
    for (let i = 0; i < 60 && fired.length === 0; i += 1) await sleep(100);

    expect(fired).toHaveLength(1);
    const delay = fired[0]!.at - firstWrite;
    expect(delay).toBeGreaterThanOrEqual(1_800);
    expect(delay).toBeLessThan(4_000);
    const paths = fired[0]!.changes.map((c) => c.path);
    expect(paths.filter((p) => p === "src/burst.ts")).toHaveLength(1);
    expect(paths).toContain("deep/x/y/z/leaf.ts");
    expect(paths).not.toContain("generated/ignored.ts");
    expect(watcher.pendingChanges()).toHaveLength(0);
  }, 30_000);

  it("is silent after stop()", async () => {
    const root = repo();
    let calls = 0;
    const watcher = new FileWatcher(root, { debounceMs: 300 });
    watcher.watch(() => {
      calls += 1;
    });
    await sleep(200);
    watcher.stop();
    put(root, "src/after-stop.ts");
    await sleep(1_200);
    expect(calls).toBe(0);
    expect(watcher.pendingChanges()).toHaveLength(0);
  }, 15_000);

  it("refuses to start when an ignore file cannot be read", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ignores-bad-")));
    roots.push(root);
    fs.mkdirSync(path.join(root, ".nexusignore"));
    const watcher = new FileWatcher(root);
    expect(() => watcher.watch(() => undefined)).toThrow(/\.nexusignore at .+ cannot be read/);
  });
});
