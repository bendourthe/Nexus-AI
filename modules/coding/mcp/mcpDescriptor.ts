// v2.17.0 T006 (DF-248) -- byte-bound identity of an MCP tool descriptor.
//
// An operator who pins `mcp:server/tool@sha256:<hash>` trusts that tool's
// read-only annotation only for the exact descriptor they reviewed. The hash
// covers the raw name, description, input schema and annotations the server
// reported (before local sanitizing), serialized with sorted keys so the same
// descriptor always yields the same hash.

import { createHash } from "node:crypto";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonical(entry);
    }
    return sorted;
  }
  return value;
}

export interface RawMcpToolDescriptor {
  readonly name: string;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly annotations?: unknown;
}

/** SHA-256 (hex) of the canonical JSON of the server-reported descriptor. */
export function mcpDescriptorSha256(tool: RawMcpToolDescriptor): string {
  const descriptor = canonical({
    name: tool.name,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    annotations: tool.annotations ?? null,
  });
  return createHash("sha256").update(JSON.stringify(descriptor), "utf8").digest("hex");
}

/** True only when the descriptor's annotations declare `readOnlyHint: true`. */
export function mcpReadOnlyHint(tool: RawMcpToolDescriptor): boolean {
  const annotations = tool.annotations;
  return annotations !== null && typeof annotations === "object" &&
    (annotations as Record<string, unknown>)["readOnlyHint"] === true;
}
