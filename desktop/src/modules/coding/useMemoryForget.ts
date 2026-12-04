import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import {
  CodingMemoryForgetDecisionResponse,
  CodingMemoryForgetPrepareResponse,
  CodingMemorySnapshotResponse,
  type CodingMemoryForgetApprovalT,
  type CodingMemoryForgetDecisionRequestT,
  type MemorySnapshotT,
} from "../../../sidecar/src/protocol";
import type { MemoryRecordRefT } from "../../../../core/memory/records";

interface Pending {
  readonly sessionId: string;
  readonly view: number;
  approval?: CodingMemoryForgetApprovalT;
  deciding: boolean;
}

/** Keeps a prepared permission bound to the view that requested it. */
export function useMemoryForget(sessionId: string | null, active: boolean) {
  const [snapshot, setSnapshot] = useState<MemorySnapshotT | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState<CodingMemoryForgetApprovalT | null>(null);
  const view = useRef(0), read = useRef(0), pending = useRef<Pending | null>(null);
  const context = useRef({ sessionId, active });
  context.current = { sessionId, active };
  const current = useCallback((item: Pending) => item.view === view.current && context.current.active && context.current.sessionId === item.sessionId, []);

  const cancel = useCallback((item: Pending) => {
    if (item.approval && !item.deciding) void ipc.call("coding.memory.forget.decide", {
      sessionId: item.sessionId, requestId: item.approval.requestId,
      argumentHash: item.approval.argumentHash, decision: "cancel",
    });
  }, []);

  const refresh = useCallback(async () => {
    const epoch = view.current, request = ++read.current;
    const reply = await ipc.call("coding.memory.snapshot", sessionId ? { sessionId } : {});
    if (epoch !== view.current || request !== read.current || !context.current.active || context.current.sessionId !== sessionId) return;
    if (!reply.ok) { setError(`Memory could not be loaded: ${reply.message}`); return; }
    const parsed = CodingMemorySnapshotResponse.safeParse(reply.value);
    if (!parsed.success) { setError("Memory returned an invalid snapshot. Refresh before Forget."); return; }
    setSnapshot(parsed.data.snapshot);
  }, [sessionId]);

  useEffect(() => {
    view.current++;
    setSnapshot(null); setError(null); setBusy(false); setApproval(null);
    if (active) void refresh();
    return () => {
      view.current++; read.current++;
      if (pending.current) cancel(pending.current);
      pending.current = null;
    };
  }, [active, sessionId, refresh, cancel]);

  const forget = useCallback(async (ref: MemoryRecordRefT) => {
    if (!sessionId || !active || pending.current) return;
    const item: Pending = { sessionId, view: view.current, deciding: false };
    pending.current = item; setBusy(true); setError(null);
    try {
      const reply = await ipc.call("coding.memory.forget.prepare", { sessionId, ref });
      if (!reply.ok) throw new Error(reply.message);
      const prepared = CodingMemoryForgetPrepareResponse.parse(reply.value);
      if (prepared.state === "absent") { if (current(item)) await refresh(); return; }
      item.approval = prepared.approval;
      if (item.approval.sessionId !== sessionId || JSON.stringify(item.approval.ref) !== JSON.stringify(ref)) throw new Error("Memory confirmation did not match the selected record");
      if (!current(item)) { cancel(item); return; }
      setApproval(item.approval);
    } catch (cause) {
      cancel(item);
      item.approval = undefined;
      if (current(item)) setError(`Forget could not be prepared: ${cause instanceof Error ? cause.message : "unknown error"}`);
    } finally {
      if (!item.approval || !current(item)) {
        if (pending.current === item) pending.current = null;
        if (current(item)) setBusy(false);
      }
    }
  }, [sessionId, active, current, refresh, cancel]);

  const decide = useCallback(async (decision: CodingMemoryForgetDecisionRequestT["decision"]) => {
    const item = pending.current;
    if (!item?.approval || item.deciding || !current(item)) return;
    item.deciding = true; setApproval(null);
    try {
      const reply = await ipc.call("coding.memory.forget.decide", { sessionId: item.sessionId,
        requestId: item.approval.requestId, argumentHash: item.approval.argumentHash, decision });
      if (!reply.ok) throw new Error(reply.message);
      const result = CodingMemoryForgetDecisionResponse.parse(reply.value);
      if (!current(item)) return;
      if (!result.accepted || !["deleted", "absent", "rejected", "cancelled"].includes(result.state)) throw new Error("Confirmation expired or is unavailable. Refresh before Forget.");
      if (result.state === "deleted" || result.state === "absent") await refresh();
    } catch (cause) {
      if (current(item)) setError(`Forget did not complete: ${cause instanceof Error ? cause.message : "unknown error"}`);
    } finally {
      if (pending.current === item) pending.current = null;
      if (current(item)) setBusy(false);
    }
  }, [current, refresh]);

  useEffect(() => {
    if (!approval) return;
    const timer = setTimeout(() => { void decide("cancel"); }, Math.max(0, approval.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [approval, decide]);

  return { snapshot, error, busy, approval, forget, decide };
}
