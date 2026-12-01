import type Database from "better-sqlite3";
import { normalizeMemoryScopeId, visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import type { ScopeId } from "../../../core/memory/MemoryHub.js";
import type { MemoryLayerId } from "./MemoryLayers.types.js";
import { MemoryAuditStore } from "./MemoryAuditStore.js";
import type { MemoryAuditOp } from "../../../core/memory/MemoryAuditLog.js";
import { parseProvenance, type LifecycleProvenance } from "../../../core/memory/types.js";
import { z } from "zod";

export interface MemoryAuditIntent {
  readonly op: MemoryAuditOp;
  readonly entryId: string;
  readonly text?: string;
  readonly sessionId?: string | null;
  readonly provenance?: LifecycleProvenance | null;
}

const AuditIdentity = z.object({ entryId: z.string().min(1), sessionId: z.string().nullable(), provenance: z.string().nullable(), text: z.string().optional() }).strict();
const AuditReadIdentity = AuditIdentity.extend({ scopeId: z.string().nullable() });
export function auditIntentsFromRows(op: MemoryAuditOp, rows: readonly unknown[]): MemoryAuditIntent[] {
  return rows.map(value => {
    const row = AuditIdentity.parse(value);
    return { op, entryId: row.entryId, sessionId: row.sessionId, provenance: parseProvenance(row.provenance), text: row.text };
  });
}

export interface MemoryScopeVersion {
  readonly scopeId: ScopeId;
  readonly layer: MemoryLayerId;
  readonly generation: number;
  readonly revision: number;
}

/** SQLite owns revisions and forget generations; asynchronous producers capture before awaiting. */
export class MemoryScopeState {
  readonly audit: MemoryAuditStore;
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS memory_scope_state (
      scope_key TEXT NOT NULL, layer TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(scope_key,layer)
    )`);
    this.audit = new MemoryAuditStore(db);
  }

  capture(scopeId: ScopeId | undefined, layer: MemoryLayerId): MemoryScopeVersion {
    scopeId = normalizeMemoryScopeId(scopeId);
    const row = this.db.prepare("SELECT generation,revision FROM memory_scope_state WHERE scope_key = ? AND layer = ?").get(scopeId ?? "", layer) as { generation: number; revision: number } | undefined;
    if (row && (!Number.isSafeInteger(row.generation) || row.generation < 0 || !Number.isSafeInteger(row.revision) || row.revision < 0)) throw new Error("Invalid persisted memory scope revision.");
    return { scopeId, layer, generation: row?.generation ?? 0, revision: row?.revision ?? 0 };
  }

  commit<T>(version: MemoryScopeVersion, mutate: () => T, options: { destructive?: boolean; compareRevision?: boolean; audit?: readonly MemoryAuditIntent[] | ((result: T) => readonly MemoryAuditIntent[]) } = {}): T {
    this.assertVersion(version);
    return this.db.transaction(() => {
      const current = this.capture(version.scopeId, version.layer);
      if (current.generation !== version.generation || (options.compareRevision && current.revision !== version.revision)) {
        throw new Error("Memory scope changed while the operation was pending; retry from the current state.");
      }
      if (!Number.isSafeInteger(current.revision + 1) || !Number.isSafeInteger(current.generation + (options.destructive ? 1 : 0))) throw new Error("Memory revision limit reached; no changes were written. Repair the memory database before retrying.");
      const result = mutate();
      if (result && typeof result === "object" && "then" in result && typeof result.then === "function") throw new TypeError("Memory mutation callbacks must be synchronous.");
      const audit = typeof options.audit === "function" ? options.audit(result) : options.audit ?? [];
      for (const intent of audit) this.recordAudit(version, intent);
      this.db.prepare(`INSERT INTO memory_scope_state(scope_key,layer,generation,revision) VALUES (?,?,?,1)
        ON CONFLICT(scope_key,layer) DO UPDATE SET generation = excluded.generation, revision = revision + 1`)
        .run(version.scopeId ?? "", version.layer, current.generation + (options.destructive ? 1 : 0));
      return result;
    })();
  }

  recordAudit(version: Pick<MemoryScopeVersion, "scopeId" | "layer">, intent: MemoryAuditIntent): void {
    this.audit.append({ timestamp: Date.now(), op: intent.op, tier: version.layer, entryId: intent.entryId, textPreview: intent.text ?? "", sessionId: intent.sessionId ?? intent.provenance?.sessionId ?? null, hookKind: intent.provenance?.hookKind ?? null, toolName: intent.provenance?.toolName ?? null, scopeId: version.scopeId });
  }

  recordReads(layer: MemoryLayerId, rows: readonly unknown[]): void {
    this.db.transaction(() => {
      for (const value of rows) {
        const row = AuditReadIdentity.parse(value);
        this.recordAudit({ layer, scopeId: normalizeMemoryScopeId(row.scopeId) }, { op: "read", entryId: row.entryId, sessionId: row.sessionId, provenance: parseProvenance(row.provenance), text: row.text });
      }
    })();
  }

  assertVersion(version: MemoryScopeVersion, compareRevision = false): void {
    if (!version || !["working", "episodic", "semantic", "graph"].includes(version.layer) || !Number.isSafeInteger(version.generation) || version.generation < 0 || !Number.isSafeInteger(version.revision) || version.revision < 0) throw new TypeError("Invalid memory scope revision.");
    const current = this.capture(version.scopeId, version.layer);
    if (current.generation !== version.generation || (compareRevision && current.revision !== version.revision)) throw new Error("Memory scope changed while the operation was pending; retry from the current state.");
  }

  token(scope: MemoryScopeQuery, layer: MemoryLayerId): string {
    const keys = visibleMemoryScopes(scope).map(id => id ?? "").sort();
    const rows = this.db.prepare(`SELECT scope_key,generation,revision FROM memory_scope_state WHERE layer = ? AND scope_key IN (${keys.map(() => "?").join(",")}) ORDER BY scope_key`).all(layer, ...keys);
    for (const row of rows) {
      if (!row || typeof row !== "object" || !("scope_key" in row) || typeof row.scope_key !== "string" || !("generation" in row) || typeof row.generation !== "number" || !Number.isSafeInteger(row.generation) || row.generation < 0 || !("revision" in row) || typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0) throw new Error("Invalid persisted memory scope revision. Repair the memory database before retrying.");
    }
    return JSON.stringify({ keys, rows });
  }

  revision(layer: MemoryLayerId): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(revision),0) AS revision FROM memory_scope_state WHERE layer = ?").get(layer) as { revision: number };
    return row.revision;
  }
}
