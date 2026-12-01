/**
 * v2.17.0 T038 -- parser qualification (DF-239, DF-242, DF-253).
 *
 * Real web-tree-sitter grammars, a real SQLite graph store, real files on
 * disk and the real HybridRetriever. Covers complex boundaries in the four
 * languages, classes enveloping methods, cross-file edges independent of walk
 * order, full and incremental scans sharing one extractor and keeping incoming
 * edges, a refused missing root, and chunk/result extractor identity.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  RepoScanner,
  WatchedRepoScanner,
  extractSymbols,
  initTreeSitter,
} from "../../../../core/codegraph/scanner/index.js";
import { SqliteGraphStore } from "../../../../core/codegraph/store/index.js";
import { AstChunker } from "../../../../core/memory/chunkers/index.js";
import { HybridRetriever } from "../../../../core/memory/HybridRetriever.js";
import { Bm25Index } from "../../../../core/memory/Bm25Index.js";
import { DenseIndex } from "../../../../core/memory/DenseIndex.js";
import { LocalEmbedder } from "../../../../core/memory/LocalEmbedder.js";
import { mergeIgnorePatterns, parseIgnoreFile } from "../../../../core/storage/NexusIgnore.js";

beforeAll(async () => {
  expect(await initTreeSitter()).toBe(true);
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function tempRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-t038-"));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function openStore(root: string, name = "graph.db"): SqliteGraphStore {
  const store = new SqliteGraphStore({ dbPath: path.join(root, name) });
  cleanups.push(() => {
    try {
      store.close();
    } catch {
      // already closed
    }
  });
  return store;
}

const byName = (symbols: readonly { name: string }[], name: string) => symbols.find((s) => s.name === name);

describe("T038 complex boundaries in all four languages (Tree-sitter)", () => {
  it("python: decorated multi-line method inside a class, nested def", () => {
    const src = [
      "class Repo:",
      "    @property",
      "    def name(",
      "        self,",
      "    ) -> str:",
      "        return self._name",
      "",
      "    def load(self):",
      "        def inner():",
      "            return 1",
      "        return inner()",
      "",
    ].join("\n");
    const r = extractSymbols(src, "python");
    expect(r.extractor).toBe("tree-sitter");
    const cls = byName(r.symbols, "Repo")!;
    const name = byName(r.symbols, "name")!;
    expect(name.lineStart).toBeGreaterThanOrEqual(2);
    expect(name.lineEnd).toBe(6);
    expect(cls.lineStart).toBe(1);
    expect(cls.lineEnd).toBeGreaterThanOrEqual(11);
  });

  it("rust: multi-line fn inside an impl block, generic signature", () => {
    const src = [
      "pub struct Cache<T> { items: Vec<T> }",
      "impl<T: Clone> Cache<T> {",
      "    pub fn get(",
      "        &self,",
      "        index: usize,",
      "    ) -> Option<T> {",
      "        self.items.get(index).cloned()",
      "    }",
      "}",
      "",
    ].join("\n");
    const r = extractSymbols(src, "rust");
    expect(r.extractor).toBe("tree-sitter");
    const get = byName(r.symbols, "get")!;
    expect(get.lineStart).toBe(3);
    expect(get.lineEnd).toBe(8);
    expect(byName(r.symbols, "Cache")).toBeDefined();
  });

  it("go: method with a receiver and a multi-line parameter list", () => {
    const src = [
      "package store",
      "",
      "type Store struct{}",
      "",
      "func (s *Store) Put(",
      "\tkey string,",
      "\tvalue []byte,",
      ") error {",
      "\treturn validate(key)",
      "}",
      "",
    ].join("\n");
    const r = extractSymbols(src, "go");
    expect(r.extractor).toBe("tree-sitter");
    const put = byName(r.symbols, "Put")!;
    expect(put.lineStart).toBe(5);
    expect(put.lineEnd).toBe(10);
    // Plain calls become edges; member calls such as s.flush() are a recorded limitation.
    expect(r.calls.some((c) => c.calleeName === "validate" && c.line === 9)).toBe(true);
  });

  it("typescript: getter, property arrow and computed member inside a class envelope", () => {
    const src = [
      "export class Panel {",
      "  get title(): string {",
      "    return 'x';",
      "  }",
      "  readonly onClick = () => {",
      "    this.render();",
      "  };",
      "  ['dispose']() {",
      "    return null;",
      "  }",
      "  render() {}",
      "}",
      "",
    ].join("\n");
    const r = extractSymbols(src, "typescript");
    expect(r.extractor).toBe("tree-sitter");
    const panel = byName(r.symbols, "Panel")!;
    for (const name of ["title", "render"]) {
      const m = byName(r.symbols, name)!;
      expect(m, name).toBeDefined();
      // Classes envelop their methods.
      expect(panel.lineStart).toBeLessThanOrEqual(m.lineStart);
      expect(panel.lineEnd).toBeGreaterThanOrEqual(m.lineEnd);
    }
  });
});

describe("T038 scans share one extractor and keep edges", () => {
  const FILES = {
    "src/a.ts": "import { helper } from './b';\nexport function useHelper() {\n  return helper();\n}\n",
    "src/b.ts": "export function helper() {\n  return 1;\n}\n",
  };

  function edgeSnapshot(store: SqliteGraphStore): string[] {
    return store
      .findCallersOf("helper")
      .map((r) => `${r.filePath}:${r.symbolName}`)
      .sort();
  }

  it("cross-file edges are identical whichever file is walked first", () => {
    const root = tempRepo(FILES);
    const forward = openStore(root, "forward.db");
    const reverse = openStore(root, "reverse.db");
    const lister = (order: string[]) => ({
      listCandidateFiles: () => order,
      readFile: (abs: string) => fs.readFileSync(abs, "utf8"),
    });
    new RepoScanner({ store: forward, sourceProvider: lister(["src/a.ts", "src/b.ts"]) }).scan(root);
    new RepoScanner({ store: reverse, sourceProvider: lister(["src/b.ts", "src/a.ts"]) }).scan(root);
    expect(edgeSnapshot(forward)).toEqual(["src/a.ts:useHelper"]);
    expect(edgeSnapshot(reverse)).toEqual(edgeSnapshot(forward));
  });

  it("a full rescan keeps edges from an unchanged caller into a changed callee", () => {
    const root = tempRepo(FILES);
    const store = openStore(root);
    const scanner = new RepoScanner({ store });
    const first = scanner.scan(root);
    expect(first.extractors).toEqual({ treeSitter: 2, regex: 0 });
    expect(edgeSnapshot(store)).toEqual(["src/a.ts:useHelper"]);
    // Only b.ts changes; a.ts is skipped as unchanged.
    fs.writeFileSync(path.join(root, "src/b.ts"), "// moved\n\nexport function helper() {\n  return 2;\n}\n");
    const second = scanner.scan(root);
    expect(second.filesIndexed).toBe(1);
    expect(edgeSnapshot(store)).toEqual(["src/a.ts:useHelper"]);
  });

  it("an incremental re-index uses the shared extractor and keeps incoming edges", () => {
    const root = tempRepo(FILES);
    const store = openStore(root);
    const scanner = new RepoScanner({ store });
    scanner.scan(root);
    const watched = new WatchedRepoScanner({ store, rootPath: root, scanner });
    fs.writeFileSync(path.join(root, "src/b.ts"), "export function helper() {\n  return 3;\n}\n\nexport function extra() {}\n");
    const summary = watched.reindex([{ path: "src/b.ts", kind: "modified" }]);
    expect(summary.filesReindexed).toBe(1);
    expect(summary.extractors).toEqual({ treeSitter: 1, regex: 0 });
    expect(summary.edgesUpserted).toBeGreaterThan(0);
    expect(edgeSnapshot(store)).toEqual(["src/a.ts:useHelper"]);
    // The delta result equals a fresh full scan of the same tree.
    const fresh = openStore(root, "fresh.db");
    new RepoScanner({ store: fresh }).scan(root);
    const symbolsOf = (s: SqliteGraphStore) =>
      s.listFiles().flatMap((f) => s.listSymbolsForFile(f.id).map((x) => `${f.path}:${x.name}@${x.lineStart}-${x.lineEnd}`)).sort();
    expect(symbolsOf(store)).toEqual(symbolsOf(fresh));
    expect(edgeSnapshot(fresh)).toEqual(edgeSnapshot(store));
  });

  it("refuses a missing scan root before touching the graph", () => {
    const root = tempRepo(FILES);
    const store = openStore(root);
    new RepoScanner({ store }).scan(root);
    const before = store.listFiles().map((f) => f.path).sort();
    expect(() => new RepoScanner({ store }).scan(path.join(root, "does-not-exist"))).toThrow(
      /^codegraph-scan-root-missing: .*the graph was not changed/,
    );
    expect(store.listFiles().map((f) => f.path).sort()).toEqual(before);
  });
});

describe("T038 chunks and live ingest", () => {
  it("AST chunks name the parser; other languages use size chunks with no extractor", () => {
    const chunker = new AstChunker();
    const ast = chunker.chunk({
      filePath: "src/svc.py",
      content: "class Svc:\n    def run(self):\n        return 1\n\n    def stop(self):\n        return 0\n",
    });
    expect(ast.length).toBeGreaterThan(0);
    expect(ast.every((c) => c.origin === "ast" && c.extractor === "tree-sitter")).toBe(true);
    // The class chunk envelops its methods, so methods are not separate chunks.
    expect(ast.map((c) => c.symbolName)).toEqual(["Svc"]);
    const size = chunker.chunk({ filePath: "notes/readme.md", content: "# Notes\n\nplain text\n" });
    expect(size.every((c) => c.origin === "size-fallback" && c.extractor === null)).toBe(true);
  });

  it("live retriever ingest obeys .nexusignore and indexes parser chunks", async () => {
    const root = tempRepo({
      ".nexusignore": "generated/\n",
      "src/keep.ts": "export function keepThis() {\n  return 'needle-alpha';\n}\n",
      "generated/skip.ts": "export function skipThis() {\n  return 'needle-alpha';\n}\n",
    });
    const retriever = new HybridRetriever({
      embedder: new LocalEmbedder({ forceFallback: true }),
      bm25: new Bm25Index(),
      dense: new DenseIndex(),
      entryProvider: () => undefined,
    });
    retriever.setIgnorePatterns(
      mergeIgnorePatterns(parseIgnoreFile(fs.readFileSync(path.join(root, ".nexusignore"), "utf8"))),
    );
    const kept = await retriever.ingestFile({ filePath: "src/keep.ts", content: fs.readFileSync(path.join(root, "src/keep.ts"), "utf8") });
    const skipped = await retriever.ingestFile({ filePath: "generated/skip.ts", content: fs.readFileSync(path.join(root, "generated/skip.ts"), "utf8") });
    expect(kept.usedAstPath).toBe(true);
    expect(kept.chunks.map((c) => [c.symbolName, c.extractor])).toEqual([["keepThis", "tree-sitter"]]);
    expect(skipped.chunks).toEqual([]);
    expect(retriever.isReady).toBe(true);
  });
});
