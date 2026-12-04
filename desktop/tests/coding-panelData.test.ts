import { describe, expect, it } from "vitest";
import {
  memorySnapshot,
  redactSecrets,
  traceSubscribe,
} from "../sidecar/src/coding/panelData";

describe("panel data", () => {
  it("memorySnapshot projects actual records and preserves durable identity", () => {
    const record = { ref: { id: "actual-row", layer: "semantic", scopeId: "project-a", generation: 2, revision: 3 }, content: "actual content", provenance: { sessionId: "session", hookKind: "lifecycle.tool.post", parentSpanId: "span", toolName: "read_file" } } as const;
    const { snapshot } = memorySnapshot({ scopeId: "project-a", records: [record], totals: { working: 0, episodic: 0, semantic: 1, graph: 0 } });
    expect(Object.keys(snapshot.layers).sort()).toEqual([
      "core",
      "project",
      "recent",
      "working",
    ]);
    expect(snapshot.layers.core).toEqual(["actual content"]);
    expect(snapshot.layers.recent).toEqual([]);
    expect(snapshot.recordSnapshot?.records[0]?.ref).toEqual(record.ref);
    expect(snapshot.provenance?.core).toEqual([{ sessionId: "session", hookKind: "lifecycle.tool.post", toolName: "read_file" }]);
    expect(snapshot.anticipated).toEqual([]);
    expect(snapshot.proposedSkills).toEqual([]);
  });

  it("traceSubscribe redacts AWS keys / OpenAI keys / GitHub PATs", () => {
    const payload = redactSecrets(
      "AWS=AKIAABCDEFGHIJKLMNOP gh=ghp_abcdefghijklmnopqrstuvwxyz openai=sk-aaaabbbbccccddddeeee",
    );
    expect(payload).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(payload).not.toMatch(/ghp_/);
    expect(payload).not.toMatch(/sk-aaaa/);
    expect(payload).toContain("<redacted>");
  });

  it("traceSubscribe has no fabricated default activity", () => {
    expect(traceSubscribe()).toEqual({ events: [] });
  });
});
