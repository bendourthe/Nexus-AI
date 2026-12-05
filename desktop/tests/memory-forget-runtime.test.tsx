import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem";
import { ConfirmationGate, CONFIRMATION_TIMEOUT_MS } from "../../modules/coding/tools/ConfirmationGate";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { MemoryForgetCoordinator } from "../sidecar/src/coding/memoryForget";
import {
  CodingMemoryForgetPrepareResponse, CodingMemoryForgetDecisionResponse, CodingMemorySnapshotResponse,
  type CodingMemoryForgetApprovalT,
} from "../sidecar/src/protocol";

const fixtures: Array<{ root: string; memory: MemorySubsystem; ctx: ReturnType<typeof createHandlerContext> }> = [];
async function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-forget-rpc-"));
  const ctx = createHandlerContext({ pid: process.pid, platform: process.platform });
  const { sessionId } = ctx.sessions.start({ modelId: "gemma4:e4b", workspacePath: root });
  const scopeId = ctx.sessions.memoryContext(sessionId).scopeId;
  if (!scopeId) throw new Error("Missing actual workspace identity");
  const memory = new MemorySubsystem({ dbPath: path.join(root, "memory.db"), scopeId, embeddingModel: null,
    localEmbedder: { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async texts => texts.map(() => Float32Array.from([1, 0])) }, hybridMinCorpus: 0 });
  fixtures.push({ root, memory, ctx }); ctx.memoryConfirmation.records = memory;
  if (!memory.memoryStore || !memory.semanticSearch) throw new Error(memory.failureReason ?? "Memory unavailable");
  const row = await memory.memoryStore.save("Forget orchard release control", "fact");
  await memory.memoryStore.save("Other project must survive", "fact", undefined, { scopeId: "other-project" });
  await memory.semanticSearch.initialized;
  const snapshot = CodingMemorySnapshotResponse.parse(await dispatch("coding.memory.snapshot", { sessionId }, ctx));
  const ref = snapshot.snapshot.recordSnapshot?.records.find(record => record.ref.id === row.id)?.ref;
  if (!ref) throw new Error("Public snapshot omitted the actual row");
  const prepare = async () => {
    const response = CodingMemoryForgetPrepareResponse.parse(await dispatch("coding.memory.forget.prepare", { sessionId, ref }, { ...ctx, signal: new AbortController().signal }));
    if (response.state !== "pending") throw new Error("Expected pending actual confirmation");
    return response.approval;
  };
  const decide = async (approval: CodingMemoryForgetApprovalT, decision: "approve" | "reject" | "cancel") => CodingMemoryForgetDecisionResponse.parse(await dispatch("coding.memory.forget.decide", { sessionId, requestId: approval.requestId, argumentHash: approval.argumentHash, decision }, { ...ctx, signal: new AbortController().signal }));
  return { root, ctx, memory, sessionId, scopeId, ref, prepare, decide };
}

afterEach(async () => {
  for (const { ctx, memory } of fixtures) { ctx.memoryConfirmation.coordinator?.dispose(); await Promise.resolve(); memory.close(); }
  for (const { root } of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.useRealTimers(); vi.restoreAllMocks();
});

describe("confirmed Forget public handler and persistent owner", () => {
  it("keeps rejected and cancelled rows, then commits one approved deletion and invalidates live retrieval", async () => {
    const f = await fixture(), store = f.memory.memoryStore, search = f.memory.semanticSearch;
    if (!store || !search) throw new Error("Missing actual store");
    const version = f.memory.readSearchRevision({ scopeId: f.scopeId });
    expect(await search.search("orchard", 10, { scopeId: f.scopeId })).toHaveLength(1);
    for (const decision of ["reject", "cancel"] as const) {
      const approval = await f.prepare();
      expect(await f.decide(approval, decision)).toMatchObject({ accepted: true, state: decision === "reject" ? "rejected" : "cancelled", existed: null });
      expect(f.memory.readSearchRevision({ scopeId: f.scopeId })).toBe(version);
      expect(store.queryAudit({ op: "delete", scopeId: f.scopeId })).toEqual([]);
    }
    const approval = await f.prepare();
    expect(Object.isFrozen(approval.ref)).toBe(false); // Parsed transport copy, not the server's frozen authority.
    expect(await f.decide(approval, "approve")).toEqual({ accepted: true, state: "deleted", existed: true });
    expect(await search.search("orchard", 10, { scopeId: f.scopeId })).toEqual([]);
    expect(store.searchKeyword("Other project", 10, { scopeId: "other-project" })).toHaveLength(1);
    expect(store.queryAudit({ op: "delete", scopeId: f.scopeId })).toHaveLength(1);
    expect(await f.decide(approval, "approve")).toEqual({ accepted: false, state: "unavailable", existed: null });
  });

  it("refuses forged bindings without consuming the genuine confirmation", async () => {
    const f = await fixture(), approval = await f.prepare();
    for (const changed of [{ sessionId: "wrong-session" }, { argumentHash: "0".repeat(64) }]) {
      expect(await dispatch("coding.memory.forget.decide", { sessionId: f.sessionId, requestId: approval.requestId, argumentHash: approval.argumentHash, decision: "approve", ...changed }, f.ctx)).toMatchObject({ accepted: false, state: "unavailable" });
    }
    expect(await f.decide(approval, "reject")).toMatchObject({ state: "rejected" });
    await expect(dispatch("coding.memory.forget.prepare", { sessionId: f.sessionId, ref: { ...f.ref, scopeId: "other-project" } }, f.ctx)).rejects.toThrow(/workspace/);
    await expect(dispatch("coding.memory.forget.prepare", { sessionId: "unknown", ref: f.ref }, f.ctx)).rejects.toThrow();
  });

  it("consumes the first decision exactly once even before its commit microtask runs", async () => {
    const f = await fixture(), approval = await f.prepare();
    const first = f.decide(approval, "reject"), second = f.decide(approval, "approve");
    expect(await second).toMatchObject({ accepted: false, state: "unavailable" });
    expect(await first).toMatchObject({ accepted: true, state: "rejected" });
    expect(f.memory.previewForget(f.ref).existed).toBe(true);
  });

  it("refuses a stale record after approval and cleans the consumed prompt", async () => {
    const f = await fixture(), approval = await f.prepare();
    await f.memory.memoryStore?.save("concurrent new record", "fact");
    await expect(f.decide(approval, "approve")).rejects.toThrow(/changed while/);
    expect(f.ctx.memoryConfirmation.coordinator?.pendingCount).toBe(0);
    expect(f.memory.memoryStore?.queryAudit({ op: "delete", scopeId: f.scopeId })).toEqual([]);
    expect(f.memory.snapshotRecords(f.scopeId).totals.semantic).toBe(2);
  });

  it("expires and disposes pending prompts without mutations or retained timers", async () => {
    const f = await fixture(); vi.useFakeTimers();
    const before = f.memory.readSearchRevision({ scopeId: f.scopeId });
    await f.prepare(); expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CONFIRMATION_TIMEOUT_MS);
    expect(f.ctx.memoryConfirmation.coordinator?.pendingCount).toBe(0); expect(vi.getTimerCount()).toBe(0);
    const approval = await f.prepare(); f.ctx.memoryConfirmation.coordinator?.dispose(); await Promise.resolve(); await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
    expect(await f.decide(approval, "approve")).toMatchObject({ accepted: false, state: "unavailable" });
    expect(f.memory.readSearchRevision({ scopeId: f.scopeId })).toBe(before);
    expect(f.memory.previewForget(f.ref).existed).toBe(true);
  });

  it("rechecks the session scope and refuses a changed owner before commit", async () => {
    const f = await fixture(); let scopeId: string | null = f.scopeId;
    const coordinator = new MemoryForgetCoordinator(() => f.memory, () => ({ scopeId, workspaceLabel: "Owned project" }));
    try {
      const response = coordinator.prepare(f.sessionId, f.ref);
      if (response.state !== "pending") throw new Error("Missing approval");
      expect(Object.isFrozen(response.approval.ref)).toBe(true);
      scopeId = "other-project";
      expect(await coordinator.decide({ sessionId: f.sessionId, requestId: response.approval.requestId, argumentHash: response.approval.argumentHash, decision: "approve" })).toMatchObject({ accepted: false, state: "unavailable" });
      expect(f.memory.previewForget(f.ref).existed).toBe(true);
    } finally { coordinator.dispose(); }
  });

  it("returns absent without creating an approval and rejects malformed decision bodies", async () => {
    const f = await fixture();
    expect(await dispatch("coding.memory.forget.prepare", { sessionId: f.sessionId, ref: { ...f.ref, id: "missing-record" } }, f.ctx)).toEqual({ state: "absent", existed: false });
    expect(f.ctx.memoryConfirmation.coordinator?.pendingCount).toBe(0);
    await expect(dispatch("coding.memory.forget.decide", { sessionId: f.sessionId, approved: true }, f.ctx)).rejects.toThrow();
  });
});

describe("ConfirmationGate boolean permission lifecycle", () => {
  it("clears resolved timers, refuses duplicate identities and handles an unavailable transport", async () => {
    vi.useFakeTimers(); const gate = new ConfirmationGate(() => {});
    const result = gate.request("owned", "Forget selected row");
    await expect(gate.request("owned", "replacement")).resolves.toBe(false);
    gate.resolve("owned", true); await expect(result).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const broken = new ConfirmationGate(() => { throw new Error("transport closed"); });
    await expect(broken.request("broken", "Forget selected row")).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
