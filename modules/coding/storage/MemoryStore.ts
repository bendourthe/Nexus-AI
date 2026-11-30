import Database from "better-sqlite3";
import { randomUUID } from "crypto";
import type { Message } from "../chat/types.js";
import { scan as scanForInjection, summarize as summarizeFindings } from "../guardrails/PromptInjectionScanner.js";
import type {
  MemoryEntry,
  MemoryType,
  MemorySearchResult,
  MemoryStats,
} from "./MemoryStore.types.js";
import type { EmbeddingClient } from "./EmbeddingClient.js";
import type { MemoryProvenance, MemoryTTL } from "./MemoryLayers.types.js";
import type { GraphQueryEngine } from "./GraphQueryEngine.js";
import { secureDbPermissions } from "./dbPermissions.js";
import { getLogger } from "../utils/logger.js";
import { formatForLog } from "../utils/errors.js";
import type { LifecycleProvenance } from "../../../core/memory/types.js";
import {
  parseProvenance,
  serializeProvenance,
} from "../../../core/memory/types.js";
import type { ScopeId } from "../../../core/memory/MemoryHub.js";
import { memoryScopePredicate, normalizeMemoryScopeId, visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import { normalizeMemoryProvenance, parseMemoryProvenance } from "./MemoryShared.types.js";
import { MemoryScopeState, auditIntentsFromRows, type MemoryScopeVersion, type MemoryAuditIntent } from "./MemoryScopeState.js";
import { MemoryCompressionStore, type CompressionSearchShard } from "./MemoryCompressionStore.js";
import { MemoryMaintenanceStore } from "./MemoryMaintenanceStore.js";
import { redactSecrets } from "../../../core/observability/redactSecrets.js";
import { MemoryTransferStore, type MemoryTransferPreview } from "./MemoryTransferStore.js";
import type { MemoryTransferBundle } from "../../../core/memory/MemoryTransfer.js";
import type { MemoryAuditFilter, MemoryAuditRow } from "../../../core/memory/MemoryAuditLog.js";
import {
  cosineSimilarity,
  deserializeEmbedding,
  serializeEmbedding,
  recallFtsQuery,
} from "../../../core/storage/embeddingUtils.js";
import { createFtsTableAndTriggers } from "../../../core/storage/sqliteFts.js";
import { snapshotBeforeMigration } from "../../../core/storage/preMigrationSnapshot.js";
import { MemoryHnswIndex } from "./MemoryHnswIndex.js";
import {
  HybridRanker,
  type FusionMethod,
  type LexicalCandidate,
  type VectorCandidate,
} from "./HybridRanker.js";

/**
 * v0.7.0 Phase 7 -- options for activating the optional HNSW vector index.
 * When omitted (or hnswlib-node fails to load) the store falls back to the
 * existing FTS5-pre-filtered linear cosine scan.
 */
export interface MemoryStoreOptions {
  readonly scopeId?: ScopeId;
  readonly visibleScopes?: readonly ScopeId[];
  readonly hnswThreshold?: number;
  readonly hnswIndexPath?: string;
  readonly hnswDimensions?: number;
  readonly hnswMaxElements?: number;
}

const CHARS_PER_TOKEN = 4;

/**
 * Schema version persisted via PRAGMA user_version. Bump when the memories
 * table layout changes; the constructor runs the migration block to bring
 * an older DB up to the current version. Idempotent.
 *
 * Version 3 (v1.1.0 Phase 4.1): adds `provenance TEXT NULL` (lifecycle
 * write context JSON) and `scope_id TEXT NULL` (folder-scope tag).
 * Version 4 persists the separate source/confidence assertion as JSON.
 * Version 5 persists semantic supersession and its resolution history.
 */
const MEMORY_SCHEMA_VERSION = 5;

function memoryLiveScopePredicate(column: "scope_id" | "m.scope_id", scope: MemoryScopeQuery): ReturnType<typeof memoryScopePredicate> {
  const filter = memoryScopePredicate(column, scope);
  const prefix = column === "m.scope_id" ? "m." : "";
  return { ...filter, sql: `((${filter.sql}) AND ${prefix}superseded_by IS NULL)` };
}

/** All valid memory type values, used for stats initialization. */
const MEMORY_TYPES: readonly MemoryType[] = [
  "decision",
  "fact",
  "preference",
  "file_pattern",
  "error_resolution",
];

/**
 * Persistent cross-session memory backed by SQLite with FTS5 keyword search
 * and optional Ollama-generated embeddings for semantic search.
 */
/**
 * Candidate pool size for FTS5-pre-filtered semantic search. The embedding
 * cosine scorer only runs over this many rows, bounding latency at O(N).
 */
const SEMANTIC_CANDIDATE_LIMIT = 200;

export class MemoryStore {
  private readonly _db: Database.Database;
  private readonly _embedder: EmbeddingClient | null;
  /** True when this instance opened its own Database and must close it. */
  private readonly _ownsDb: boolean;
  private readonly _scopeState: MemoryScopeState;
  readonly maintenance: MemoryMaintenanceStore;
  readonly compression: MemoryCompressionStore;
  private readonly _defaultScope: MemoryScopeQuery;
  private _observedRevision = -1;
  private _graphEngine: GraphQueryEngine | null = null;
  /** id -> deserialized Float32 vector. Invalidated on save/delete/prune/clear. */
  private readonly _embeddingCache = new Map<string, Float32Array>();
  /** v0.7.0 Phase 7 -- optional HNSW index. Null when disabled or load failed. */
  private _hnswIndex: MemoryHnswIndex | null = null;
  private readonly _hnswOptions: MemoryStoreOptions;
  /** Cached count for HNSW activation threshold; cleared on mutating writes. */
  private _cachedCount: number | null = null;

  /**
   * Construct a MemoryStore backed either by a path (self-opens and owns the
   * connection) or an existing Database (caller owns the connection -- used
   * by MemorySubsystem for connection sharing, see finding #65).
   */
  constructor(
    dbOrPath: string | Database.Database,
    embedder?: EmbeddingClient | null,
    options?: MemoryStoreOptions,
  ) {
    this._defaultScope = { scopeId: normalizeMemoryScopeId(options?.scopeId), visibleScopes: visibleMemoryScopes(options) };
    if (typeof dbOrPath === "string") {
      this._db = new Database(dbOrPath);
      secureDbPermissions(dbOrPath);
      this._db.pragma("journal_mode = WAL");
      this._ownsDb = true;
    } else {
      this._db = dbOrPath;
      this._ownsDb = false;
    }
    this._embedder = embedder ?? null;
    this._hnswOptions = options ?? {};
    try {
      const version = this._db.pragma("user_version", { simple: true }) as number;
      if (version > MEMORY_SCHEMA_VERSION) throw new Error("Unsupported memory schema version " + version + ". Use a compatible build; existing data was preserved.");
      MemoryMaintenanceStore.assertSupported(this._db);
      if (this._ownsDb) snapshotBeforeMigration(this._db, MEMORY_SCHEMA_VERSION);
      const initialized = this._db.transaction(() => {
        this._initSchema();
        const scopeState = new MemoryScopeState(this._db);
        return { scopeState, maintenance: new MemoryMaintenanceStore(this._db, scopeState), compression: new MemoryCompressionStore(this._db, scopeState) };
      }).immediate();
      this._scopeState = initialized.scopeState;
      this.maintenance = initialized.maintenance;
      this.compression = initialized.compression;
    } catch (error) {
      if (this._ownsDb) this._db.close();
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Schema
  // ---------------------------------------------------------------------------

  private _initSchema(): void {
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        session_id TEXT,
        content TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('decision','fact','preference','file_pattern','error_resolution')),
        embedding BLOB,
        created_at INTEGER NOT NULL,
        accessed_at INTEGER NOT NULL,
        access_count INTEGER DEFAULT 0,
        relevance_decay REAL DEFAULT 1.0,
        corroboration_count INTEGER NOT NULL DEFAULT 1,
        provenance TEXT NULL,
        scope_id TEXT NULL,
        source_provenance TEXT NULL
      );
    `);

    this._runMigrations();

    // v1.1.0 Phase 4.1: scope_id helper index for the folder-aware filter.
    this._db.exec(
      `CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_id);`,
    );

    createFtsTableAndTriggers(this._db, {
      ftsTable: "memories_fts",
      contentTable: "memories",
      columns: ["content"],
    });
  }

  /**
   * Apply schema migrations idempotently. Older DBs created before
   * `corroboration_count` was introduced are upgraded in place; freshly
   * created tables already have the column and the ADD COLUMN is skipped.
   */
  private _runMigrations(): void {
    const currentVersion = this._db.pragma("user_version", {
      simple: true,
    }) as number;

    if (currentVersion >= MEMORY_SCHEMA_VERSION) return;

    this._db.transaction(() => {

    // v0.5.0 Phase 7: add corroboration_count for the N-corroboration rule.
    if (currentVersion < 2) {
      const cols = this._db
        .prepare(`PRAGMA table_info(memories)`)
        .all() as Array<{ name: string }>;
      const hasCorroboration = cols.some((c) => c.name === "corroboration_count");
      if (!hasCorroboration) {
        this._db.exec(
          `ALTER TABLE memories ADD COLUMN corroboration_count INTEGER NOT NULL DEFAULT 1`,
        );
      }
      this._db.exec(
        `UPDATE memories SET corroboration_count = 1
         WHERE corroboration_count IS NULL OR corroboration_count = 0`,
      );
    }

    // v1.1.0 Phase 4.1: add provenance + scope_id columns (NULL backfill).
    if (currentVersion < 3) {
      const cols = this._db
        .prepare(`PRAGMA table_info(memories)`)
        .all() as Array<{ name: string }>;
      const hasProvenance = cols.some((c) => c.name === "provenance");
      const hasScopeId = cols.some((c) => c.name === "scope_id");
      if (!hasProvenance) {
        this._db.exec(`ALTER TABLE memories ADD COLUMN provenance TEXT NULL`);
      }
      if (!hasScopeId) {
        this._db.exec(`ALTER TABLE memories ADD COLUMN scope_id TEXT NULL`);
      }
    }

    if (currentVersion < 4) {
      const columns = this._db.prepare("PRAGMA table_info(memories)").all() as { name: string }[];
      if (!columns.some(column => column.name === "source_provenance")) {
        this._db.exec("ALTER TABLE memories ADD COLUMN source_provenance TEXT NULL");
      }
    }
    if (currentVersion < 5) {
      const columns = this._db.prepare("PRAGMA table_info(memories)").all().map(value => {
        if (!value || typeof value !== "object" || !("name" in value) || typeof value.name !== "string") throw new Error("Memory schema columns are invalid");
        return value.name;
      });
      if (!columns.includes("superseded_by")) this._db.exec("ALTER TABLE memories ADD COLUMN superseded_by TEXT NULL");
      if (!columns.includes("memory_resolution_log")) this._db.exec("ALTER TABLE memories ADD COLUMN memory_resolution_log TEXT NOT NULL DEFAULT '[]'");
    }
    this._db.pragma(`user_version = ${MEMORY_SCHEMA_VERSION}`);
    })();
  }

  /** Inject a graph query engine for graph-augmented retrieval. */
  setGraphEngine(engine: GraphQueryEngine | null): void {
    this._graphEngine = engine;
  }

  // ---------------------------------------------------------------------------
  // Save
  // ---------------------------------------------------------------------------

  /**
   * Save a memory entry. Computes embedding asynchronously if embedder is
   * available.
   *
   * v0.8.0 Phase 2 (item G1): the content is scanned for prompt-injection
   * patterns at the write boundary. Anything that fires throws synchronously
   * so the caller (slash command, sub-agent return path, consolidation job)
   * sees the rejection at the source rather than at next-prompt-build time.
   */
  async save(
    content: string,
    type: MemoryType,
    sessionId?: string,
    options?: {
      readonly provenance?: LifecycleProvenance | null;
      readonly scopeId?: ScopeId;
      readonly sourceProvenance?: MemoryProvenance | null;
      readonly sourceVersion?: MemoryScopeVersion;
    },
  ): Promise<MemoryEntry> {
    if (typeof content !== "string" || !MEMORY_TYPES.includes(type) || (sessionId !== undefined && typeof sessionId !== "string")) throw new TypeError("Invalid semantic memory row.");
    const sourceVersion = options?.sourceVersion ? { ...options.sourceVersion } : undefined;
    if (sourceVersion) this._scopeState.assertVersion(sourceVersion);
    const provenanceJson = serializeProvenance(options?.provenance);
    const scopeId = normalizeMemoryScopeId(options?.scopeId === undefined ? this._defaultScope.scopeId : options.scopeId);
    const sourceProvenance = options?.sourceProvenance == null ? undefined : normalizeMemoryProvenance(options.sourceProvenance);
    const writeVersion = this._scopeState.capture(scopeId, "semantic");
    const scanResult = scanForInjection(content);
    if (!scanResult.ok) {
      throw new Error(
        `MemoryStore.save rejected: prompt-injection patterns detected (${summarizeFindings(scanResult.findings)})`,
      );
    }
    // v1.1.0 Phase 4.4 -- pre-index secret redaction. Every free-text
    // memory write is scrubbed for AWS keys, GitHub PATs, JWTs, SSH/PEM
    // headers, and Slack tokens BEFORE the row hits SQLite.
    const safeContent = redactSecrets(content);
    const id = randomUUID();
    const now = Date.now();

    let embeddingBuf: Buffer | null = null;
    if (this._embedder) {
      const vec = await this._embedder.embed(safeContent);
      if (vec) {
        embeddingBuf = serializeEmbedding(vec);
      }
    }

    const insertResult = this._scopeState.commit(writeVersion, () => {
      if (sourceVersion) this._scopeState.assertVersion(sourceVersion);
      return this._db
      .prepare(
        `INSERT INTO memories (id, session_id, content, type, embedding, created_at, accessed_at, corroboration_count, provenance, scope_id, source_provenance)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId ?? null,
        safeContent,
        type,
        embeddingBuf,
        now,
        now,
        provenanceJson,
        scopeId,
        sourceProvenance ? JSON.stringify(sourceProvenance) : null,
      );
    }, { audit: [{ op: "write", entryId: id, text: safeContent, sessionId: sessionId ?? null, provenance: options?.provenance }] });
    this._invalidateEmbeddingCache(id);
    this._cachedCount = null;

    // v0.7.0 Phase 7: feed the optional HNSW index with the new embedding.
    if (embeddingBuf) {
      this._hnswInsertIfActive(Number(insertResult.lastInsertRowid), embeddingBuf);
    }

    return {
      id,
      sessionId: sessionId ?? null,
      content: safeContent,
      type,
      embedding: embeddingBuf ? deserializeEmbedding(embeddingBuf) : null,
      createdAt: now,
      accessedAt: now,
      accessCount: 0,
      relevanceDecay: 1.0,
      corroborationCount: 1,
      lifecycleProvenance: parseProvenance(provenanceJson),
      scopeId,
      ...(sourceProvenance ? { provenance: sourceProvenance } : {}),
    };
  }

  /**
   * Save a memory entry with full provenance and TTL metadata.
   * Used by the consolidation pipeline for promoted memories.
   */
  async saveWithProvenance(
    content: string,
    type: MemoryType,
    provenance: MemoryProvenance,
    ttl?: MemoryTTL,
    scope?: "global" | "project" | "session",
    sessionId?: string,
    metadata?: { readonly scopeId?: ScopeId; readonly provenance?: LifecycleProvenance | null; readonly sourceVersion?: MemoryScopeVersion },
  ): Promise<MemoryEntry> {
    const entry = await this.save(content, type, sessionId, { ...metadata, sourceProvenance: provenance });
    // Source/lifecycle provenance and folder scope are durable. These legacy
    // TTL/scope-category annotations remain separate from the folder scope id.
    return {
      ...entry,
      ttl,
      scope,
    };
  }

  // ---------------------------------------------------------------------------
  // Keyword search (FTS5)
  // ---------------------------------------------------------------------------

  /** Search memories using FTS5 keyword matching with BM25 ranking. */
  searchKeyword(query: string, limit = 10, scope: MemoryScopeQuery = this._defaultScope): MemorySearchResult[] {
    const filter = memoryLiveScopePredicate("m.scope_id", scope);
    // v2.17.0 T112 (DF-301): recall ORs meaningful words; an AND of every word missed natural questions.
    const sanitized = recallFtsQuery(query);
    if (!sanitized) return [];

    try {
      // Order by FTS rank first, then by corroboration_count DESC so
      // fact-tier rows surface above candidate-tier rows when ranks tie.
      const rows = this._db
        .prepare(
          `SELECT m.*, fts.rank
           FROM memories_fts fts
           JOIN memories m ON m.rowid = fts.rowid
           WHERE memories_fts MATCH ? AND ${filter.sql}
           ORDER BY fts.rank, m.corroboration_count DESC
           LIMIT ?`,
        )
        .all(sanitized, ...filter.params, limit) as MemoryRow[];

      if (rows.length === 0) return [];

      // Update access metadata for returned entries.
      const now = Date.now();
      const update = this._db.prepare(
        "UPDATE memories SET accessed_at = ?, access_count = access_count + 1 WHERE id = ?",
      );
      const updateMany = this._db.transaction((entries: MemoryRow[]) => {
        for (const row of entries) {
          update.run(now, row.id);
          this._auditRead(row);
        }
      });
      updateMany(rows);

      // Normalize BM25 rank to 0..1 (rank is negative; more negative = more relevant).
      const lastRow = rows[rows.length - 1];
      const firstRow = rows[0];
      if (!lastRow || !firstRow) return [];
      const minRank = lastRow.rank;
      const maxRank = firstRow.rank;
      const range = maxRank - minRank || 1;

      return rows.map((r) => ({
        entry: this._rowToEntry(r),
        score: 1 - (r.rank - minRank) / range,
        matchSource: "keyword" as const,
      }));
    } catch (err) {
      getLogger().debug(
        "[MemoryStore] searchKeyword FTS5 query failed:",
        formatForLog(err),
      );
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Semantic search (cosine similarity)
  // ---------------------------------------------------------------------------

  /** Search memories using embedding cosine similarity. Returns empty if embedder unavailable. */
  async searchSemantic(query: string, limit = 10, scope: MemoryScopeQuery = this._defaultScope): Promise<MemorySearchResult[]> {
    const filter = memoryLiveScopePredicate("m.scope_id", scope);
    if (!this._embedder) return [];

    const queryVec = await this._embedder.embed(query);
    if (!queryVec) return [];
    const queryVec32 = Float32Array.from(queryVec);
    this._refreshCommittedRevision();

    // v0.7.0 Phase 7: HNSW path -- when entry count crosses the configured
    // threshold AND hnswlib-node is loadable, use the persistent ANN index
    // instead of the FTS5-pre-filtered linear scan. Falls back automatically
    // when the index returns empty or HNSW yields fewer than `limit` results.
    const hnswResults = this._searchHnsw(queryVec32, limit, filter);
    if (hnswResults && hnswResults.length > 0) {
      return this._finalizeSemanticResults(hnswResults);
    }

    // Pre-filter candidates via FTS5 so we don't scan the full embeddings table.
    // If the query has no FTS tokens (e.g., pure symbols) or the FTS query fails,
    // fall back to a bounded scan of the most recently accessed rows.
    const rows = this._getSemanticCandidates(query, filter);
    if (rows.length === 0) return [];

    const scored = rows
      .map((r) => ({
        row: r,
        similarity: this._cosineSimilarity32(queryVec32, this._getCachedEmbedding(r)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);

    return this._finalizeSemanticResults(
      scored.map((s) => ({ row: s.row, similarity: s.similarity })),
    );
  }

  /**
   * Mark the rows in `scored` as accessed and project them into the public
   * MemorySearchResult shape. Shared by both the HNSW and linear-scan paths.
   */
  private _finalizeSemanticResults(
    scored: Array<{ row: MemoryRow; similarity: number }>,
  ): MemorySearchResult[] {
    if (scored.length === 0) return [];

    const now = Date.now();
    const update = this._db.prepare(
      "UPDATE memories SET accessed_at = ?, access_count = access_count + 1 WHERE id = ?",
    );
    const updateMany = this._db.transaction((entries: MemoryRow[]) => {
      for (const row of entries) {
        update.run(now, row.id);
        this._auditRead(row);
      }
    });
    updateMany(scored.map((s) => s.row));

    return scored.map((s) => ({
      entry: this._rowToEntry(s.row),
      score: Math.max(0, s.similarity),
      matchSource: "semantic" as const,
    }));
  }

  // ---------------------------------------------------------------------------
  // Hybrid scoring (v0.8.0 Phase 4 sub-task 4.6)
  // ---------------------------------------------------------------------------

  /**
   * Hybrid memory retrieval. Fuses keyword (FTS5) and semantic (HNSW or
   * linear-scan) candidate lists via `HybridRanker`. Each returned entry
   * carries a `reason` array explaining provenance ("HNSW rank #1 (cosine
   * 0.83)", "FTS5 rank #2", "Updated 3 minutes ago"). The matchSource is
   * always "hybrid" so consumers can branch on which path produced the
   * ranking.
   *
   * Falls through to an empty list cleanly when neither sub-ranker returns
   * anything. Storage failures remain observable to the caller.
   */
  async searchHybrid(
    query: string,
    limit = 10,
    method: FusionMethod = "rrf",
    scope: MemoryScopeQuery = this._defaultScope,
  ): Promise<MemorySearchResult[]> {
    if (!query) return [];
    scope = { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
    const semanticResults = await this.searchSemantic(query, Math.max(limit, 20), scope);
    const keywordResults = this.searchKeyword(query, Math.max(limit, 20), scope);

    if (keywordResults.length === 0 && semanticResults.length === 0) return [];

    const vectorCandidates: VectorCandidate[] = semanticResults.map((r) => ({
      entry: r.entry,
      similarity: r.score,
      source: "linear-scan",
    }));
    const lexicalCandidates: LexicalCandidate[] = keywordResults.map((r) => ({
      entry: r.entry,
      score: r.score,
    }));

    const ranker = new HybridRanker({ method, limit });
    const ranked = ranker.rank(vectorCandidates, lexicalCandidates);
    return ranked.map((r) => ({
      entry: r.entry,
      score: r.score,
      matchSource: "hybrid" as const,
      reason: r.reason,
    }));
  }

  // ---------------------------------------------------------------------------
  // Unified retrieval
  // ---------------------------------------------------------------------------

  /**
   * v0.9.0 Phase 2.2 (from v0.8.0 known-gaps 10.O.M) -- formatted hybrid
   * retrieval surface.
   *
   * Wraps `searchHybrid` so callers (UnifiedMemoryRetriever, PromptBuilder
   * via UnifiedMemoryRetriever.retrieve) get a budget-packed memory-context
   * string. Per-result `reason` arrays from the ranker pass through into
   * the rendered output so the operator can audit why each entry was
   * surfaced.
   */
  async retrieveHybrid(
    query: string,
    tokenBudget: number,
    method: FusionMethod = "rrf",
    scope: MemoryScopeQuery = this._defaultScope,
  ): Promise<string> {
    if (!query) return "";
    const results = await this.searchHybrid(query, 20, method, scope);
    if (results.length === 0 && !this._graphEngine) return "";

    const header = "## Recalled Memories\n\n";
    let usedTokens = header.length / CHARS_PER_TOKEN;
    const lines: string[] = [];
    for (const r of results) {
      const date = new Date(r.entry.createdAt).toLocaleDateString();
      const reasonTail =
        r.reason && r.reason.length > 0 ? ` [${r.reason.join("; ")}]` : "";
      const line = `- [${r.entry.type}] ${r.entry.content} (from ${date})${reasonTail}`;
      const lineTokens = line.length / CHARS_PER_TOKEN;
      if (usedTokens + lineTokens > tokenBudget) break;
      lines.push(line);
      usedTokens += lineTokens;
    }
    let out = lines.length > 0 ? header + lines.join("\n") : "";
    if (this._graphEngine) {
      const graphBudget = Math.floor(tokenBudget * 0.25);
      const graphResult = this._graphEngine.queryContextFor(query, 10, scope);
      const graphContext = this._graphEngine.formatAsContext(graphResult, graphBudget);
      if (graphContext) out = out ? `${out}\n\n${graphContext}` : graphContext;
    }
    return out;
  }

  /**
   * Retrieve memories relevant to a query, packed within a token budget.
   * Returns a formatted string ready for injection into PromptContext.memoryContext.
   *
   * `corroborationThreshold` tiers results into facts (count >= threshold)
   * and candidates (count < threshold). Fact-tier rows are preferred; the
   * candidate tier is only consulted when no fact-tier match is selected.
   * Default is 1, which preserves legacy behavior (every row is a fact).
   */
  async retrieve(
    query: string,
    tokenBudget: number,
    corroborationThreshold = 1,
    scope: MemoryScopeQuery = this._defaultScope,
  ): Promise<string> {
    if (!query) return "";

    scope = { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
    const semanticResults = await this.searchSemantic(query, 20, scope);
    const keywordResults = this.searchKeyword(query, 20, scope);

    if (keywordResults.length === 0 && semanticResults.length === 0 && !this._graphEngine) {
      return "";
    }

    // Merge keyword + semantic into a single array, tracking seen ids via an
    // index map so we can blend scores for entries that matched both paths.
    // Avoids the previous Map<id, result> + `[...values()]` spread
    // (finding #70): one dense array, one small lookup Map, no re-allocation.
    const merged: MemorySearchResult[] = keywordResults.slice();
    const indexById = new Map<string, number>();
    for (let i = 0; i < merged.length; i++) {
      const m = merged[i];
      if (m) indexById.set(m.entry.id, i);
    }
    for (const r of semanticResults) {
      const existingIdx = indexById.get(r.entry.id);
      if (existingIdx !== undefined) {
        const existing = merged[existingIdx];
        if (existing) {
          merged[existingIdx] = {
            entry: r.entry,
            score: 0.6 * existing.score + 0.4 * r.score,
            matchSource: "both",
            corroborationTier: existing.corroborationTier,
          };
        }
      } else {
        indexById.set(r.entry.id, merged.length);
        merged.push(r);
      }
    }

    if (merged.length === 0 && !this._graphEngine) return "";

    // Annotate corroboration tier on each result.
    const annotated: MemorySearchResult[] = merged.map((r) => ({
      ...r,
      corroborationTier:
        r.entry.corroborationCount >= corroborationThreshold ? "fact" : "candidate",
    }));

    // Partition: facts always rank above candidates regardless of score; within
    // a tier sort by score descending.
    const facts = annotated.filter((r) => r.corroborationTier === "fact");
    const candidates = annotated.filter((r) => r.corroborationTier === "candidate");
    facts.sort((a, b) => b.score - a.score);
    candidates.sort((a, b) => b.score - a.score);
    // Candidates only fill the budget after every fact has been considered.
    const sorted: MemorySearchResult[] = [...facts, ...candidates];

    // Token-budget packing.
    const header = "## Recalled Memories\n\n";
    let usedTokens = header.length / CHARS_PER_TOKEN;
    const lines: string[] = [];

    for (const r of sorted) {
      const date = new Date(r.entry.createdAt).toLocaleDateString();
      const line = `- [${r.entry.type}] ${r.entry.content} (from ${date})`;
      const lineTokens = line.length / CHARS_PER_TOKEN;
      if (usedTokens + lineTokens > tokenBudget) break;
      lines.push(line);
      usedTokens += lineTokens;
    }

    if (lines.length === 0 && !this._graphEngine) return "";

    let result = lines.length > 0 ? header + lines.join("\n") : "";

    // Append graph context if a graph engine is available (up to 25% of budget).
    if (this._graphEngine) {
      const graphBudget = Math.floor(tokenBudget * 0.25);
      const graphResult = this._graphEngine.queryContextFor(query, 10, scope);
      const graphContext = this._graphEngine.formatAsContext(graphResult, graphBudget);
      if (graphContext) {
        result = result ? result + "\n\n" + graphContext : graphContext;
      }
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Auto-extraction from conversation
  // ---------------------------------------------------------------------------

  /**
   * Heuristic extraction of memorable content from messages about to be
   * compacted. Batches the embedding calls and INSERTs into a single
   * transaction -- a 30-extraction compaction that used to issue 30 HTTP
   * embed calls now issues one (finding #67).
   */
  async extractAndSave(
    messages: readonly Message[],
    sessionId?: string,
  ): Promise<number> {
    const scopeId = normalizeMemoryScopeId(this._defaultScope.scopeId);
    const writeVersion = this._scopeState.capture(scopeId, "semantic");
    // Gather extractions.
    const extractions: Array<{ content: string; type: MemoryType }> = [];
    for (const msg of messages) {
      if (msg.role === "system") continue;
      for (const extraction of this._extractPatterns(msg.content, msg.role)) {
        extractions.push(extraction);
      }
    }
    if (extractions.length === 0) return 0;

    // Filter duplicates. `isDuplicate` runs a small FTS query per entry; the
    // extraction set is capped by message count so the N<<DB-size assumption
    // holds. Acceptable until a bulk version of isDuplicate is needed.
    const fresh = extractions.filter((e) => !this.isDuplicate(e.content));
    if (fresh.length === 0) return 0;

    // Embed all fresh extractions in a single batch request where possible.
    let embeddings: Array<number[] | null> = fresh.map(() => null);
    if (this._embedder) {
      embeddings = await this._embedder.embedBatch(fresh.map((e) => e.content));
    }

    // Bulk INSERT inside a transaction.
    const now = Date.now();
    const insertStmt = this._db.prepare(
      `INSERT INTO memories (id, session_id, content, type, embedding, created_at, accessed_at, corroboration_count, scope_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    );
    const audit: MemoryAuditIntent[] = [];
    const tx = this._db.transaction(
      (rows: Array<{ id: string; content: string; type: MemoryType; buf: Buffer | null }>) => {
        let inserted = 0;
        for (const r of rows) {
          if (this.isDuplicate(r.content)) continue;
          insertStmt.run(r.id, sessionId ?? null, r.content, r.type, r.buf, now, now, scopeId);
          audit.push({ op: "write", entryId: r.id, sessionId, text: r.content });
          inserted++;
        }
        return inserted;
      },
    );
    const rows = fresh.map((e, i) => ({
      id: randomUUID(),
      content: e.content,
      type: e.type,
      buf: embeddings[i] ? serializeEmbedding(embeddings[i] as number[]) : null,
    }));
    const inserted = this._scopeState.commit(writeVersion, () => tx(rows), { audit: () => audit });
    this._cachedCount = null;
    this._invalidateEmbeddingCache();

    return inserted;
  }

  /** Pattern-based extraction of memorable content from a single message. */
  private _extractPatterns(
    text: string,
    role: string,
  ): Array<{ content: string; type: MemoryType }> {
    const results: Array<{ content: string; type: MemoryType }> = [];
    const sentences = text.split(/[.!?\n]+/).map((s) => s.trim()).filter((s) => s.length > 10);

    for (const sentence of sentences) {
      const lower = sentence.toLowerCase();

      // Decisions
      if (
        /\b(decided to|going with|chose|let's use|we should use|switched to|opting for)\b/i.test(sentence)
      ) {
        results.push({ content: sentence, type: "decision" });
        continue;
      }

      // Preferences
      if (
        /\b(prefer|always use|never use|style guide|convention|i like to|i want)\b/i.test(sentence)
      ) {
        results.push({ content: sentence, type: "preference" });
        continue;
      }

      // Error resolutions (assistant messages containing fix language)
      if (
        role === "assistant" &&
        /\b(fix|solution|resolved|workaround|the issue was|the problem was)\b/i.test(sentence) &&
        /\b(error|exception|failed|broken|crash|bug)\b/i.test(lower)
      ) {
        results.push({ content: sentence, type: "error_resolution" });
        continue;
      }

      // Facts (user messages stating project facts)
      if (
        role === "user" &&
        /\b(the api is|our database|we use|the backend|the server|runs on port|is located at)\b/i.test(sentence)
      ) {
        results.push({ content: sentence, type: "fact" });
        continue;
      }

      // File patterns
      if (
        /\b(test files|source files|directory structure|naming convention|file pattern)\b/i.test(sentence) &&
        /[/\\]/.test(sentence)
      ) {
        results.push({ content: sentence, type: "file_pattern" });
      }
    }

    return results;
  }

  /** Check if a memory with very similar content already exists. */
  isDuplicate(content: string, scope: MemoryScopeQuery = this._defaultScope): boolean {
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    // Pick the most distinctive words (longest, most likely to be unique).
    const words = content
      .split(/\s+/)
      .filter((w) => w.length > 3)
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    if (words.length === 0) return false;

    // Use OR logic so any matching word triggers dedup.
    const sanitized = words
      .map((w) => w.replace(/[*"(){}[\]^~]/g, ""))
      .filter(Boolean)
      .map((w) => `"${w}"`)
      .join(" OR ");
    if (!sanitized) return false;

    try {
      const row = this._db
        .prepare(
          `SELECT COUNT(*) as count FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE memories_fts MATCH ? AND m.scope_id IS ? AND m.superseded_by IS NULL`,
        )
        .get(sanitized, scopeId) as { count: number } | undefined;
      return (row?.count ?? 0) > 0;
    } catch (err) {
      getLogger().debug(
        "[MemoryStore] duplicate-check FTS5 query failed:",
        formatForLog(err),
      );
      throw err;
    }
  }

  /**
   * Find an existing semantic memory entry that matches `content` either by
   * exact match or by Jaccard token-set similarity >= 0.9. Used by the
   * consolidator to attribute a new observation to an existing row before
   * deciding whether to insert a fresh candidate.
   *
   * Candidate pool: most recent 200 rows. The pool is bounded to keep this
   * O(K) regardless of total memory size; high-similarity matches surface
   * within the recency window in practice.
   */
  findMatchingEntry(content: string, scope: MemoryScopeQuery = this._defaultScope): MemoryEntry | null {
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    if (!content) return null;
    const tokensA = this._tokenSet(content);
    if (tokensA.size === 0) return null;

    const candidates = this._db
      .prepare(
        `SELECT * FROM memories WHERE scope_id IS ? AND superseded_by IS NULL
         ORDER BY accessed_at DESC
         LIMIT 200`,
      )
      .all(scopeId) as MemoryRow[];

    let best: { row: MemoryRow; sim: number } | null = null;
    for (const row of candidates) {
      if (row.content === content) {
        this._auditRead(row);
        return this._rowToEntry(row);
      }
      const sim = this._jaccard(tokensA, this._tokenSet(row.content));
      if (sim >= 0.9 && (!best || sim > best.sim)) {
        best = { row, sim };
      }
    }
    if (best) this._auditRead(best.row);
    return best ? this._rowToEntry(best.row) : null;
  }

  /**
   * Increment `corroboration_count` for a row by 1 and return the new count.
   * Returns null if the id does not exist.
   */
  incrementCorroboration(id: string, scope: MemoryScopeQuery = this._defaultScope): number | null {
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    const result = this._scopeState.commit(this._scopeState.capture(scopeId, "semantic"), () => this._db
      .prepare(
        `UPDATE memories
         SET corroboration_count = corroboration_count + 1, accessed_at = ?
         WHERE id = ? AND scope_id IS ?`,
      )
      .run(Date.now(), id, scopeId), { audit: result => result.changes ? this._auditOwned("write", scopeId, id) : [] });
    if (result.changes === 0) return null;
    const row = this._db
      .prepare("SELECT corroboration_count FROM memories WHERE id = ? AND scope_id IS ?")
      .get(id, scopeId) as { corroboration_count: number } | undefined;
    return row?.corroboration_count ?? null;
  }

  /** Replace owned content atomically, preserving its source assertion. */
  async updateById(id: string, content: string, scope: MemoryScopeQuery = this._defaultScope): Promise<boolean> {
    if (typeof id !== "string" || !id || typeof content !== "string" || !content || content.length > 1_048_576) throw new TypeError("Invalid semantic memory update.");
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    const version = this._scopeState.capture(scopeId, "semantic");
    const row: unknown = this._db.prepare("SELECT rowid FROM memories WHERE id = ? AND scope_id IS ?").get(id, scopeId);
    if (row === undefined) return false;
    if (!row || typeof row !== "object" || !("rowid" in row) || typeof row.rowid !== "number" || !Number.isSafeInteger(row.rowid)) throw new TypeError("Invalid persisted memory identity.");
    const scanResult = scanForInjection(content);
    if (!scanResult.ok) throw new Error(`Memory update rejected: prompt-injection patterns detected (${summarizeFindings(scanResult.findings)})`);
    const safeContent = redactSecrets(content);
    const vector = this._embedder ? await this._embedder.embed(safeContent) : null;
    const embedding = vector ? serializeEmbedding(vector) : null;
    const result = this._scopeState.commit(version, () => this._db.prepare(
      "UPDATE memories SET content = ?, embedding = ? WHERE id = ? AND scope_id IS ?",
    ).run(safeContent, embedding, id, scopeId), { compareRevision: true, audit: result => result.changes ? this._auditOwned("write", scopeId, id) : [] });
    this._invalidateEmbeddingCache(id);
    this._hnswIndex?.remove(row.rowid);
    if (embedding) this._hnswInsertIfActive(row.rowid, embedding);
    else this._hnswIndex?.persist();
    return result.changes > 0;
  }

  /** Delete an owned row by id, including its vector index entry. */
  deleteById(id: string, scope: MemoryScopeQuery = this._defaultScope): boolean {
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    const row = this._db
      .prepare("SELECT rowid FROM memories WHERE id = ? AND scope_id IS ?")
      .get(id, scopeId) as { rowid: number } | undefined;
    if (!row) return false;
    let audit: MemoryAuditIntent[] = [];
    const result = this._scopeState.commit(this._scopeState.capture(scopeId, "semantic"), () => {
      audit = this._auditOwned("delete", scopeId, id);
      return this._db.prepare("DELETE FROM memories WHERE id = ? AND scope_id IS ?").run(id, scopeId);
    }, { destructive: true, audit: () => audit });
    if (result.changes > 0) {
      this._invalidateEmbeddingCache(id);
      this._cachedCount = null;
      if (row && this._hnswIndex) {
        this._hnswIndex.remove(row.rowid);
        if (this._hnswIndex.needsRebuild()) this._rebuildHnswIndex(this._hnswIndex);
        this._hnswIndex.persist();
      }
      return true;
    }
    return false;
  }

  getSearchScope(scope: MemoryScopeQuery = this._defaultScope): MemoryScopeQuery {
    return { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
  }

  queryAudit(filter: MemoryAuditFilter = {}): readonly MemoryAuditRow[] {
    return this._scopeState.audit.query({ ...filter, scopeId: filter.scopeId === undefined ? this._defaultScope.scopeId ?? null : filter.scopeId });
  }

  exportMemoryTransfer(scopeId: ScopeId = this._defaultScope.scopeId ?? null, sinceMs?: number): MemoryTransferBundle {
    return this._transferPort().export(scopeId, sinceMs);
  }

  previewMemoryTransfer(value: unknown, scopeId: ScopeId): MemoryTransferPreview {
    return this._transferPort().preview(value, scopeId);
  }

  importMemoryTransfer(value: unknown, options: { readonly scopeId: ScopeId; readonly expectedVersion: MemoryScopeVersion; readonly authorized: boolean }): number {
    return this._transferPort().import(value, options);
  }

  private _transferPort(): MemoryTransferStore {
    return new MemoryTransferStore(this._db, this._scopeState, () => {
      this._invalidateEmbeddingCache();
      this._cachedCount = null;
      this._observedRevision = -1;
    });
  }

  readSearchSnapshot(scope: MemoryScopeQuery = this._defaultScope): { revision: string; entries: readonly MemoryEntry[]; shards: readonly CompressionSearchShard[] } {
    return this._db.transaction(() => ({
      revision: this.readSearchRevision(scope),
      entries: this._listAll(Number.MAX_SAFE_INTEGER, scope, false),
      shards: this.compression.list(scope),
    }))();
  }

  readSearchRevision(scope: MemoryScopeQuery = this._defaultScope): string {
    return this._scopeState.token(scope, "semantic");
  }

  recordSearchAccess(ids: readonly string[], scope: MemoryScopeQuery, revision: string): boolean {
    if (ids.length > 100 || ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) throw new TypeError("Invalid memory search identities.");
    const filter = memoryLiveScopePredicate("scope_id", scope);
    return this._db.transaction(() => {
      if (this.readSearchRevision(scope) !== revision) return false;
      const update = this._db.prepare(`UPDATE memories SET accessed_at = ?, access_count = access_count + 1 WHERE id = ? AND ${filter.sql}`);
      const now = Date.now();
      for (const id of ids) {
        if (update.run(now, id, ...filter.params).changes !== 1) throw new Error("Memory search identity is no longer owned by this scope.");
        const row = this._db.prepare(`SELECT id AS entryId,session_id AS sessionId,provenance,content AS text,scope_id AS scopeId FROM memories WHERE id = ? AND ${filter.sql}`).get(id, ...filter.params);
        this._scopeState.recordReads("semantic", [row]);
      }
      return true;
    })();
  }

  /** Return committed entries, filtered before applying the requested limit. */
  listAll(limit = 1000, scope: MemoryScopeQuery = this._defaultScope): MemoryEntry[] {
    return this._listAll(limit, scope, true);
  }

  private _listAll(limit: number, scope: MemoryScopeQuery, audit: boolean): MemoryEntry[] {
    const filter = memoryLiveScopePredicate("scope_id", scope);
    const rows = this._db
      .prepare(
        `SELECT * FROM memories WHERE ${filter.sql}
         ORDER BY accessed_at DESC
         LIMIT ?`,
      )
      .all(...filter.params, limit) as MemoryRow[];
    if (audit) this._db.transaction(() => { for (const row of rows) this._auditRead(row); })();
    return rows.map((r) => this._rowToEntry(r));
  }

  /** Total row count for the memories table. */
  count(scope: MemoryScopeQuery = this._defaultScope): number {
    const filter = memoryLiveScopePredicate("scope_id", scope);
    const row = this._db
      .prepare(`SELECT COUNT(*) as count FROM memories WHERE ${filter.sql}`)
      .get(...filter.params) as { count: number };
    return row.count;
  }

  // ---------------------------------------------------------------------------
  // Prune
  // ---------------------------------------------------------------------------

  /** Remove lowest-relevance entries to keep the store under maxEntries. */
  prune(maxEntries: number, scope: MemoryScopeQuery = this._defaultScope): number {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new TypeError("Memory entry limit must be a nonnegative integer.");
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    const countRow = this._db.prepare("SELECT COUNT(*) as count FROM memories WHERE scope_id IS ?").get(scopeId) as {
      count: number;
    };
    const excess = countRow.count - maxEntries;
    if (excess <= 0) return 0;

    let audit: MemoryAuditIntent[] = [];
    const result = this._scopeState.commit(this._scopeState.capture(scopeId, "semantic"), () => {
      audit = auditIntentsFromRows("delete", this._db.prepare("SELECT id AS entryId,session_id AS sessionId,provenance,content AS text FROM memories WHERE scope_id IS ? ORDER BY (access_count * relevance_decay) ASC, accessed_at ASC LIMIT ?").all(scopeId, excess));
      return this._db
      .prepare(
        `DELETE FROM memories WHERE rowid IN (
          SELECT rowid FROM memories WHERE scope_id IS ?
          ORDER BY (access_count * relevance_decay) ASC, accessed_at ASC
          LIMIT ?
        )`,
      )
      .run(scopeId, excess);
    }, { destructive: true, audit: () => audit });

    // Cache is keyed by id and we don't know which ids were pruned without a
    // second query; clear wholesale. Rehydration cost is bounded by N rows.
    this._invalidateEmbeddingCache();
    this._cachedCount = null;
    if (this._hnswIndex) {
      this._rebuildHnswIndex(this._hnswIndex);
    }

    return result.changes;
  }

  // ---------------------------------------------------------------------------
  // Clear / Stats / Close
  // ---------------------------------------------------------------------------

  /** Delete all memories. */
  clear(scope: MemoryScopeQuery = this._defaultScope): void {
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    let audit: MemoryAuditIntent[] = [];
    this._scopeState.commit(this._scopeState.capture(scopeId, "semantic"), () => {
      audit = this._auditOwned("delete", scopeId);
      return this._db.prepare("DELETE FROM memories WHERE scope_id IS ?").run(scopeId);
    }, { destructive: true, audit: () => audit });
    this._invalidateEmbeddingCache();
    this._cachedCount = null;
    if (this._hnswIndex) {
      this._rebuildHnswIndex(this._hnswIndex);
    }
  }

  private _auditOwned(op: "write" | "delete", scopeId: string | null, id?: string): MemoryAuditIntent[] {
    return auditIntentsFromRows(op, this._db.prepare(`SELECT id AS entryId,session_id AS sessionId,provenance,content AS text FROM memories WHERE scope_id IS ?${id === undefined ? "" : " AND id = ?"}`).all(...(id === undefined ? [scopeId] : [scopeId, id])));
  }

  private _auditRead(row: MemoryRow): void {
    this._scopeState.recordAudit({ layer: "semantic", scopeId: normalizeMemoryScopeId(row.scope_id) }, { op: "read", entryId: row.id, sessionId: row.session_id, provenance: parseProvenance(row.provenance), text: row.content });
  }

  /** Return aggregate statistics about the memory store. */
  getStats(scope: MemoryScopeQuery = this._defaultScope): MemoryStats {
    const filter = memoryLiveScopePredicate("scope_id", scope);
    const countRow = this._db
      .prepare(`SELECT COUNT(*) as total FROM memories WHERE ${filter.sql}`)
      .get(...filter.params) as { total: number };

    const typeRows = this._db
      .prepare(`SELECT type, COUNT(*) as count FROM memories WHERE ${filter.sql} GROUP BY type`)
      .all(...filter.params) as Array<{ type: MemoryType; count: number }>;

    const byType = Object.fromEntries(
      MEMORY_TYPES.map((t) => [t, 0]),
    ) as Record<MemoryType, number>;
    for (const row of typeRows) {
      byType[row.type] = row.count;
    }

    const dateRow = this._db
      .prepare(`SELECT MIN(created_at) as oldest, MAX(created_at) as newest FROM memories WHERE ${filter.sql}`)
      .get(...filter.params) as { oldest: number | null; newest: number | null };

    const embedRow = this._db
      .prepare(`SELECT COUNT(*) as count FROM memories WHERE embedding IS NOT NULL AND ${filter.sql}`)
      .get(...filter.params) as { count: number };

    return {
      totalEntries: countRow.total,
      byType,
      oldestEntryAt: dateRow.oldest,
      newestEntryAt: dateRow.newest,
      embeddingCount: embedRow.count,
    };
  }

  /** Close the database connection if this instance owns it. */
  close(): void {
    if (this._ownsDb) this._db.close();
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private _rowToEntry(row: MemoryRow): MemoryEntry {
    return {
      id: row.id,
      sessionId: row.session_id,
      content: row.content,
      type: row.type as MemoryType,
      embedding: row.embedding ? deserializeEmbedding(row.embedding) : null,
      createdAt: row.created_at,
      accessedAt: row.accessed_at,
      accessCount: row.access_count,
      relevanceDecay: row.relevance_decay,
      corroborationCount: row.corroboration_count ?? 1,
      lifecycleProvenance: parseProvenance(row.provenance ?? null),
      scopeId: row.scope_id ?? null,
      ...(row.source_provenance ? { provenance: parseMemoryProvenance(row.source_provenance) } : {}),
    };
  }

  /** Get the Float32 embedding for a row, populating the cache on first access. */
  private _getCachedEmbedding(row: MemoryRow): Float32Array {
    const hit = this._embeddingCache.get(row.id);
    if (hit) return hit;

    // Stored as Float64 on disk; convert once to Float32 and cache.
    const buf = row.embedding!;
    const f64 = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
    const f32 = Float32Array.from(f64);
    this._embeddingCache.set(row.id, f32);
    return f32;
  }

  private _invalidateEmbeddingCache(id?: string): void {
    if (id === undefined) {
      this._embeddingCache.clear();
      return;
    }
    this._embeddingCache.delete(id);
  }

  private _refreshCommittedRevision(): void {
    const revision = this._scopeState.revision("semantic");
    if (revision === this._observedRevision) return;
    this._invalidateEmbeddingCache();
    this._cachedCount = null;
    if (this._hnswIndex) this._rebuildHnswIndex(this._hnswIndex);
    this._observedRevision = revision;
  }

  /**
   * Return the candidate pool for semantic scoring: FTS5-matched rows first,
   * fallback to the most-recently-accessed rows if the query has no tokens.
   * Capped at SEMANTIC_CANDIDATE_LIMIT rows so cosine scoring is O(N).
   */
  private _getSemanticCandidates(
    query: string,
    filter = memoryLiveScopePredicate("m.scope_id", this._defaultScope),
  ): MemoryRow[] {
    const sanitized = recallFtsQuery(query);
    if (sanitized) {
      try {
        const rows = this._db
          .prepare(
            `SELECT m.*
             FROM memories_fts fts
             JOIN memories m ON m.rowid = fts.rowid
             WHERE memories_fts MATCH ? AND m.embedding IS NOT NULL AND ${filter.sql}
             ORDER BY fts.rank
             LIMIT ?`,
          )
          .all(sanitized, ...filter.params, SEMANTIC_CANDIDATE_LIMIT) as MemoryRow[];
        if (rows.length > 0) return rows;
      } catch {
        // Fall through to the recency-based fallback.
      }
    }
    return this._db
      .prepare(
        `SELECT m.* FROM memories m
         WHERE m.embedding IS NOT NULL AND ${filter.sql}
         ORDER BY m.accessed_at DESC
         LIMIT ?`,
      )
      .all(...filter.params, SEMANTIC_CANDIDATE_LIMIT) as MemoryRow[];
  }

  private _cosineSimilarity32(a: Float32Array, b: Float32Array): number {
    return cosineSimilarity(a, b);
  }

  // ---------------------------------------------------------------------------
  // v0.7.0 Phase 7 -- HNSW vector index helpers
  // ---------------------------------------------------------------------------

  /**
   * Return true when the HNSW path should be considered: the entry count has
   * crossed the configured threshold AND a `hnswIndexPath` was supplied. The
   * native binary load is attempted lazily inside `_ensureHnswIndex`.
   */
  private _shouldUseHnsw(): boolean {
    const opts = this._hnswOptions;
    if (!opts.hnswIndexPath) return false;
    const threshold = opts.hnswThreshold ?? 1000;
    if (this._cachedCount === null) {
      this._cachedCount = this.count();
    }
    return this._cachedCount >= threshold;
  }

  /**
   * Lazily build / load the HNSW index on first access. Returns null when the
   * native dependency cannot be loaded -- callers fall back to linear scan.
   */
  private _ensureHnswIndex(): MemoryHnswIndex | null {
    if (this._hnswIndex) return this._hnswIndex;
    const opts = this._hnswOptions;
    if (!opts.hnswIndexPath) return null;

    const dimensions = opts.hnswDimensions ?? this._inferEmbeddingDimensions();
    if (!dimensions) return null;

    const maxElements = opts.hnswMaxElements ?? Math.max(1024, (this._cachedCount ?? this.count()) * 2);

    const index = MemoryHnswIndex.tryCreate({
      dimensions,
      maxElements,
      persistPath: opts.hnswIndexPath,
      fullRebuildEvery: 1000,
    });
    if (!index) return null;

    this._hnswIndex = index;

    // Hydrate the index on first activation: stream every embedding row in
    // and persist once at the end.
    this._hydrateHnswIndex(index, dimensions);
    return index;
  }

  private _inferEmbeddingDimensions(): number | null {
    const row = this._db
      .prepare(`SELECT embedding FROM memories WHERE embedding IS NOT NULL AND superseded_by IS NULL LIMIT 1`)
      .get() as { embedding: Buffer } | undefined;
    if (!row) return null;
    return row.embedding.byteLength / 8; // stored as Float64
  }

  private _hydrateHnswIndex(index: MemoryHnswIndex, dimensions: number): void {
    const rows = this._db
      .prepare(
        `SELECT rowid, embedding FROM memories WHERE embedding IS NOT NULL AND superseded_by IS NULL`,
      )
      .all() as Array<{ rowid: number; embedding: Buffer }>;

    for (const r of rows) {
      const buf = r.embedding;
      const f64 = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
      if (f64.length !== dimensions) continue;
      index.insert(r.rowid, Float32Array.from(f64));
    }
    index.persist();
  }

  /**
   * Incremental insert into the HNSW index when active. No-op when the index
   * has not been activated yet (it will be hydrated lazily on first search).
   */
  private _hnswInsertIfActive(rowid: number, embeddingBuf: Buffer): void {
    if (!this._shouldUseHnsw()) return;
    const index = this._ensureHnswIndex();
    if (!index) return;

    const f64 = new Float64Array(embeddingBuf.buffer, embeddingBuf.byteOffset, embeddingBuf.byteLength / 8);
    index.insert(rowid, Float32Array.from(f64));
    if (index.needsRebuild()) {
      this._rebuildHnswIndex(index);
    }
    index.persist();
  }

  private _rebuildHnswIndex(index: MemoryHnswIndex): void {
    const rows = this._db
      .prepare(`SELECT rowid, embedding FROM memories WHERE embedding IS NOT NULL AND superseded_by IS NULL`)
      .all() as Array<{ rowid: number; embedding: Buffer }>;

    function* entries(): Generator<{ label: number; vector: Float32Array }> {
      for (const r of rows) {
        const buf = r.embedding;
        const f64 = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
        yield { label: r.rowid, vector: Float32Array.from(f64) };
      }
    }
    index.rebuild(entries());
    index.persist();
  }

  /**
   * Query the HNSW index for top-K candidates and join back to memory rows.
   * Returns null when the index is not active; returns empty array when the
   * index is active but produced no usable results.
   */
  private _searchHnsw(
    queryVec: Float32Array,
    limit: number,
    filter = memoryLiveScopePredicate("m.scope_id", this._defaultScope),
  ): Array<{ row: MemoryRow; similarity: number }> | null {
    // A global ANN top-k cannot pre-filter projects. Use the scoped SQL path
    // whenever the index contains rows outside this query's visible scopes.
    if (this._db.prepare(`SELECT 1 FROM memories m WHERE NOT ${filter.sql} LIMIT 1`).get(...filter.params)) return null;
    if (!this._shouldUseHnsw()) return null;
    const index = this._ensureHnswIndex();
    if (!index || index.size() === 0) return null;

    const k = Math.max(limit, Math.min(50, limit * 5));
    const hits = index.search(queryVec, k);
    if (hits.length === 0) return [];

    const rowids = hits.map((h) => h.label);
    const placeholders = rowids.map(() => "?").join(",");
    const rows = this._db
      .prepare(
        `SELECT m.* FROM memories m WHERE m.rowid IN (${placeholders}) AND m.embedding IS NOT NULL AND ${filter.sql}`,
      )
      .all(...rowids, ...filter.params) as MemoryRow[];

    const byRowid = new Map<number, MemoryRow>();
    for (const r of rows) byRowid.set(r.rowid, r);

    const scored: Array<{ row: MemoryRow; similarity: number }> = [];
    for (const hit of hits) {
      const row = byRowid.get(hit.label);
      if (!row) continue;
      // hnswlib-node returns squared cosine distance in [0, 2]; map to
      // similarity in [-1, 1] then clamp to [0, 1] for caller compatibility.
      const similarity = 1 - hit.distance;
      scored.push({ row, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  }

  /** Word-level token set for Jaccard similarity. Lowercased, length > 2. */
  private _tokenSet(text: string): Set<string> {
    const set = new Set<string>();
    for (const tok of text.toLowerCase().split(/\W+/)) {
      if (tok.length > 2) set.add(tok);
    }
    return set;
  }

  private _jaccard(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 && b.size === 0) return 1;
    if (a.size === 0 || b.size === 0) return 0;
    let intersection = 0;
    for (const t of a) {
      if (b.has(t)) intersection++;
    }
    const union = a.size + b.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }
}

// ---------------------------------------------------------------------------
// Internal row type
// ---------------------------------------------------------------------------

interface MemoryRow {
  rowid: number;
  id: string;
  session_id: string | null;
  content: string;
  type: string;
  embedding: Buffer | null;
  created_at: number;
  accessed_at: number;
  access_count: number;
  relevance_decay: number;
  corroboration_count: number;
  rank: number;
  // v1.1.0 Phase 4.1 -- lifecycle provenance + folder-scope columns.
  provenance: string | null;
  scope_id: string | null;
  source_provenance: string | null;
}
