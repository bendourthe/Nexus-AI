import type Database from "better-sqlite3";
import { z } from "zod";
import { DAY_MS, type DecayProvider } from "../../../core/memory/DecaySweep.js";
import type { SemanticTierProvider, ResolutionLogEntry } from "../../../core/memory/ContradictionResolver.js";
import { normalizeMemoryScopeId } from "../../../core/memory/scope.js";
import type { ScopeId } from "../../../core/memory/MemoryHub.js";
import { MemoryScopeState } from "./MemoryScopeState.js";

const identity = z.string().min(1).max(2048).refine(value => value.trim() === value && !value.includes(String.fromCharCode(0)));
const timestamp = z.number().int().nonnegative().safe();
const Resolution = z.object({ at: timestamp, winnerId: identity, loserId: identity, model: identity,
  justification: z.string().trim().min(1).max(4096), denseSimilarity: z.number().finite().min(-1).max(1), bm25Overlap: z.number().finite().min(0).max(1) }).strict();
const Raw = z.object({ id: identity, session_id: z.string().nullable(), content: z.string(), type: z.string(),
  embedding: z.instanceof(Buffer).nullable(), created_at: timestamp, accessed_at: timestamp,
  access_count: z.number().int().nonnegative().nullable(), relevance_decay: z.number().finite().nullable(),
  corroboration_count: z.number().int().nonnegative(), provenance: z.string().nullable(), scope_id: z.string().nullable(),
  source_provenance: z.string().nullable(), superseded_by: identity.nullable(), memory_resolution_log: z.string() }).strict();
type Row = z.infer<typeof Raw>;
const FIELDS = "id,session_id,content,type,embedding,created_at,accessed_at,access_count,relevance_decay,corroboration_count,provenance,scope_id,source_provenance,superseded_by,memory_resolution_log";
export const DECAY_TOMBSTONE_RETENTION_MS = 30 * DAY_MS;

function checkedRow(value: unknown): Row {
  const parsed = Raw.safeParse(value);
  if (!parsed.success) throw new Error("Stored semantic maintenance row is invalid; repair the memory database before retrying");
  normalizeMemoryScopeId(parsed.data.scope_id);
  return parsed.data;
}
function payload(row: Row): string {
  const result = JSON.stringify({ ...row, embedding: row.embedding?.toString("base64") ?? null });
  if (Buffer.byteLength(result, "utf8") > 2 * 1024 * 1024) throw new Error("Memory maintenance row exceeds its bounded archive size; the row was preserved");
  return result;
}
function checkClock(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + DECAY_TOMBSTONE_RETENTION_MS)) throw new Error("Memory maintenance clock is invalid");
}
function checkLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("Memory maintenance batch limit must be from 1 to 500");
}

/** Semantic maintenance uses the canonical connection and scope/audit owner. */
export class MemoryMaintenanceStore {
  static assertSupported(db: Database.Database): void {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_maintenance_schema'").get()) return;
    if (!z.object({ version: z.literal(1) }).safeParse(db.prepare("SELECT version FROM memory_maintenance_schema WHERE id=1").get()).success) throw new Error("Memory maintenance schema is unsupported; existing data was preserved");
  }

  constructor(private readonly db: Database.Database, private readonly state: MemoryScopeState) {
    MemoryMaintenanceStore.assertSupported(db);
    db.transaction(() => {
      const metadata = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_maintenance_schema'").get();
      if (metadata) {
        const version = z.object({ version: z.literal(1) }).safeParse(db.prepare("SELECT version FROM memory_maintenance_schema WHERE id=1").get());
        if (!version.success) throw new Error("Memory maintenance schema is unsupported; existing data was preserved");
        db.prepare(`SELECT ${FIELDS} FROM memories LIMIT 0`).all();
        db.prepare("SELECT id,scope_id,payload,evicted_at,expires_at FROM memory_tombstones LIMIT 0").all();
        return;
      }
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_tombstones'").get()) throw new Error("Unversioned memory tombstones require explicit repair; existing data was preserved");
      const columns = db.prepare("PRAGMA table_info(memories)").all().map(value => z.object({ name: z.string() }).parse(value).name);
      if (!["source_provenance", "superseded_by", "memory_resolution_log"].every(column => columns.includes(column))) throw new Error("Semantic maintenance requires the current memory schema; existing data was preserved");
      db.exec(`CREATE TABLE memory_tombstones(id TEXT PRIMARY KEY,scope_id TEXT NULL,payload TEXT NOT NULL,evicted_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);
        CREATE INDEX memory_tombstones_expiry ON memory_tombstones(expires_at,id);
        CREATE TABLE memory_maintenance_schema(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL);
        INSERT INTO memory_maintenance_schema(id,version) VALUES(1,1)`);
    }).immediate();
  }

  scopes(): ScopeId[] {
    return this.db.prepare("SELECT DISTINCT scope_id FROM memories WHERE superseded_by IS NULL ORDER BY scope_id").all().map(value =>
      normalizeMemoryScopeId(z.object({ scope_id: z.string().nullable() }).parse(value).scope_id));
  }

  decayProvider(now: number, signal?: AbortSignal, limit = 500): DecayProvider {
    checkClock(now); checkLimit(limit);
    const candidates = new Map<string, { row: Row; payload: string }>();
    return {
      list: () => {
        if (signal?.aborted) throw new Error("Memory decay cancelled");
        candidates.clear();
        const rows = this.db.prepare(`SELECT ${FIELDS} FROM memories WHERE superseded_by IS NULL AND COALESCE(access_count,0)<3 ORDER BY accessed_at,id LIMIT ?`).all(limit).map(checkedRow);
        for (const row of rows) candidates.set(row.id, { row, payload: payload(row) });
        this.state.recordReads("semantic", rows.map(row => ({ entryId: row.id, sessionId: row.session_id, provenance: row.provenance, scopeId: row.scope_id, text: row.content })));
        return rows.map(row => ({ id: row.id, tier: "semantic" as const, lastAccessedAt: row.accessed_at, accessCount: row.access_count ?? 0 }));
      },
      evict: id => {
        if (signal?.aborted) throw new Error("Memory decay cancelled");
        const candidate = candidates.get(id);
        if (!candidate) throw new Error("Memory decay selected an unowned candidate");
        return this.db.transaction(() => {
          const raw = this.db.prepare(`SELECT ${FIELDS} FROM memories WHERE id=? AND scope_id IS ? AND superseded_by IS NULL`).get(id, candidate.row.scope_id);
          if (raw === undefined || payload(checkedRow(raw)) !== candidate.payload) return false;
          const version = this.state.capture(candidate.row.scope_id, "semantic");
          return this.state.commit(version, () => {
            this.db.prepare("INSERT INTO memory_tombstones(id,scope_id,payload,evicted_at,expires_at) VALUES(?,?,?,?,?)").run(id, candidate.row.scope_id, candidate.payload, now, now + DECAY_TOMBSTONE_RETENTION_MS);
            if (this.db.prepare("DELETE FROM memories WHERE id=? AND scope_id IS ?").run(id, candidate.row.scope_id).changes !== 1) throw new Error("Memory decay candidate changed before commit");
            return true;
          }, { destructive: true, compareRevision: true, audit: [{ op: "delete", entryId: id, text: candidate.row.content,
            sessionId: candidate.row.session_id, provenance: { sessionId: "memory-maintenance", hookKind: "memory.decay-sweep" } }] });
        }).immediate();
      },
    };
  }

  purgeExpired(now: number, signal?: AbortSignal, limit = 500): number {
    checkClock(now); checkLimit(limit);
    if (signal?.aborted) throw new Error("Memory tombstone expiry cancelled");
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT id,scope_id FROM memory_tombstones WHERE expires_at<=? ORDER BY expires_at,id LIMIT ?").all(now, limit)
        .map(value => z.object({ id: identity, scope_id: z.string().nullable() }).parse(value));
      for (const row of rows) {
        this.state.recordAudit({ scopeId: normalizeMemoryScopeId(row.scope_id), layer: "semantic" }, { op: "delete", entryId: row.id, text: "Expired 30-day decay tombstone", provenance: { sessionId: "memory-maintenance", hookKind: "memory.decay-expire" } });
        if (this.db.prepare("DELETE FROM memory_tombstones WHERE id=? AND scope_id IS ? AND expires_at<=?").run(row.id, row.scope_id, now).changes !== 1) throw new Error("Memory tombstone changed before expiry commit");
      }
      return rows.length;
    }).immediate();
  }

  semanticProvider(scope: ScopeId, canWrite: () => boolean, signal?: AbortSignal, limit = 500): SemanticTierProvider {
    checkLimit(limit);
    const scopeId = normalizeMemoryScopeId(scope);
    let version = this.state.capture(scopeId, "semantic");
    const check = (): void => {
      if (signal?.aborted || !canWrite()) throw new Error("Memory consolidation is disabled or cancelled");
      this.state.assertVersion(version, true);
    };
    return {
      list: () => {
        check();
        const rows = this.db.transaction(() => {
          check();
          const selected = this.db.prepare(`SELECT ${FIELDS} FROM memories WHERE scope_id IS ? ORDER BY superseded_by IS NOT NULL,created_at,id LIMIT ?`).all(scopeId, limit).map(checkedRow);
          this.state.recordReads("semantic", selected.map(row => ({ entryId: row.id, sessionId: row.session_id, provenance: row.provenance, scopeId, text: row.content })));
          return selected;
        })();
        return rows.map(row => ({ id: row.id, text: row.content, supersededBy: row.superseded_by, createdAt: row.created_at }));
      },
      markSuperseded: async (loserId: string, winnerId: string, input: ResolutionLogEntry) => {
        const parsed = Resolution.safeParse(input);
        if (!parsed.success || parsed.data.loserId !== loserId || parsed.data.winnerId !== winnerId || loserId === winnerId) throw new Error("Memory resolution has invalid identities or metadata");
        const log = parsed.data;
        this.db.transaction(() => {
          check();
          const rawLoser = this.db.prepare(`SELECT ${FIELDS} FROM memories WHERE id=? AND scope_id IS ? AND superseded_by IS NULL`).get(loserId, scopeId);
          const rawWinner = this.db.prepare(`SELECT ${FIELDS} FROM memories WHERE id=? AND scope_id IS ? AND superseded_by IS NULL`).get(winnerId, scopeId);
          if (!rawLoser || !rawWinner) throw new Error("Memory resolution no longer owns both live rows");
          const loser = checkedRow(rawLoser); checkedRow(rawWinner);
          let existing: unknown;
          try { existing = JSON.parse(loser.memory_resolution_log); } catch { throw new Error("Stored memory resolution log is invalid; the rows were preserved"); }
          const previous = z.array(Resolution).max(99).safeParse(existing);
          if (!previous.success) throw new Error("Stored memory resolution log is invalid or full; the rows were preserved");
          this.state.commit(version, () => {
            if (this.db.prepare("UPDATE memories SET superseded_by=?,memory_resolution_log=? WHERE id=? AND scope_id IS ? AND superseded_by IS NULL")
              .run(winnerId, JSON.stringify([...previous.data, log]), loserId, scopeId).changes !== 1) throw new Error("Memory resolution changed before commit");
          }, { destructive: true, compareRevision: true, audit: [{ op: "write", entryId: loserId, text: loser.content, sessionId: loser.session_id,
            provenance: { sessionId: "memory-maintenance", hookKind: "memory.contradiction-sweep" } }] });
          version = this.state.capture(scopeId, "semantic");
        }).immediate();
      },
    };
  }
}
