import { z } from "zod";

export const MEMORY_COMPRESSION_KEY = "nexus.memory.compression.enabled";
export const MEMORY_CONSOLIDATION_KEY = "nexus.memory.consolidation.enabled";
export const MemoryWorkerId = z.enum(["memory.warm-rebuild", "memory.decay-sweep", "memory.contradiction-sweep"]);
export type MemoryWorkerIdT = z.infer<typeof MemoryWorkerId>;
const time = z.number().int().nonnegative().safe().nullable();
export const MemoryWorkerStatus = z.object({ id: MemoryWorkerId,
  state: z.enum(["queued", "running", "ready", "disabled", "failed", "cancelled"]),
  message: z.string().max(2048), lastStartedAt: time, lastFinishedAt: time }).strict();
export type MemoryWorkerStatusT = z.infer<typeof MemoryWorkerStatus>;
export const MemoryMaintenanceSnapshot = z.object({ consolidationEnabled: z.boolean(), workers: z.array(MemoryWorkerStatus).length(3) }).strict();
export type MemoryMaintenanceSnapshotT = z.infer<typeof MemoryMaintenanceSnapshot>;
