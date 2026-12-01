import type Database from "better-sqlite3";
import { z } from "zod";
import {
  MemoryRecord, MemoryRecordRef, MemoryRecordsSnapshot, MemoryRecordLayer,
  type MemoryRecordRefT, type MemoryRecordT, type MemoryRecordsSnapshotT,
} from "../../../core/memory/records.js";
import { normalizeMemoryScopeId, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import type { ScopeId } from "../../../core/memory/MemoryHub.js";
import { parseProvenance } from "../../../core/memory/types.js";
import { redactSecrets } from "../../../core/observability/redactSecrets.js";
import { MemoryScopeState, type MemoryAuditIntent, type MemoryScopeVersion } from "./MemoryScopeState.js";

const Raw = z.object({ id: z.string(), content: z.string(), sessionId: z.string().nullable(), scopeId: z.string().nullable(), provenance: z.string().nullable(), graphKind: z.enum(["entity", "relation"]).nullable() }).strict();
type RawRecord = z.infer<typeof Raw>;
type Layer = MemoryRecordRefT["layer"];
const FIELDS = "id,content,session_id AS sessionId,scope_id AS scopeId,provenance,NULL AS graphKind";
const QUERIES: Record<Layer, string> = {
  semantic: `SELECT ${FIELDS} FROM memories WHERE scope_id IS ? AND superseded_by IS NULL ORDER BY created_at DESC,id LIMIT ?`,
  episodic: "SELECT id,action||': '||context AS content,session_id AS sessionId,scope_id AS scopeId,provenance,NULL AS graphKind FROM episodic_events WHERE scope_id IS ? ORDER BY timestamp DESC,id LIMIT ?",
  working: "SELECT scope_key AS id,state AS content,NULL AS sessionId,scope_id AS scopeId,provenance,NULL AS graphKind FROM working_memory WHERE scope_id IS ? ORDER BY scope_key LIMIT ?",
  graph: `SELECT id,content,NULL AS sessionId,scopeId,provenance,graphKind FROM (
    SELECT id,name||' ('||type||')' AS content,scope_id AS scopeId,provenance,'entity' AS graphKind,last_seen_at AS seen FROM graph_entities WHERE scope_id IS ?
    UNION ALL
    SELECT r.id,COALESCE(s.name,'[unavailable]')||' -'||r.type||'-> '||COALESCE(t.name,'[unavailable]'),r.scope_id,r.provenance,'relation',r.last_seen_at
      FROM graph_relations r LEFT JOIN graph_entities s ON s.id=r.source_id AND s.scope_id IS r.scope_id
      LEFT JOIN graph_entities t ON t.id=r.target_id AND t.scope_id IS r.scope_id WHERE r.scope_id IS ?
    ) ORDER BY seen DESC,id LIMIT ?`,
};

/** Four-layer individual records on the canonical subsystem connection. */
export class MemoryRecordStore {
  private readonly revisions: MemoryScopeState;
  constructor(private readonly db: Database.Database) { this.revisions = new MemoryScopeState(db); }

  snapshot(scope: ScopeId, limit = 100): MemoryRecordsSnapshotT {
    const scopeId = normalizeMemoryScopeId(scope);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Memory snapshot limit must be from 1 to 200");
    return this.db.transaction(() => {
      const records: MemoryRecordT[] = [];
      const totals = { working: 0, episodic: 0, semantic: 0, graph: 0 };
      for (const layer of ["working", "episodic", "semantic", "graph"] as const) {
        const version = this.revisions.capture(scopeId, layer);
        const rows = (layer === "graph" ? this.db.prepare(QUERIES.graph).all(scopeId, scopeId, limit) : this.db.prepare(QUERIES[layer]).all(scopeId, limit)).map(row => Raw.parse(row));
        const countQuery = layer === "graph" ? "SELECT (SELECT count(*) FROM graph_entities WHERE scope_id IS ?) + (SELECT count(*) FROM graph_relations WHERE scope_id IS ?) AS total" :
          layer === "working" ? "SELECT count(*) AS total FROM working_memory WHERE scope_id IS ?" :
          layer === "episodic" ? "SELECT count(*) AS total FROM episodic_events WHERE scope_id IS ?" : "SELECT count(*) AS total FROM memories WHERE scope_id IS ? AND superseded_by IS NULL";
        totals[layer] = z.object({ total: z.number().int().nonnegative() }).parse(layer === "graph" ? this.db.prepare(countQuery).get(scopeId, scopeId) : this.db.prepare(countQuery).get(scopeId)).total;
        for (const row of rows) {
          if (row.scopeId !== scopeId || (layer === "working" && row.id !== (scopeId ?? ""))) throw new Error("Stored memory identity does not match its scope");
          records.push(MemoryRecord.parse({ ref: { ...version, id: layer === "working" ? `working:${scopeId ?? "root"}` : row.id,
            ...(row.graphKind ? { graphKind: row.graphKind } : {}) }, content: redactSecrets(row.content).slice(0, 4096), provenance: parseProvenance(row.provenance) }));
        }
        this.revisions.recordReads(layer, rows.map(row => ({ entryId: layer === "working" ? `working:${scopeId ?? "root"}` : row.id, sessionId: row.sessionId, provenance: row.provenance, scopeId, text: row.content })));
      }
      return MemoryRecordsSnapshot.parse({ scopeId, records, totals });
    })();
  }

  revision(scope: MemoryScopeQuery): string {
    return this.db.transaction(() => JSON.stringify(MemoryRecordLayer.options.map(layer => this.revisions.token(scope, layer))))();
  }

  preview(value: unknown): { ref: MemoryRecordRefT; existed: boolean; affectedRecords: number } {
    const ref = MemoryRecordRef.parse(value);
    return this.db.transaction(() => {
      this.revisions.assertVersion(this.version(ref), true);
      const row = this.owned(ref);
      return { ref, existed: row !== null, affectedRecords: row ? 1 + this.related(ref).length : 0 };
    })();
  }

  forget(value: unknown, authorized: boolean): boolean {
    const ref = MemoryRecordRef.parse(value);
    if (authorized !== true) throw new Error("Memory Forget requires confirmation");
    return this.db.transaction(() => {
      const version = this.version(ref);
      this.revisions.assertVersion(version, true);
      const row = this.owned(ref);
      if (!row) return false;
      const related = this.related(ref);
      const intents: MemoryAuditIntent[] = [row, ...related].map(record => ({ op: "delete", entryId: ref.layer === "working" ? ref.id : record.id,
        sessionId: record.sessionId, provenance: parseProvenance(record.provenance), text: record.content }));
      return this.revisions.commit(version, () => {
        if (ref.layer === "graph" && ref.graphKind === "entity") this.db.prepare("DELETE FROM graph_relations WHERE (source_id = ? OR target_id = ?) AND scope_id IS ?").run(ref.id, ref.id, ref.scopeId);
        const result = ref.layer === "working" ? this.db.prepare("DELETE FROM working_memory WHERE scope_key = ? AND scope_id IS ?").run(ref.scopeId ?? "", ref.scopeId) :
          ref.layer === "semantic" ? this.db.prepare("DELETE FROM memories WHERE id = ? AND scope_id IS ?").run(ref.id, ref.scopeId) :
          ref.layer === "episodic" ? this.db.prepare("DELETE FROM episodic_events WHERE id = ? AND scope_id IS ?").run(ref.id, ref.scopeId) :
          ref.graphKind === "entity" ? this.db.prepare("DELETE FROM graph_entities WHERE id = ? AND scope_id IS ?").run(ref.id, ref.scopeId) :
          this.db.prepare("DELETE FROM graph_relations WHERE id = ? AND scope_id IS ?").run(ref.id, ref.scopeId);
        if (result.changes !== 1) throw new Error("Memory record changed; refresh before Forget");
        return true;
      }, { destructive: true, compareRevision: true, audit: intents });
    }).immediate();
  }

  private version(ref: MemoryRecordRefT): MemoryScopeVersion { return { scopeId: ref.scopeId, layer: ref.layer, generation: ref.generation, revision: ref.revision }; }

  private owned(ref: MemoryRecordRefT): RawRecord | null {
    let value: unknown;
    if (ref.layer === "working") {
      if (ref.id !== `working:${ref.scopeId ?? "root"}`) throw new Error("Working record identity differs from its scope");
      value = this.db.prepare("SELECT scope_key AS id,state AS content,NULL AS sessionId,scope_id AS scopeId,provenance,NULL AS graphKind FROM working_memory WHERE scope_key = ? AND scope_id IS ?").get(ref.scopeId ?? "", ref.scopeId);
    } else if (ref.layer === "semantic") value = this.db.prepare(`SELECT ${FIELDS} FROM memories WHERE id = ? AND scope_id IS ? AND superseded_by IS NULL`).get(ref.id, ref.scopeId);
    else if (ref.layer === "episodic") value = this.db.prepare("SELECT id,context AS content,session_id AS sessionId,scope_id AS scopeId,provenance,NULL AS graphKind FROM episodic_events WHERE id = ? AND scope_id IS ?").get(ref.id, ref.scopeId);
    else if (ref.graphKind === "entity") value = this.db.prepare("SELECT id,name AS content,NULL AS sessionId,scope_id AS scopeId,provenance,'entity' AS graphKind FROM graph_entities WHERE id = ? AND scope_id IS ?").get(ref.id, ref.scopeId);
    else value = this.db.prepare("SELECT id,type AS content,NULL AS sessionId,scope_id AS scopeId,provenance,'relation' AS graphKind FROM graph_relations WHERE id = ? AND scope_id IS ?").get(ref.id, ref.scopeId);
    return value === undefined ? null : Raw.parse(value);
  }

  private related(ref: MemoryRecordRefT): RawRecord[] {
    if (ref.layer !== "graph" || ref.graphKind !== "entity") return [];
    const rows = this.db.prepare("SELECT id,type AS content,NULL AS sessionId,scope_id AS scopeId,provenance,'relation' AS graphKind FROM graph_relations WHERE source_id = ? OR target_id = ?").all(ref.id, ref.id).map(row => Raw.parse(row));
    if (rows.some(row => row.scopeId !== ref.scopeId)) throw new Error("Graph record has cross-scope relationships; repair before Forget");
    return rows;
  }
}
