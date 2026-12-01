/**
 * v2.17.0 T048 (DF-245) -- the production code-ingest composition root.
 *
 * `HybridRetriever.ingestFile()` is the one code-aware ingest API: AST-first
 * chunks with size fallback, ignore-aware, tier-aware (Standard embeds at
 * ingest, Pruned stores text). Until now nothing in the product called it.
 * This root walks a workspace under the shared ignore rules (the same loader
 * the code-graph scanner and file watcher use), routes every file through
 * `ingestFile`, and keeps the index coherent:
 *
 *  - update: a changed file's previous chunks are removed before its new ones
 *    are added; an unchanged file (same SHA-256) is skipped;
 *  - delete: a removed or newly ignored file's chunks leave both indexes;
 *  - persistence: the chunk map and the dense index are saved to `indexDir`
 *    and reloaded, for either tier.
 *
 * It is started only by an explicit ingest action (the VS Code command and
 * the sidecar `memory.code.ingest` method); nothing indexes a workspace
 * implicitly. Ordinary memory writes are untouched: this index lives in its
 * own folder.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CODEGRAPH_IGNORE_DEFAULTS } from "../codegraph/scanner/RepoScanner.js";
import { isIgnoredDirectory, loadIgnoreSet, matchesIgnore, type IgnorePatterns } from "../storage/NexusIgnore.js";
import { nexusHome } from "../storage/paths.js";
import { Bm25Index } from "./Bm25Index.js";
import { DenseIndex } from "./DenseIndex.js";
import { HybridRetriever } from "./HybridRetriever.js";
import type { Embedder } from "./LocalEmbedder.js";
import type { MemoryHit } from "./MemoryHub.js";
import { PrunedDenseIndex } from "./PrunedDenseIndex.js";

export type CodeIngestTier = "standard" | "pruned";

/**
 * The index folder for a workspace and tier, shared by the desktop sidecar
 * and the VS Code extension: `<nexusHome>/memory/code/<root hash>/<tier>`.
 */
export function codeIngestIndexDir(root: string, tier: CodeIngestTier, home: string = nexusHome()): string {
  const key = createHash("sha256").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 16);
  return path.join(home, "memory", "code", key, tier);
}

/** Text files worth chunking; everything else is skipped. */
const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".java", ".cs",
  ".c", ".h", ".cpp", ".hpp", ".rb", ".php", ".swift", ".kt", ".scala", ".sh", ".ps1", ".md", ".json", ".yaml", ".yml", ".toml",
]);
export const CODE_INGEST_MAX_FILE_BYTES = 512 * 1024;

interface StoredChunk {
  readonly id: string;
  readonly text: string;
  readonly origin: string;
}
interface StoredFile {
  readonly sha256: string;
  readonly chunks: readonly StoredChunk[];
}
interface StoredManifest {
  readonly schemaVersion: 1;
  readonly tier: CodeIngestTier;
  readonly root: string;
  readonly files: Record<string, StoredFile>;
}

export interface CodeIngestOptions {
  readonly root: string;
  readonly indexDir: string;
  readonly tier: CodeIngestTier;
  readonly embedder: Embedder;
  readonly extraExcludes?: readonly string[];
}

export interface CodeIngestReport {
  readonly tier: CodeIngestTier;
  readonly filesIngested: number;
  readonly filesUnchanged: number;
  readonly filesRemoved: number;
  readonly chunksAdded: number;
  readonly astChunks: number;
  readonly sizeChunks: number;
  readonly indexedFiles: number;
  readonly indexedChunks: number;
}

export class WorkspaceCodeIngest {
  private readonly _root: string;
  private readonly _bm25 = new Bm25Index();
  private _dense: DenseIndex | PrunedDenseIndex;
  private _retriever!: HybridRetriever;
  private _files = new Map<string, StoredFile>();
  private _chunkText = new Map<string, string>();
  private _ignore: IgnorePatterns;

  private constructor(private readonly _opts: CodeIngestOptions) {
    this._root = path.resolve(_opts.root);
    this._ignore = loadIgnoreSet(this._root, { defaults: CODEGRAPH_IGNORE_DEFAULTS, extraExcludes: _opts.extraExcludes ?? [] });
    this._dense = _opts.tier === "pruned" ? new PrunedDenseIndex(_opts.embedder, { dim: _opts.embedder.dim }) : new DenseIndex({ dim: _opts.embedder.dim });
    this._buildRetriever();
  }

  /** Open (or create) the index for a workspace, reloading a saved one of the same tier. */
  static async open(opts: CodeIngestOptions): Promise<WorkspaceCodeIngest> {
    const ingest = new WorkspaceCodeIngest(opts);
    await ingest._load();
    return ingest;
  }

  private _buildRetriever(): void {
    this._retriever = new HybridRetriever({
      embedder: this._opts.embedder,
      bm25: this._bm25,
      dense: this._dense,
      ignorePatterns: this._ignore,
      entryProvider: (id): MemoryHit | undefined => {
        const content = this._chunkText.get(id);
        return content === undefined ? undefined : { id, layer: "semantic", content, score: 0, source: id.split(":")[0] };
      },
    });
  }

  private _manifestPath(): string {
    return path.join(this._opts.indexDir, "chunks.json");
  }

  private _densePath(): string {
    return path.join(this._opts.indexDir, this._opts.tier === "pruned" ? "pruned.idx" : "dense.idx");
  }

  private async _load(): Promise<void> {
    let manifest: StoredManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(this._manifestPath(), "utf8")) as StoredManifest;
    } catch {
      return;
    }
    if (manifest.schemaVersion !== 1 || manifest.tier !== this._opts.tier || path.resolve(manifest.root) !== this._root) return;
    if (fs.existsSync(this._densePath())) {
      this._dense = this._opts.tier === "pruned"
        ? await PrunedDenseIndex.load(this._densePath(), this._opts.embedder)
        : await DenseIndex.load(this._densePath());
      this._buildRetriever();
    }
    for (const [rel, file] of Object.entries(manifest.files)) {
      this._files.set(rel, file);
      for (const c of file.chunks) {
        this._chunkText.set(c.id, c.text);
        this._bm25.add(c.id, c.text);
      }
    }
  }

  /** Persist the chunk map and the dense index atomically. */
  async save(): Promise<void> {
    fs.mkdirSync(this._opts.indexDir, { recursive: true });
    const manifest: StoredManifest = { schemaVersion: 1, tier: this._opts.tier, root: this._root, files: Object.fromEntries(this._files) };
    const tmp = `${this._manifestPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(manifest));
    await this._dense.save(this._densePath());
    fs.renameSync(tmp, this._manifestPath());
  }

  /** Ingest (or refresh) one repo-relative file. Returns the chunks it added. */
  async ingestPath(rel: string): Promise<{ added: number; ast: number; size: number; unchanged: boolean }> {
    const normalized = rel.replace(/\\/g, "/");
    const abs = path.join(this._root, normalized);
    let content: string;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > CODE_INGEST_MAX_FILE_BYTES) {
        this.removePath(normalized);
        return { added: 0, ast: 0, size: 0, unchanged: false };
      }
      content = fs.readFileSync(abs, "utf8");
    } catch {
      this.removePath(normalized);
      return { added: 0, ast: 0, size: 0, unchanged: false };
    }
    const sha256 = createHash("sha256").update(content).digest("hex");
    if (this._files.get(normalized)?.sha256 === sha256) return { added: 0, ast: 0, size: 0, unchanged: true };
    this.removePath(normalized);
    const result = await this._retriever.ingestFile({ filePath: normalized, content });
    const chunks = result.chunks.map((c) => ({ id: c.id, text: c.content, origin: c.origin }));
    for (const c of chunks) this._chunkText.set(c.id, c.text);
    if (chunks.length > 0) this._files.set(normalized, { sha256, chunks });
    return {
      added: chunks.length,
      ast: chunks.filter((c) => c.origin === "ast").length,
      size: chunks.filter((c) => c.origin !== "ast").length,
      unchanged: false,
    };
  }

  /** Drop a file's chunks from both indexes. */
  removePath(rel: string): boolean {
    const normalized = rel.replace(/\\/g, "/");
    const file = this._files.get(normalized);
    if (!file) return false;
    for (const c of file.chunks) {
      this._bm25.delete(c.id);
      this._dense.delete(c.id);
      this._chunkText.delete(c.id);
    }
    this._files.delete(normalized);
    return true;
  }

  private _walk(): string[] {
    const out: string[] = [];
    const walk = (relDir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(this._root, relDir), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!isIgnoredDirectory(rel, this._ignore)) walk(rel);
        } else if (e.isFile() && CODE_EXTENSIONS.has(path.extname(e.name).toLowerCase()) && !matchesIgnore(rel, this._ignore)) {
          out.push(rel);
        }
      }
    };
    walk("");
    return out.sort();
  }

  /** Full ingest: add new and changed files, drop files that disappeared or became ignored, then save. */
  async ingestWorkspace(): Promise<CodeIngestReport> {
    this._ignore = loadIgnoreSet(this._root, { defaults: CODEGRAPH_IGNORE_DEFAULTS, extraExcludes: this._opts.extraExcludes ?? [] });
    this._buildRetriever();
    const present = this._walk();
    const presentSet = new Set(present);
    let filesRemoved = 0;
    for (const rel of [...this._files.keys()]) {
      if (!presentSet.has(rel) && this.removePath(rel)) filesRemoved += 1;
    }
    let filesIngested = 0;
    let filesUnchanged = 0;
    let chunksAdded = 0;
    let astChunks = 0;
    let sizeChunks = 0;
    for (const rel of present) {
      const r = await this.ingestPath(rel);
      if (r.unchanged) filesUnchanged += 1;
      else if (r.added > 0) filesIngested += 1;
      chunksAdded += r.added;
      astChunks += r.ast;
      sizeChunks += r.size;
    }
    await this.save();
    return { tier: this._opts.tier, filesIngested, filesUnchanged, filesRemoved, chunksAdded, astChunks, sizeChunks, ...this.stats() };
  }

  stats(): { indexedFiles: number; indexedChunks: number } {
    return { indexedFiles: this._files.size, indexedChunks: this._chunkText.size };
  }

  /** Hybrid (BM25 + dense) search over the ingested code chunks. */
  async search(query: string, limit = 5): Promise<MemoryHit[]> {
    return this._retriever.retrieve(query, { limit });
  }

  /** Index sizes, for verification: both indexes must agree with the chunk map. */
  indexSizes(): { bm25: number; dense: number; chunks: number } {
    return { bm25: this._bm25.size, dense: this._dense.size, chunks: this._chunkText.size };
  }
}
