import type Database from "better-sqlite3";
import { z } from "zod";
import { MemoryAuditFilterSchema, normalizeMemoryAuditRow, type MemoryAuditFilter, type MemoryAuditLog, type MemoryAuditRow } from "../../../core/memory/MemoryAuditLog.js";
import { normalizeMemoryScopeId } from "../../../core/memory/scope.js";

const Version = z.object({ version: z.number().int().positive() }).strict();
const Count = z.object({ count: z.number().int().nonnegative().safe() }).strict();

/** Uses the memory owner's connection; this class never opens a database. */
export class MemoryAuditStore implements MemoryAuditLog {
  private readonly insert: Database.Statement;
  constructor(private readonly db: Database.Database) {
    db.transaction(() => {
    const metadata = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_audit_schema'").get();
    const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_audit_log'").get();
    if (metadata) {
      const row = Version.parse(db.prepare("SELECT version FROM memory_audit_schema WHERE id = 1").get());
      if (row.version !== 1 || !existing) throw new Error("Memory audit schema is unsupported or incomplete. Restore its database before retrying.");
      // Resolve required columns now rather than claiming an unavailable log is empty.
      db.prepare("SELECT timestamp,op,tier,entry_id,session_id,hook_kind,tool_name,text_preview,scope_id FROM memory_audit_log LIMIT 0").all();
    } else {
      if (existing) throw new Error("Unversioned memory audit data needs an explicit migration; existing rows were preserved.");
        db.exec(`CREATE TABLE memory_audit_schema (id INTEGER PRIMARY KEY CHECK(id = 1), version INTEGER NOT NULL);
          CREATE TABLE memory_audit_log (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp INTEGER NOT NULL, op TEXT NOT NULL CHECK(op IN ('write','read','delete')),
            tier TEXT NOT NULL CHECK(tier IN ('working','episodic','semantic','graph')),
            entry_id TEXT NOT NULL, session_id TEXT NULL, hook_kind TEXT NULL,
            tool_name TEXT NULL, text_preview TEXT NOT NULL, scope_id TEXT NULL
          );
          CREATE INDEX memory_audit_scope_time ON memory_audit_log(scope_id,timestamp,sequence);
          CREATE INDEX memory_audit_session ON memory_audit_log(session_id,sequence);
          INSERT INTO memory_audit_schema(id,version) VALUES(1,1)`);
    }
    }).immediate();
    this.insert = db.prepare(`INSERT INTO memory_audit_log(timestamp,op,tier,entry_id,session_id,hook_kind,tool_name,text_preview,scope_id)
      VALUES(?,?,?,?,?,?,?,?,?)`);
  }

  append(input: MemoryAuditRow): void {
    const row = normalizeMemoryAuditRow(input);
    this.insert.run(row.timestamp,row.op,row.tier,row.entryId,row.sessionId,row.hookKind,row.toolName,row.textPreview,row.scopeId);
  }

  query(input: MemoryAuditFilter = {}): readonly MemoryAuditRow[] {
    const filter = MemoryAuditFilterSchema.parse(input);
    const where = ["scope_id IS ?"];
    const parameters: (string | number | null)[] = [normalizeMemoryScopeId(filter.scopeId)];
    if (filter.sinceMs !== undefined) { where.push("timestamp >= ?"); parameters.push(filter.sinceMs); }
    if (filter.untilMs !== undefined) { where.push("timestamp <= ?"); parameters.push(filter.untilMs); }
    if (filter.tier !== undefined) { where.push("tier = ?"); parameters.push(filter.tier); }
    if (filter.op !== undefined) { where.push("op = ?"); parameters.push(filter.op); }
    if (filter.sessionId !== undefined) { where.push("session_id = ?"); parameters.push(filter.sessionId); }
    parameters.push(filter.limit ?? -1);
    return this.db.prepare(`SELECT timestamp,op,tier,entry_id AS entryId,session_id AS sessionId,hook_kind AS hookKind,tool_name AS toolName,text_preview AS textPreview,scope_id AS scopeId
      FROM memory_audit_log WHERE ${where.join(" AND ")} ORDER BY sequence LIMIT ?`).all(...parameters).map(normalizeMemoryAuditRow);
  }

  size(): number {
    return Count.parse(this.db.prepare("SELECT COUNT(*) AS count FROM memory_audit_log WHERE scope_id IS NULL").get()).count;
  }

  clear(): void {
    throw new Error("Durable memory audit rows are append-only.");
  }
}
