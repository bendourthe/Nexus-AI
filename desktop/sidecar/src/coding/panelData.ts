// Live persistent Memory and Activity panel projections.

import type {
  CodingMemorySnapshotResponseT,
  CodingTraceSubscribeResponseT,
  MemorySnapshotT,
  MemoryEntryProvenanceT,
} from "../protocol.js";
import type { MemoryRecordsSnapshotT } from "../../../../core/memory/records.js";

import { redactSecrets as redactSharedSecrets } from "../../../../core/observability/redactSecrets.js";

const REDACTED_TOKEN = "<redacted>";
const SECRET_PATTERNS: readonly RegExp[] = [
  /AKIA[0-9A-Z]{16}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
];

export function redactSecrets(input: string): string {
  let out = redactSharedSecrets(input);
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, REDACTED_TOKEN);
  }
  return out;
}

export function memorySnapshot(records: MemoryRecordsSnapshotT): CodingMemorySnapshotResponseT {
  const layers: MemorySnapshotT["layers"] = { core: [], recent: [], working: [], project: [] };
  const provenance: Record<keyof MemorySnapshotT["layers"], Array<MemoryEntryProvenanceT | null>> = { core: [], recent: [], working: [], project: [] };
  const keys = { working: "working", episodic: "recent", semantic: "core", graph: "project" } as const;
  for (const record of records.records) {
    const key = keys[record.ref.layer], source = record.provenance;
    layers[key].push(record.content);
    provenance[key].push(source ? { hookKind: source.hookKind, sessionId: source.sessionId, ...(source.toolName !== undefined ? { toolName: source.toolName } : {}) } : null);
  }
  return { snapshot: { layers, anticipated: [], proposedSkills: [], provenance, recordSnapshot: records } };
}

export function traceSubscribe(events: CodingTraceSubscribeResponseT["events"] = []): CodingTraceSubscribeResponseT {
  return { events };
}
