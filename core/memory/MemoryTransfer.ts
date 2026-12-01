import { z } from "zod";

import { normalizeMemoryScopeId } from "./scope.js";

export const MAX_MEMORY_TRANSFER_BYTES = 32 * 1024 * 1024;
export const MAX_MEMORY_TRANSFER_ROWS = 10_000;
export const MAX_MEMORY_TRANSFER_DIMENSIONS = 65_536;
const identifier = z.string().min(1).max(1024).refine(value => value.trim() === value && !value.includes(String.fromCharCode(0)), "Invalid transfer identity");
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const TransferLifecycleSchema = z.object({
  sessionId: identifier, hookKind: identifier, toolName: identifier.optional(), parentSpanId: identifier.optional(),
}).strict();
export const TransferSourceSchema = z.object({
  source: z.enum(["user_stated", "tool_verified", "llm_extracted", "pattern_detected", "consolidated"]),
  sourceSessionId: identifier.nullable(), sourceMessageId: identifier.nullable(),
  timestamp, confidence: z.number().min(0).max(1),
}).strict();
const scope = identifier.nullable().transform(value => normalizeMemoryScopeId(value));
export function validateTransferScope(value: unknown): string | null { return scope.parse(value); }
export const TransferRowSchema = z.object({
  id: identifier, tier: z.literal("semantic"),
  type: z.enum(["decision", "fact", "preference", "file_pattern", "error_resolution"]),
  sessionId: identifier.nullable(), content: z.string().min(1).max(65_536),
  vectorB64: z.string().max(MAX_MEMORY_TRANSFER_DIMENSIONS * 12).nullable(),
  scopeId: scope, provenance: TransferLifecycleSchema.nullable(), sourceProvenance: TransferSourceSchema.nullable(),
  createdAt: timestamp, accessedAt: timestamp, accessCount: timestamp,
  corroborationCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  claimedCorroborationCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  relevanceDecay: z.number().min(0).max(1),
}).strict();
export type MemoryTransferRow = z.infer<typeof TransferRowSchema>;
const HeaderSchema = z.object({
  kind: z.literal("nexus-memory-transfer"), schemaVersion: z.literal(1), partial: z.literal(true),
  includedTiers: z.tuple([z.literal("semantic")]),
  excludedTiers: z.tuple([z.literal("working"), z.literal("episodic"), z.literal("graph")]),
  provenanceTrust: z.literal("unverified-assertions"), vectorEncoding: z.literal("float64-le"),
  scopeId: scope, exportedAt: timestamp, rowCount: z.number().int().min(0).max(MAX_MEMORY_TRANSFER_ROWS),
  vectorDimensions: z.number().int().min(1).max(MAX_MEMORY_TRANSFER_DIMENSIONS).nullable(),
}).strict();
const BundleSchema = z.object({ header: HeaderSchema, rows: z.array(TransferRowSchema).max(MAX_MEMORY_TRANSFER_ROWS) }).strict();
export type MemoryTransferBundle = z.infer<typeof BundleSchema>;
const ImportedClaimSchema = z.object({
  schemaVersion: z.literal(1), provenance: TransferLifecycleSchema.nullable(), sourceProvenance: TransferSourceSchema.nullable(),
  corroborationCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
}).strict();
const StoredImportedSourceSchema = TransferSourceSchema.extend({ importedClaim: ImportedClaimSchema }).strict();

export function decodeTransferVector(value: string | null): Buffer | null {
  if (value === null) return null;
  if (!value || value.length > MAX_MEMORY_TRANSFER_DIMENSIONS * 12 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error("Invalid canonical transfer vector base64");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || !bytes.length || bytes.length % 8 !== 0 || bytes.length / 8 > MAX_MEMORY_TRANSFER_DIMENSIONS) throw new Error("Invalid Float64 transfer vector dimensions");
  for (let offset = 0; offset < bytes.length; offset += 8) {
    const value = bytes.readDoubleLE(offset);
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) throw new Error("Non-finite or unsupported transfer vector value");
  }
  return bytes;
}

export function validateMemoryTransfer(value: unknown): MemoryTransferBundle {
  let bundle: MemoryTransferBundle;
  try { bundle = BundleSchema.parse(value); }
  catch { throw new Error("Memory transfer header or row failed schema validation"); }
  const ids = new Set<string>();
  if (bundle.rows.length !== bundle.header.rowCount) throw new Error("Transfer row count differs from its header");
  let dimensions: number | null = null;
  for (const row of bundle.rows) {
    if (row.scopeId !== bundle.header.scopeId) throw new Error("Cross-scope transfer row refused");
    if (ids.has(row.id)) throw new Error("Duplicate transfer memory ID");
    ids.add(row.id);
    const vector = decodeTransferVector(row.vectorB64);
    if (vector) {
      const size = vector.length / 8;
      if (dimensions !== null && size !== dimensions) throw new Error("Mixed transfer vector dimensions");
      dimensions = size;
    }
  }
  if (dimensions !== bundle.header.vectorDimensions) throw new Error("Transfer vector dimensions differ from its header");
  return bundle;
}

export function createMemoryTransfer(rows: readonly MemoryTransferRow[], scopeId: string | null, exportedAt = Date.now()): MemoryTransferBundle {
  const vector = rows.find(row => row.vectorB64 !== null)?.vectorB64 ?? null;
  return validateMemoryTransfer({ header: { kind: "nexus-memory-transfer", schemaVersion: 1, partial: true,
    includedTiers: ["semantic"], excludedTiers: ["working", "episodic", "graph"], provenanceTrust: "unverified-assertions",
    vectorEncoding: "float64-le", scopeId, exportedAt, rowCount: rows.length, vectorDimensions: vector === null ? null : (decodeTransferVector(vector)?.length ?? 0) / 8 }, rows });
}

export function serializeMemoryTransfer(value: unknown): string {
  const bundle = validateMemoryTransfer(value);
  const text = [JSON.stringify(bundle.header), ...bundle.rows.map(row => JSON.stringify(row))].join(String.fromCharCode(10)) + String.fromCharCode(10);
  if (Buffer.byteLength(text, "utf8") > MAX_MEMORY_TRANSFER_BYTES) throw new Error("Transfer exceeds 32 MiB");
  return text;
}

export function parseMemoryTransfer(text: string): MemoryTransferBundle {
  if (Buffer.byteLength(text, "utf8") > MAX_MEMORY_TRANSFER_BYTES) throw new Error("Transfer exceeds 32 MiB");
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  if (!lines.length || lines.length > MAX_MEMORY_TRANSFER_ROWS + 1 || lines.some(line => !line.trim())) throw new Error("Invalid transfer row boundaries");
  const values = lines.map((line, index): unknown => {
    try { return JSON.parse(line); }
    catch { throw new Error(`Invalid JSON on transfer line ${index + 1}`); }
  });
  return validateMemoryTransfer({ header: values[0], rows: values.slice(1) });
}

/** Preserve assertions as data while preventing imported verification/confidence promotion. */
export function importedSourceRecord(row: MemoryTransferRow, now = Date.now()): z.infer<typeof StoredImportedSourceSchema> {
  return StoredImportedSourceSchema.parse({ source: "llm_extracted", sourceSessionId: null, sourceMessageId: null, timestamp: now, confidence: 0,
    importedClaim: { schemaVersion: 1, provenance: row.provenance, sourceProvenance: row.sourceProvenance, corroborationCount: row.claimedCorroborationCount ?? row.corroborationCount } });
}

export function transferProvenanceClaims(sourceJson: string | null, lifecycleJson: string | null): Pick<MemoryTransferRow, "provenance" | "sourceProvenance" | "claimedCorroborationCount"> {
  const source: unknown = sourceJson === null ? null : JSON.parse(sourceJson);
  if (source && typeof source === "object" && "importedClaim" in source) {
    const archived = StoredImportedSourceSchema.parse(source).importedClaim;
    return { provenance: archived.provenance, sourceProvenance: archived.sourceProvenance, claimedCorroborationCount: archived.corroborationCount };
  }
  return { provenance: TransferLifecycleSchema.nullable().parse(lifecycleJson === null ? null : JSON.parse(lifecycleJson)), sourceProvenance: TransferSourceSchema.nullable().parse(source) };
}
