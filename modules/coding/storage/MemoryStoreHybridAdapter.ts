import { Bm25Index } from "../../../core/memory/Bm25Index.js";
import { DenseIndex } from "../../../core/memory/DenseIndex.js";
import { HybridRetriever, substringFallback } from "../../../core/memory/HybridRetriever.js";
import { DEFAULT_HYBRID_MIN_CORPUS, type MemoryHit } from "../../../core/memory/MemoryHub.js";
import { LocalEmbedder, type Embedder } from "../../../core/memory/LocalEmbedder.js";
import { normalizeMemoryScopeId, visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import type { MemoryStore } from "./MemoryStore.js";
import type { CompressionSearchShard } from "./MemoryCompressionStore.js";
import type { MemoryEntry, MemorySearchResult } from "./MemoryStore.types.js";
import type { EmbeddingClient } from "./EmbeddingClient.js";
import { normalizeMemoryProvenance } from "./MemoryShared.types.js";
import { warmRebuild as rebuildIndexes, type WarmRebuildResult } from "../../../core/memory/WarmRebuildWorker.js";
import type { HookBus } from "../../../core/lifecycle/HookBus.js";
import { recallTerms } from "../../../core/storage/embeddingUtils.js";

/** Preserve the configured model; learn its checked vector width on first use. */
export function configuredMemoryEmbedder(client: Pick<EmbeddingClient, "embedRequired">): Embedder {
  let dimension = 0;
  const port: Embedder = {
    get dim() { return dimension; },
    backend: "configured",
    async embed(text) {
      const vector = Float32Array.from(await client.embedRequired(text));
      if (!dimension) dimension = vector.length;
      if (vector.length !== dimension) throw new Error("Configured memory embedding dimensions changed. Restart the local app and retry.");
      return vector;
    },
    embedBatch: texts => Promise.all(texts.map(text => port.embed(text))),
  };
  return port;
}

export interface PersistentSemanticSearch {
  search(query: string, limit?: number, scope?: MemoryScopeQuery): Promise<MemorySearchResult[]>;
  retrieve(query: string, tokenBudget: number, scope?: MemoryScopeQuery): Promise<string>;
}

interface SearchView {
  readonly key: string;
  readonly revision: string;
  readonly entries: ReadonlyMap<string, MemoryEntry>;
  readonly hits: readonly MemoryHit[];
  readonly hybrid: HybridRetriever | null;
  readonly denseReady: boolean;
  /** Keyword index over every visible row when the corpus is below the hybrid threshold. */
  readonly bm25: Bm25Index;
}

/**
 * v2.17.0 T112 (DF-301): below the hybrid threshold (the case for every new
 * profile) recall ranked rows by substring of the WHOLE question, so "What
 * database does this project use?" never matched a stored fact. Rank by BM25
 * over the question's meaningful words instead; the substring test remains only
 * when no term matches (for example a quoted identifier with punctuation).
 */
function keywordFallback(view: SearchView, query: string, limit: number): MemoryHit[] {
  const terms = recallTerms(query);
  const ranked = terms.length ? [...view.bm25.search(terms.join(" "), limit)].sort((a, b) => b[1] - a[1]).slice(0, limit) : [];
  if (ranked.length === 0) return substringFallback(query, view.hits, limit);
  const byId = new Map(view.hits.map((hit) => [hit.id, hit]));
  return ranked.flatMap(([id, score]) => {
    const hit = byId.get(id);
    return hit ? [{ ...hit, score }] : [];
  });
}

interface RebuildOptions { readonly signal?: AbortSignal; readonly hookBus?: HookBus; readonly forceDense?: boolean }

/** Rebuildable indexes over canonical committed rows; never a second memory owner. */
export class MemoryStoreHybridAdapter implements PersistentSemanticSearch {
  private readonly views = new Map<string, SearchView>();
  private readonly pending = new Map<string, Promise<SearchView>>();
  readonly initialized: Promise<void>;
  private readonly embedder: Embedder;
  private readonly defaultScope: MemoryScopeQuery;
  readonly minCorpus: number;
  get maintenanceEmbedder(): Embedder { return this.embedder; }

  constructor(private readonly store: MemoryStore, options: { embedder?: Embedder; minCorpus?: number } = {}) {
    this.minCorpus = options.minCorpus ?? DEFAULT_HYBRID_MIN_CORPUS;
    if (!Number.isSafeInteger(this.minCorpus) || this.minCorpus < 0) throw new TypeError("Memory hybridMinCorpus must be a nonnegative integer.");
    this.embedder = options.embedder ?? new LocalEmbedder({ localOnly: true });
    this.defaultScope = store.getSearchScope();
    if (!Number.isSafeInteger(this.embedder.dim) || (this.embedder.dim < 1 && !(this.embedder.backend === "configured" && this.embedder.dim === 0))) throw new TypeError("Memory embedding dimensions are invalid.");
    this.initialized = this.current(this.defaultScope).then(() => undefined);
    // Startup failure is retained by this promise and exposed by every live query.
    void this.initialized.catch(() => undefined);
  }

  async search(query: string, limit = 10, scope: MemoryScopeQuery = this.defaultScope): Promise<MemorySearchResult[]> {
    if (typeof query !== "string" || query.length > 32_768) throw new TypeError("Memory search query is invalid.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("Memory search limit must be from 1 to 100.");
    scope = { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
    if (!query.trim()) return [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const view = await this.current(scope);
      const hits = view.hybrid ? await view.hybrid.retrieve(query, { ...scope, limit }) : keywordFallback(view, query, limit);
      if (this.store.readSearchRevision(scope) !== view.revision) continue;
      const owners = [...new Set(hits.map(hit => {
        const entry = view.entries.get(hit.id);
        if (!entry) throw new Error("Memory search index returned an unowned row.");
        return entry.id;
      }))];
      if (!this.store.recordSearchAccess(owners, scope, view.revision)) continue;
      const unique = new Map<string, MemorySearchResult>();
      for (const hit of hits) {
        const entry = view.entries.get(hit.id)!;
        const result: MemorySearchResult = { entry, score: hit.score, matchSource: view.hybrid ? "hybrid" : "keyword", reason: [hit.id === entry.id ? (view.hybrid ? "BM25+dense RRF over committed memory rows" : "Substring fallback below " + this.minCorpus + " visible rows") : "Matched committed compression source shard; aggregate owner " + entry.id] };
        if (!unique.has(entry.id) || unique.get(entry.id)!.score < result.score) unique.set(entry.id, result);
      }
      return [...unique.values()];
    }
    throw new Error("Memory changed during search; retry against the current revision.");
  }

  async retrieve(query: string, tokenBudget: number, scope?: MemoryScopeQuery): Promise<string> {
    if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new TypeError("Memory token budget is invalid.");
    const rows = await this.search(query, 20, scope);
    const lines: string[] = [];
    let used = 6;
    for (const row of rows) {
      const source = row.entry.provenance?.source ?? "legacy";
      const confidence = row.entry.provenance?.confidence ?? "unknown";
      const line = `- [${row.entry.type}; source: ${source}; confidence: ${confidence}; corroborations: ${row.entry.corroborationCount}] ${row.entry.content}`;
      used += Math.ceil(line.length / 4);
      if (used > tokenBudget) break;
      lines.push(line);
    }
    return lines.length ? `## Recalled Memories\n\n${lines.join("\n")}` : "";
  }

  async warmRebuild(scope: MemoryScopeQuery, options: RebuildOptions = {}): Promise<WarmRebuildResult> {
    const startedAt = Date.now(), snapshot = this.store.readSearchSnapshot(scope), key = this.fingerprint(snapshot);
    const alreadyReady = this.views.get(key)?.denseReady === true;
    const view = await this.current(scope, { ...options, forceDense: true });
    if (options.signal?.aborted) throw new Error("Memory rebuild cancelled");
    if (this.store.readSearchRevision(scope) !== view.revision) throw new Error("Memory changed during rebuild; retry against the current revision");
    return { indexed: alreadyReady ? 0 : view.entries.size, skipped: alreadyReady, fingerprint: view.key, elapsedMs: Date.now() - startedAt };
  }

  private fingerprint(snapshot: { revision: string; entries: readonly MemoryEntry[]; shards?: readonly CompressionSearchShard[] }): string {
    // Canonical revisions detect content updates even when the row count is unchanged.
    return JSON.stringify([snapshot.entries.length, snapshot.shards?.length ?? 0, snapshot.revision]);
  }

  private async current(scope: MemoryScopeQuery, options: RebuildOptions = {}): Promise<SearchView> {
    const snapshot = this.store.readSearchSnapshot(scope);
    const key = this.fingerprint(snapshot), cached = this.views.get(key);
    if (cached && (!options.forceDense || cached.denseReady)) {
      this.views.delete(key); this.views.set(key, cached); return cached;
    }
    // A foreground query must not inherit cancellation of an idle rebuild.
    const pendingKey = `${options.signal ? "background" : "foreground"}:${options.forceDense ? "dense" : "policy"}:${key}`;
    const pending = this.pending.get(pendingKey);
    if (pending) return pending;
    const promise = this.build(key, snapshot.entries, snapshot.revision, scope, options, snapshot.shards).then(view => {
      if (!options.signal?.aborted && this.store.readSearchRevision(scope) === snapshot.revision &&
        (!this.views.get(key)?.denseReady || view.denseReady)) {
        this.views.delete(key); this.views.set(key, view);
        while (this.views.size > 4) { const oldest = this.views.keys().next().value; if (oldest !== undefined) this.views.delete(oldest); }
      }
      return view;
    });
    this.pending.set(pendingKey, promise);
    try { return await promise; } finally { if (this.pending.get(pendingKey) === promise) this.pending.delete(pendingKey); }
  }

  private async build(key: string, rows: readonly MemoryEntry[], revision: string, scope: MemoryScopeQuery, options: RebuildOptions, shards: readonly CompressionSearchShard[]): Promise<SearchView> {
    const entries = new Map<string, MemoryEntry>();
    const hits: MemoryHit[] = [];
    const bm25 = new Bm25Index();
    let dense: DenseIndex | null = null;
    const useHybrid = rows.length >= this.minCorpus && rows.length > 0;
    const needsVectors = rows.length > 0 && (useHybrid || options.forceDense === true);
    for (const row of rows) {
      if (!row.id || typeof row.content !== "string" || !Number.isFinite(row.createdAt)) throw new TypeError("Invalid persisted memory search row.");
      normalizeMemoryScopeId(row.scopeId);
      if (row.provenance) normalizeMemoryProvenance(row.provenance);
      entries.set(row.id, row);
      hits.push({ id: row.id, layer: "semantic", content: row.content, scopeId: row.scopeId, provenance: row.lifecycleProvenance, score: 1, capturedAt: new Date(row.createdAt).toISOString() });
      if (!needsVectors) bm25.add(row.id, row.content);
    }
    if (needsVectors) {
      if (this.fingerprint(this.store.readSearchSnapshot(scope)) !== key) throw new Error("Memory changed during rebuild; retry against the current revision");
      await rebuildIndexes({ loadAll: async () => rows.map(row => ({ entryId: row.id, text: row.content })),
        fingerprint: async () => this.fingerprint(this.store.readSearchSnapshot(scope)) }, this.embedder, bm25,
      { clear: () => { dense = null; }, add: (id, vector) => { dense ??= new DenseIndex({ dim: vector.length }); dense.add(id, vector); } },
      { requireDense: true, batchSize: 32, signal: options.signal, hookBus: options.hookBus });
    }
    for (const shard of shards) {
      const parent = entries.get(shard.observationId);
      if (!parent || parent.scopeId !== shard.scopeId) throw new Error("Compression shard has no visible aggregate owner.");
      entries.set(shard.id, { ...parent, content: parent.content + "\n\n## Matched compression source shard\n" + shard.content });
      hits.push({ id: shard.id, layer: "semantic", content: shard.content, scopeId: shard.scopeId, provenance: parent.lifecycleProvenance, score: 1, capturedAt: new Date(parent.createdAt).toISOString() });
      bm25.add(shard.id, shard.content);
      if (needsVectors) {
        if (shard.embedding.length !== this.embedder.dim) throw new Error("Stored compression vectors do not match the configured embedder; recompress with the current model before retrieval.");
        dense ??= new DenseIndex({ dim: shard.embedding.length });
        dense.add(shard.id, shard.embedding);
      }
    }
    const byId = new Map(hits.map(hit => [hit.id, hit]));
    const hybrid = useHybrid && dense ? new HybridRetriever({ embedder: this.embedder, bm25, dense, requireDense: true, entryProvider: id => byId.get(id) }) : null;
    return { key, revision, entries, hits, hybrid, denseReady: rows.length === 0 || dense !== null, bm25 };
  }
}
