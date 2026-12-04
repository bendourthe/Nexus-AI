import { z } from "zod";
import { normalizeMemoryScopeId } from "./scope.js";

const identity = z.string().min(1).max(2048).refine(value => value.trim() === value && !value.includes(String.fromCharCode(0)), "Invalid memory record identity");
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const MemoryRecordLayer = z.enum(["working", "episodic", "semantic", "graph"]);
export const MemoryRecordRef = z.object({
  id: identity,
  layer: MemoryRecordLayer,
  scopeId: identity.nullable().transform(value => normalizeMemoryScopeId(value)),
  generation: revision,
  revision,
  graphKind: z.enum(["entity", "relation"]).optional(),
}).strict().superRefine((value, context) => {
  if ((value.layer === "graph") !== (value.graphKind !== undefined)) context.addIssue({ code: "custom", message: "Graph record kind must match its layer" });
});
export type MemoryRecordRefT = z.infer<typeof MemoryRecordRef>;
export const MemoryRecord = z.object({
  ref: MemoryRecordRef,
  content: z.string().max(4096),
  provenance: z.object({ sessionId: identity, hookKind: identity, toolName: identity.optional(), parentSpanId: identity.optional() }).strict().nullable(),
}).strict();
export type MemoryRecordT = z.infer<typeof MemoryRecord>;
export const MemoryRecordsSnapshot = z.object({
  scopeId: identity.nullable(),
  records: z.array(MemoryRecord).max(800),
  totals: z.object({ working: revision, episodic: revision, semantic: revision, graph: revision }).strict(),
}).strict();
export type MemoryRecordsSnapshotT = z.infer<typeof MemoryRecordsSnapshot>;
