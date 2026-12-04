import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  createMemoryTransfer, decodeTransferVector, importedSourceRecord, MAX_MEMORY_TRANSFER_DIMENSIONS,
  MAX_MEMORY_TRANSFER_ROWS, serializeMemoryTransfer, transferProvenanceClaims, TransferRowSchema,
  validateMemoryTransfer, type MemoryTransferBundle,
} from "../../../core/memory/MemoryTransfer.js";
import { normalizeMemoryScopeId } from "../../../core/memory/scope.js";
import type { ScopeId } from "../../../core/memory/MemoryHub.js";
import { MemoryScopeState, type MemoryScopeVersion } from "./MemoryScopeState.js";

const SqlRowSchema = TransferRowSchema.omit({ vectorB64: true, provenance: true, sourceProvenance: true }).extend({
  embedding: z.instanceof(Buffer).nullable(), provenance: z.string().nullable(), sourceProvenance: z.string().nullable(),
});
const SELECT_ROWS = `SELECT id,'semantic' AS tier,type,session_id AS sessionId,content,embedding,
  scope_id AS scopeId,provenance,source_provenance AS sourceProvenance,created_at AS createdAt,
  accessed_at AS accessedAt,access_count AS accessCount,corroboration_count AS corroborationCount,
  relevance_decay AS relevanceDecay FROM memories`;

export interface MemoryTransferPreview {
  readonly scopeId: ScopeId;
  readonly rowCount: number;
  readonly version: MemoryScopeVersion;
  readonly partial: true;
  readonly includedTiers: readonly ["semantic"];
  readonly excludedTiers: readonly ["working", "episodic", "graph"];
}

/** Uses the canonical owner's connection and transaction/revision/audit port. */
export class MemoryTransferStore {
  constructor(
    private readonly db: Database.Database,
    private readonly scopes: MemoryScopeState,
    private readonly invalidateAfterCommit: () => void,
  ) {}

  export(scopeId: ScopeId, sinceMs?: number): MemoryTransferBundle {
    scopeId = normalizeMemoryScopeId(scopeId);
    if (sinceMs !== undefined && (!Number.isSafeInteger(sinceMs) || sinceMs < 0)) throw new Error("Invalid transfer export time filter");
    return this.db.transaction(() => {
      const raw = this.db.prepare(`${SELECT_ROWS} WHERE scope_id IS ? AND superseded_by IS NULL AND created_at >= ? ORDER BY id LIMIT ?`)
        .all(scopeId, sinceMs ?? 0, MAX_MEMORY_TRANSFER_ROWS + 1);
      if (raw.length > MAX_MEMORY_TRANSFER_ROWS) throw new Error("Transfer exceeds 10000 rows; narrow the scope or time filter");
      const sqlRows = raw.map(row => {
        try { return SqlRowSchema.parse(row); }
        catch { throw new Error("Stored memory row failed transfer validation; repair the row before exporting"); }
      });
      const rows = sqlRows.map(row => {
        const { embedding, provenance, sourceProvenance, ...fields } = row;
        try { return TransferRowSchema.parse({ ...fields, vectorB64: embedding?.toString("base64") ?? null, ...transferProvenanceClaims(sourceProvenance, provenance) }); }
        catch { throw new Error("Stored memory provenance failed transfer validation; repair the row before exporting"); }
      });
      const bundle = createMemoryTransfer(rows, scopeId);
      serializeMemoryTransfer(bundle); // Enforce the byte bound before durable read auditing.
      this.scopes.recordReads("semantic", sqlRows.map(row => ({ entryId: row.id, sessionId: row.sessionId, provenance: row.provenance, scopeId: row.scopeId, text: row.content })));
      return bundle;
    })();
  }

  preview(value: unknown, scopeId: ScopeId): MemoryTransferPreview {
    const bundle = this.checked(value, scopeId);
    return this.db.transaction((): MemoryTransferPreview => {
      this.assertDestination(bundle);
      return { scopeId: bundle.header.scopeId, rowCount: bundle.rows.length, version: this.scopes.capture(bundle.header.scopeId, "semantic"),
        partial: true, includedTiers: ["semantic"], excludedTiers: ["working", "episodic", "graph"] };
    })();
  }

  import(value: unknown, options: { readonly scopeId: ScopeId; readonly expectedVersion: MemoryScopeVersion; readonly authorized: boolean }): number {
    const bundle = this.checked(value, options.scopeId);
    if (options.authorized !== true) throw new Error("Memory import requires explicit mutation authorization");
    if (options.expectedVersion?.scopeId !== bundle.header.scopeId || options.expectedVersion?.layer !== "semantic") throw new Error("Memory import version belongs to a different scope or tier");
    if (!bundle.rows.length) {
      this.scopes.assertVersion(options.expectedVersion, true);
      this.assertDestination(bundle);
      return 0;
    }
    const lifecycle = { sessionId: `memory-import-${randomUUID()}`, hookKind: "memory.import", toolName: "nexus memory import" };
    const now = Date.now();
    const inserted = this.scopes.commit(options.expectedVersion, () => {
      this.assertDestination(bundle);
      if (!bundle.rows.length) return 0;
      const insert = this.db.prepare(`INSERT INTO memories(id,session_id,content,type,embedding,created_at,accessed_at,
        access_count,relevance_decay,corroboration_count,provenance,scope_id,source_provenance) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const row of bundle.rows) insert.run(row.id, row.sessionId, row.content, row.type, decodeTransferVector(row.vectorB64),
        row.createdAt, row.accessedAt, row.accessCount, row.relevanceDecay, 1,
        JSON.stringify(lifecycle), row.scopeId, JSON.stringify(importedSourceRecord(row, now)));
      return bundle.rows.length;
    }, { compareRevision: true, audit: bundle.rows.map(row => ({ op: "write", entryId: row.id, sessionId: lifecycle.sessionId, provenance: lifecycle, text: row.content })) });
    this.invalidateAfterCommit();
    return inserted;
  }

  private checked(value: unknown, scopeId: ScopeId): MemoryTransferBundle {
    const bundle = validateMemoryTransfer(value);
    serializeMemoryTransfer(bundle);
    if (bundle.header.scopeId !== normalizeMemoryScopeId(scopeId)) throw new Error("Transfer scope differs from the explicit destination scope");
    return bundle;
  }

  private assertDestination(bundle: MemoryTransferBundle): void {
    const collision = this.db.prepare("SELECT id FROM memories WHERE id = ?");
    for (const row of bundle.rows) if (collision.get(row.id) !== undefined) throw new Error("Memory transfer ID already exists in the destination");
    const sizes = z.array(z.object({ bytes: z.number().int().min(1).max(MAX_MEMORY_TRANSFER_DIMENSIONS * 8) }).strict()).parse(
      this.db.prepare("SELECT DISTINCT length(embedding) AS bytes FROM memories WHERE scope_id IS ? AND embedding IS NOT NULL").all(bundle.header.scopeId),
    );
    if (sizes.length > 1 || sizes.some(row => row.bytes % 8 !== 0)) throw new Error("Destination has inconsistent vector dimensions; repair before importing");
    if (bundle.header.vectorDimensions !== null && sizes[0] && sizes[0].bytes / 8 !== bundle.header.vectorDimensions) throw new Error("Transfer vector dimensions differ from the destination");
  }
}
