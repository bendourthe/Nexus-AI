import Database from "better-sqlite3";
import { randomUUID } from "crypto";
import type { EpisodicEntry, MemoryProvenance } from "./MemoryLayers.types.js";
import type { EmbeddingClient } from "./EmbeddingClient.js";
import { secureDbPermissions } from "./dbPermissions.js";
import {
  cosineSimilarity,
  deserializeEmbedding,
  serializeEmbedding,
  recallFtsQuery,
} from "../../../core/storage/embeddingUtils.js";
import { createFtsTableAndTriggers } from "../../../core/storage/sqliteFts.js";
import { memoryScopePredicate, normalizeMemoryScopeId, visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import { parseProvenance, serializeProvenance } from "../../../core/memory/types.js";
import { normalizeMemoryProvenance, parseMemoryProvenance } from "./MemoryShared.types.js";
import { MemoryScopeState, auditIntentsFromRows, type MemoryScopeVersion, type MemoryAuditIntent } from "./MemoryScopeState.js";

const CHARS_PER_TOKEN = 4;

/**
 * Layer 2: session-level episodic memory.
 *
 * Records significant events (tool executions, decisions, errors, discoveries)
 * as structured JSONL entries with provenance. Backed by SQLite with FTS5
 * keyword search and optional embedding-based semantic search.
 */
export class EpisodicMemory {
  private readonly _db: Database.Database;
  private readonly _embedder: EmbeddingClient | null;
  private readonly _defaultScope: MemoryScopeQuery;
  /** True when this instance opened its own Database and must close it. */
  private readonly _ownsDb: boolean;
  private readonly _scopeState: MemoryScopeState;

  /**
   * Construct an EpisodicMemory backed either by a path (self-owned) or a
   * shared Database (caller-owned -- used by MemorySubsystem to share one
   * connection across all memory layers, finding #65).
   */
  constructor(dbOrPath: string | Database.Database, embedder?: EmbeddingClient | null, scope: MemoryScopeQuery = {}) {
    this._defaultScope = { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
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
    this._initSchema();
    this._scopeState = new MemoryScopeState(this._db);
  }

  private _initSchema(): void {
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS episodic_events (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL,
        action TEXT NOT NULL,
        context TEXT NOT NULL,
        outcome TEXT,
        timestamp INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_session_id TEXT,
        source_message_id TEXT,
        confidence REAL DEFAULT 1.0,
        tags TEXT,
        embedding BLOB,
        provenance TEXT NULL,
        scope_id TEXT NULL,
        source_provenance TEXT NULL
      );
    `);

    // v1.1.0 Phase 4.1 migration: add the two new columns when migrating
    // a v1.0.0-shaped table in place. Idempotent (column-presence guard).
    this._addEpisodicProvenanceColumns();

    this._db.exec(
      `CREATE INDEX IF NOT EXISTS idx_episodic_scope ON episodic_events(scope_id);`,
    );

    createFtsTableAndTriggers(this._db, {
      ftsTable: "episodic_fts",
      contentTable: "episodic_events",
      columns: ["action", "context", "outcome"],
    });
  }

  /**
   * v1.1.0 Phase 4.1 -- add `provenance` / `scope_id` columns to
   * `episodic_events` when they are missing. Runs once per database open;
   * a no-op when both columns already exist.
   */
  private _addEpisodicProvenanceColumns(): void {
    const cols = this._db
      .prepare(`PRAGMA table_info(episodic_events)`)
      .all() as Array<{ name: string }>;
    const hasProvenance = cols.some((c) => c.name === "provenance");
    const hasScopeId = cols.some((c) => c.name === "scope_id");
    if (!hasProvenance) {
      this._db.exec(`ALTER TABLE episodic_events ADD COLUMN provenance TEXT NULL`);
    }
    if (!hasScopeId) {
      this._db.exec(`ALTER TABLE episodic_events ADD COLUMN scope_id TEXT NULL`);
    }
    if (!cols.some(column => column.name === "source_provenance")) {
      this._db.exec("ALTER TABLE episodic_events ADD COLUMN source_provenance TEXT NULL");
    }
  }

  /** Record a new episodic event. Computes embedding if embedder is available. */
  async record(
    event: Omit<EpisodicEntry, "id">,
  ): Promise<EpisodicEntry> {
    event = { ...event, provenance: normalizeMemoryProvenance(event.provenance), tags: [...event.tags] };
    const scopeId = normalizeMemoryScopeId(event.scopeId === undefined ? this._defaultScope.scopeId : event.scopeId);
    const lifecycleProvenance = serializeProvenance(event.lifecycleProvenance);
    if (typeof event.sessionId !== "string" || !event.sessionId || typeof event.action !== "string" || typeof event.context !== "string" || (event.outcome !== null && typeof event.outcome !== "string") || !Number.isFinite(event.timestamp) || event.timestamp < 0 || !event.tags.every(tag => typeof tag === "string")) throw new TypeError("Invalid episodic memory event.");
    const writeVersion = this._scopeState.capture(scopeId, "episodic");
    const id = randomUUID();

    let embeddingBuf: Buffer | null = null;
    if (this._embedder) {
      const textForEmbedding = `${event.action} ${event.context} ${event.outcome ?? ""}`.trim();
      const vec = await this._embedder.embed(textForEmbedding);
      if (vec) {
        embeddingBuf = serializeEmbedding(vec);
      }
    }

    this._scopeState.commit(writeVersion, () => this._db
      .prepare(
        `INSERT INTO episodic_events
         (id, session_id, action, context, outcome, timestamp, source, source_session_id, source_message_id, confidence, tags, embedding, scope_id, provenance, source_provenance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        event.sessionId,
        event.action,
        event.context,
        event.outcome ?? null,
        event.timestamp,
        event.provenance.source,
        event.provenance.sourceSessionId ?? null,
        event.provenance.sourceMessageId ?? null,
        event.provenance.confidence,
        JSON.stringify(event.tags),
        embeddingBuf,
        scopeId,
        lifecycleProvenance,
        JSON.stringify(event.provenance),
      ), { audit: [{ op: "write", entryId: id, text: event.context, sessionId: event.sessionId, provenance: parseProvenance(lifecycleProvenance) }] });

    return { id, ...event, scopeId, lifecycleProvenance: parseProvenance(lifecycleProvenance) };
  }

  /** Keyword search using FTS5 BM25 ranking. */
  searchKeyword(query: string, limit = 10, scope: MemoryScopeQuery = this._defaultScope): EpisodicEntry[] {
    const filter = memoryScopePredicate("e.scope_id", scope);
    // v2.17.0 T112 (DF-301): recall ORs meaningful words; an AND of every word missed natural questions.
    const sanitized = recallFtsQuery(query);
    if (!sanitized) return [];

    const rows = this._db
      .prepare(
        `SELECT e.*
         FROM episodic_fts fts
         JOIN episodic_events e ON e.rowid = fts.rowid
         WHERE episodic_fts MATCH ? AND ${filter.sql}
         ORDER BY fts.rank
         LIMIT ?`,
      )
      .all(sanitized, ...filter.params, limit) as EpisodicRow[];
    this._auditReads(rows);
    return rows.map((r) => this._rowToEntry(r));
  }

  /** Semantic search using embedding cosine similarity. */
  async searchSemantic(query: string, limit = 10, scope: MemoryScopeQuery = this._defaultScope): Promise<EpisodicEntry[]> {
    const filter = memoryScopePredicate("scope_id", scope);
    if (!this._embedder) return [];

    const queryVec = await this._embedder.embed(query);
    if (!queryVec) return [];

    const rows = this._db
      .prepare(`SELECT * FROM episodic_events WHERE embedding IS NOT NULL AND ${filter.sql}`)
      .all(...filter.params) as EpisodicRow[];

    if (rows.length === 0) return [];

    const scored = rows
      .map((r) => ({
        row: r,
        similarity: cosineSimilarity(queryVec, deserializeEmbedding(r.embedding!)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);

    this._auditReads(scored.map(value => value.row));
    return scored.map((s) => this._rowToEntry(s.row));
  }

  /**
   * Retrieve episodic events relevant to a query, formatted as a string
   * packed within the token budget.
   */
  async retrieve(query: string, tokenBudget: number, scope: MemoryScopeQuery = this._defaultScope): Promise<string> {
    if (!query) return "";
    scope = { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
    const semanticResults = await this.searchSemantic(query, 20, scope);
    const keywordResults = this.searchKeyword(query, 20, scope);

    // Merge and deduplicate.
    const seen = new Set<string>();
    const merged: EpisodicEntry[] = [];
    for (const entry of [...keywordResults, ...semanticResults]) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        merged.push(entry);
      }
    }

    if (merged.length === 0) return "";

    const header = "## Past Experiences\n\n";
    let usedTokens = header.length / CHARS_PER_TOKEN;
    const lines: string[] = [];

    for (const entry of merged) {
      const outcomeStr = entry.outcome ? ` -> ${entry.outcome}` : "";
      const line = `- [${entry.action}] ${entry.context}${outcomeStr} (confidence: ${entry.provenance.confidence.toFixed(1)})`;
      const lineTokens = line.length / CHARS_PER_TOKEN;
      if (usedTokens + lineTokens > tokenBudget) break;
      lines.push(line);
      usedTokens += lineTokens;
    }

    if (lines.length === 0) return "";
    return header + lines.join("\n");
  }

  /** Get all events for a specific session, ordered by timestamp. */
  getSessionEvents(sessionId: string, scope: MemoryScopeQuery = this._defaultScope): EpisodicEntry[] {
    const filter = memoryScopePredicate("scope_id", scope);
    const rows = this._db
      .prepare(
        `SELECT * FROM episodic_events WHERE session_id = ? AND ${filter.sql} ORDER BY timestamp ASC`,
      )
      .all(sessionId, ...filter.params) as EpisodicRow[];

    this._auditReads(rows);
    return rows.map((r) => this._rowToEntry(r));
  }

  /** Remove oldest entries exceeding the limit. */
  prune(maxEntries: number, scope: MemoryScopeQuery = this._defaultScope): number {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new TypeError("Memory entry limit must be a nonnegative integer.");
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    const countRow = this._db
      .prepare("SELECT COUNT(*) as count FROM episodic_events WHERE scope_id IS ?")
      .get(scopeId) as { count: number };
    const excess = countRow.count - maxEntries;
    if (excess <= 0) return 0;

    let audit: MemoryAuditIntent[] = [];
    const result = this._scopeState.commit(this._scopeState.capture(scopeId, "episodic"), () => {
      audit = auditIntentsFromRows("delete", this._db.prepare("SELECT id AS entryId,session_id AS sessionId,provenance FROM episodic_events WHERE scope_id IS ? ORDER BY timestamp ASC LIMIT ?").all(scopeId, excess));
      return this._db
      .prepare(
        `DELETE FROM episodic_events WHERE rowid IN (
          SELECT rowid FROM episodic_events WHERE scope_id IS ?
          ORDER BY timestamp ASC
          LIMIT ?
        )`,
      )
      .run(scopeId, excess);
    }, { destructive: true, audit: () => audit });

    return result.changes;
  }

  clear(scope: MemoryScopeQuery = this._defaultScope): void {
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    let audit: MemoryAuditIntent[] = [];
    this._scopeState.commit(this._scopeState.capture(scopeId, "episodic"), () => {
      audit = auditIntentsFromRows("delete", this._db.prepare("SELECT id AS entryId,session_id AS sessionId,provenance FROM episodic_events WHERE scope_id IS ?").all(scopeId));
      return this._db.prepare("DELETE FROM episodic_events WHERE scope_id IS ?").run(scopeId);
    }, { destructive: true, audit: () => audit });
  }

  captureVersion(scopeId = this._defaultScope.scopeId): MemoryScopeVersion {
    return this._scopeState.capture(scopeId, "episodic");
  }

  readSearchRevision(scope: MemoryScopeQuery = this._defaultScope): string {
    return this._scopeState.token(scope, "episodic");
  }

  /** Repair only the old Chat producer, which used this column for folder scope. */
  migrateLegacyChatScopes(): void {
    this._db.transaction(() => {
      this._db.exec("CREATE TABLE IF NOT EXISTS memory_migrations (id TEXT PRIMARY KEY NOT NULL)");
      if (this._db.prepare("SELECT 1 FROM memory_migrations WHERE id = ?").get("chat-folder-scope-v217")) return;
      this._db.exec(`UPDATE episodic_events SET scope_id = source_session_id WHERE scope_id IS NULL
        AND source_provenance IS NULL AND tags = '["chat"]' AND session_id = source_session_id
        AND source_session_id IS NOT NULL AND length(trim(source_session_id)) > 0 AND instr(source_session_id, char(0)) = 0`);
      this._db.prepare("INSERT INTO memory_migrations(id) VALUES (?)").run("chat-folder-scope-v217");
    })();
  }

  close(): void {
    if (this._ownsDb) this._db.close();
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private _rowToEntry(row: EpisodicRow): EpisodicEntry {
    return {
      id: row.id,
      sessionId: row.session_id,
      action: row.action,
      context: row.context,
      outcome: row.outcome,
      timestamp: row.timestamp,
      provenance: parseMemoryProvenance(row.source_provenance) ?? {
        source: row.source as MemoryProvenance["source"],
        sourceSessionId: row.source_session_id,
        sourceMessageId: row.source_message_id,
        timestamp: row.timestamp,
        confidence: row.confidence,
      },
      tags: row.tags ? JSON.parse(row.tags) : [],
      scopeId: row.scope_id ?? null,
      lifecycleProvenance: parseProvenance(row.provenance),
    };
  }

  private _auditReads(rows: readonly EpisodicRow[]): void {
    this._scopeState.recordReads("episodic", rows.map(row => ({ entryId: row.id, sessionId: row.session_id, provenance: row.provenance, text: row.context, scopeId: row.scope_id ?? null })));
  }

}

// -------------------------------------------------------------------------
// Event recording helpers
// -------------------------------------------------------------------------

/** Create an episodic entry from a tool execution result. */
export async function recordToolEvent(
  episodicMemory: EpisodicMemory,
  sessionId: string,
  toolName: string,
  parameters: Record<string, unknown>,
  result: { success: boolean; output?: string; error?: string },
  contextDescription: string,
): Promise<EpisodicEntry> {
  const keyParams = Object.entries(parameters)
    .filter(([k]) => k !== "_callId")
    .map(([k, v]) => `${k}=${typeof v === "string" ? v.slice(0, 50) : String(v)}`)
    .join(", ");

  const action = `${toolName}(${keyParams})`;
  const outcome = result.success
    ? (result.output ?? "").slice(0, 200)
    : (result.error ?? "unknown error").slice(0, 200);

  return episodicMemory.record({
    sessionId,
    action,
    context: contextDescription,
    outcome,
    timestamp: Date.now(),
    provenance: {
      source: "tool_verified",
      sourceSessionId: sessionId,
      sourceMessageId: null,
      timestamp: Date.now(),
      confidence: result.success ? 0.9 : 0.5,
    },
    tags: [toolName],
  });
}

/** Create an episodic entry for an architectural decision. */
export async function recordDecisionEvent(
  episodicMemory: EpisodicMemory,
  sessionId: string,
  decision: string,
  rationale: string,
): Promise<EpisodicEntry> {
  return episodicMemory.record({
    sessionId,
    action: `decision: ${decision}`,
    context: rationale,
    outcome: null,
    timestamp: Date.now(),
    provenance: {
      source: "llm_extracted",
      sourceSessionId: sessionId,
      sourceMessageId: null,
      timestamp: Date.now(),
      confidence: 0.7,
    },
    tags: ["decision"],
  });
}

// -------------------------------------------------------------------------
// Internal row type
// -------------------------------------------------------------------------

interface EpisodicRow {
  rowid: number;
  id: string;
  session_id: string;
  action: string;
  context: string;
  outcome: string | null;
  timestamp: number;
  source: string;
  source_session_id: string | null;
  source_message_id: string | null;
  confidence: number;
  tags: string | null;
  embedding: Buffer | null;
  scope_id: string | null;
  provenance: string | null;
  source_provenance: string | null;
}
