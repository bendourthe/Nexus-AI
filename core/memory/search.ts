import { z } from "zod";
import { normalizeMemoryScopeId } from "./scope.js";

const Scope = z.string().nullable().refine(value => {
  try { normalizeMemoryScopeId(value); return true; } catch { return false; }
}, "Invalid memory scope");

export const MemoryRetrieveRequest = z.object({
  query: z.string().max(32_768),
  limit: z.number().int().min(1).max(20).optional(),
  scopeId: Scope.optional(),
}).strict();

export const MemoryRetrieveHit = z.object({
  id: z.string().min(1),
  content: z.string(),
  source: z.string().optional(),
  capturedAt: z.string().datetime(),
  scopeId: Scope.optional(),
  layer: z.enum(["semantic", "episodic"]),
  score: z.number().finite(),
  origin: z.object({
    source: z.string().min(1),
    confidence: z.number().finite().min(0).max(1).nullable(),
    sourceSessionId: z.string().nullable(),
    sourceMessageId: z.string().nullable(),
  }).strict(),
}).strict();

export const MemoryRetrieveResponse = z.object({ hits: z.array(MemoryRetrieveHit).max(20) }).strict();
export type MemoryRetrieveHitT = z.infer<typeof MemoryRetrieveHit>;
