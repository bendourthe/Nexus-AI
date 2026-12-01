import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useMemoryForget } from "../src/modules/coding/useMemoryForget";
import { setInvokeOverride, clearInvokeOverride } from "../src/lib/ipc";
import { CodingMemoryForgetApproval, type MemorySnapshotT } from "../sidecar/src/protocol";
import type { MemoryRecordRefT } from "../../core/memory/records";

const ref: MemoryRecordRefT = { id: "owned-record", layer: "semantic", scopeId: "project-a", generation: 0, revision: 1 };
const snapshot: MemorySnapshotT = { layers: { core: ["owned memory"], recent: [], working: [], project: [] }, anticipated: [], proposedSkills: [],
  recordSnapshot: { scopeId: "project-a", records: [{ ref, content: "owned memory", provenance: null }], totals: { semantic: 1, working: 0, episodic: 0, graph: 0 } } };
const approval = CodingMemoryForgetApproval.parse({ sessionId: "session-a", requestId: "07be975e-28d5-4ca7-9caa-67bba9daaedf", ref, argumentHash: "a".repeat(64), expiresAt: Date.now() + 60_000, description: "Forget selected memory?", detail: "Deletes one persistent record", affectedRecords: 1 });
afterEach(() => { cleanup(); clearInvokeOverride(); });

describe("Memory view permission ownership controls", () => {
  it("cancels a pending permission on view departure without hiding or deleting the row", async () => {
    const decisions: unknown[] = [];
    setInvokeOverride(async (_command, args) => {
      if (args?.method === "coding.memory.snapshot") return { snapshot };
      if (args?.method === "coding.memory.forget.prepare") return { state: "pending", approval };
      if (args?.method === "coding.memory.forget.decide") { decisions.push(args.params); return { accepted: true, state: "cancelled", existed: null }; }
      throw new Error("Unexpected RPC");
    });
    const { result, rerender } = renderHook(({ active }) => useMemoryForget("session-a", active), { initialProps: { active: true } });
    await waitFor(() => expect(result.current.snapshot).toEqual(snapshot));
    await act(() => result.current.forget(ref));
    expect(result.current.approval?.ref).toEqual(ref);
    expect(result.current.snapshot).toEqual(snapshot);
    rerender({ active: false });
    await waitFor(() => expect(decisions).toEqual([{ sessionId: "session-a", requestId: approval.requestId, argumentHash: approval.argumentHash, decision: "cancel" }]));
  });

  it("cancels a late prepared permission after its original view unmounts", async () => {
    let finish: ((value: unknown) => void) | undefined;
    const decisions: unknown[] = [];
    setInvokeOverride(async (_command, args) => {
      if (args?.method === "coding.memory.snapshot") return { snapshot };
      if (args?.method === "coding.memory.forget.prepare") return new Promise(resolve => { finish = resolve; });
      if (args?.method === "coding.memory.forget.decide") { decisions.push(args.params); return { accepted: true, state: "cancelled", existed: null }; }
      throw new Error("Unexpected RPC");
    });
    const { result, unmount } = renderHook(() => useMemoryForget("session-a", true));
    await waitFor(() => expect(result.current.snapshot).toEqual(snapshot));
    let work: Promise<void> | undefined;
    act(() => { work = result.current.forget(ref); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    unmount(); finish?.({ state: "pending", approval }); await work;
    expect(decisions).toEqual([{ sessionId: "session-a", requestId: approval.requestId, argumentHash: approval.argumentHash, decision: "cancel" }]);
  });

  it("keeps the displayed row until an approved commit returns and then refreshes", async () => {
    let deleted = false, complete: ((value: unknown) => void) | undefined;
    setInvokeOverride(async (_command, args) => {
      if (args?.method === "coding.memory.snapshot") return { snapshot: deleted ? { ...snapshot, layers: { core: [], recent: [], working: [], project: [] }, recordSnapshot: { scopeId: "project-a", records: [], totals: { semantic: 0, working: 0, episodic: 0, graph: 0 } } } : snapshot };
      if (args?.method === "coding.memory.forget.prepare") return { state: "pending", approval };
      if (args?.method === "coding.memory.forget.decide") return new Promise(resolve => { complete = resolve; });
      throw new Error("Unexpected RPC");
    });
    const { result } = renderHook(() => useMemoryForget("session-a", true));
    await waitFor(() => expect(result.current.snapshot).toEqual(snapshot));
    await act(() => result.current.forget(ref));
    let work: Promise<void> | undefined;
    act(() => { work = result.current.decide("approve"); });
    await waitFor(() => expect(complete).toBeTypeOf("function"));
    expect(result.current.snapshot).toEqual(snapshot);
    deleted = true;
    await act(async () => { complete?.({ accepted: true, state: "deleted", existed: true }); await work; });
    expect(result.current.snapshot?.recordSnapshot?.records).toEqual([]);
    expect(result.current.busy).toBe(false);
  });

  it("discards a previous workspace's late snapshot and exposes load failure", async () => {
    let finish: ((value: unknown) => void) | undefined;
    setInvokeOverride(async (_command, args) => {
      const params = args?.params;
      if (typeof params !== "object" || !params || !("sessionId" in params)) throw new Error("Missing scope");
      if (params.sessionId === "session-a") return new Promise(resolve => { finish = resolve; });
      throw new Error("private owner unavailable");
    });
    const { result, rerender } = renderHook(({ sessionId }) => useMemoryForget(sessionId, true), { initialProps: { sessionId: "session-a" } });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    rerender({ sessionId: "session-b" });
    await waitFor(() => expect(result.current.error).toContain("private owner unavailable"));
    await act(async () => { finish?.({ snapshot }); });
    expect(result.current.snapshot).toBeNull();
  });
});
