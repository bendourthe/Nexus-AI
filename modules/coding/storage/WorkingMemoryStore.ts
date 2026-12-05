import type Database from "better-sqlite3";
import type { WorkingMemoryState } from "./MemoryLayers.types.js";
import { MemoryScopeState } from "./MemoryScopeState.js";
import { memoryScopePredicate, normalizeMemoryScopeId, visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import { parseProvenance, serializeProvenance, type LifecycleProvenance } from "../../../core/memory/types.js";
import { z } from "zod";

const WorkingRow = z.object({ state: z.string(), scope_id: z.string().nullable(), provenance: z.string().nullable() }).strict();

export function emptyWorkingState(): WorkingMemoryState {
  return { currentTask: null, openFiles: [], recentErrors: [], architecturalDecisions: [], activeGoals: [], scratchpad: {} };
}

/** Validate the JSON boundary before changing either SQLite or the live state. */
export function copyWorkingState(value: WorkingMemoryState): WorkingMemoryState {
  const text = JSON.stringify(value);
  if (!text) throw new TypeError("Invalid working memory state.");
  const state = JSON.parse(text) as WorkingMemoryState;
  const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every(item => typeof item === "string");
  if (!state || (state.currentTask !== null && typeof state.currentTask !== "string") || !strings(state.openFiles) || !strings(state.activeGoals) || !Array.isArray(state.recentErrors) || !state.recentErrors.every(error => error && typeof error.file === "string" && typeof error.error === "string" && Number.isFinite(error.timestamp)) || !Array.isArray(state.architecturalDecisions) || !state.architecturalDecisions.every(decision => decision && typeof decision.decision === "string" && typeof decision.rationale === "string" && Number.isFinite(decision.timestamp)) || !state.scratchpad || typeof state.scratchpad !== "object" || Array.isArray(state.scratchpad)) throw new TypeError("Invalid working memory state.");
  return state;
}

/** The existing storage connection owns project working state and its revisions. */
export class WorkingMemoryStore {
  private readonly scopeId: string | null;
  private readonly revisions: MemoryScopeState;
  private readonly provenance: string | null;
  private readonly defaultScope: MemoryScopeQuery;

  constructor(private readonly db: Database.Database, scope: MemoryScopeQuery = {}, provenance?: LifecycleProvenance | null) {
    this.scopeId = normalizeMemoryScopeId(scope.scopeId);
    this.defaultScope = { scopeId: this.scopeId, visibleScopes: visibleMemoryScopes(scope) };
    this.provenance = serializeProvenance(provenance);
    this.revisions = new MemoryScopeState(db);
    db.exec(`CREATE TABLE IF NOT EXISTS working_memory (
      scope_key TEXT PRIMARY KEY NOT NULL, scope_id TEXT NULL, state TEXT NOT NULL, provenance TEXT NULL
    )`);
  }

  read(audit = true): WorkingMemoryState {
    const value = this.db.prepare("SELECT state,scope_id,provenance FROM working_memory WHERE scope_key = ? AND scope_id IS ?").get(this.scopeId ?? "", this.scopeId);
    const row = value === undefined ? undefined : WorkingRow.parse(value);
    const state = row ? copyWorkingState(JSON.parse(row.state) as WorkingMemoryState) : emptyWorkingState();
    if (row && audit) this.auditReads([row]);
    return state;
  }

  listVisible(scope: MemoryScopeQuery = this.defaultScope, limit = 20): readonly WorkingMemoryState[] {
    const filter = memoryScopePredicate("scope_id", scope);
    const preferred = normalizeMemoryScopeId(scope.scopeId);
    const rows = this.db.prepare(`SELECT state,scope_id,provenance FROM working_memory WHERE ${filter.sql} ORDER BY (scope_id IS ?) DESC, scope_key LIMIT ?`).all(...filter.params, preferred, limit).map(value => WorkingRow.parse(value));
    const states = rows.map(row => copyWorkingState(JSON.parse(row.state) as WorkingMemoryState));
    this.auditReads(rows);
    return states;
  }

  update(mutate: (state: WorkingMemoryState) => void, destructive = false): WorkingMemoryState {
    return this.revisions.commit(this.revisions.capture(this.scopeId, "working"), () => {
      const state = this.read(false);
      mutate(state);
      const validated = copyWorkingState(state);
      this.db.prepare(`INSERT INTO working_memory(scope_key,scope_id,state,provenance) VALUES (?,?,?,?)
        ON CONFLICT(scope_key) DO UPDATE SET state = excluded.state, provenance = excluded.provenance`)
        .run(this.scopeId ?? "", this.scopeId, JSON.stringify(validated), this.provenance);
      return validated;
    }, { destructive, compareRevision: true, audit: result => [{ op: destructive ? "delete" : "write", entryId: `working:${this.scopeId ?? "root"}`, text: JSON.stringify(result), provenance: parseProvenance(this.provenance) }] });
  }

  getMetadata(): { scopeId: string | null; provenance: LifecycleProvenance | null } {
    const row = this.db.prepare("SELECT provenance FROM working_memory WHERE scope_key = ? AND scope_id IS ?").get(this.scopeId ?? "", this.scopeId) as { provenance: string | null } | undefined;
    return { scopeId: this.scopeId, provenance: parseProvenance(row?.provenance) };
  }

  private auditReads(rows: readonly z.infer<typeof WorkingRow>[]): void {
    this.revisions.recordReads("working", rows.map(row => ({ entryId: `working:${row.scope_id ?? "root"}`, sessionId: null, provenance: row.provenance, text: row.state, scopeId: row.scope_id })));
  }
}
