import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ipc } from "../../../lib/ipc";
import { SettingsGetResponse, SettingsSetResponse } from "../../../../sidecar/src/protocol";
import { MEMORY_CONSOLIDATION_KEY, MemoryMaintenanceSnapshot, type MemoryMaintenanceSnapshotT } from "../../../../../core/memory/maintenance";

const StatusReply = z.object({ status: MemoryMaintenanceSnapshot.nullable() }).strict();
const names = { "memory.warm-rebuild": "Index rebuild", "memory.decay-sweep": "Semantic decay", "memory.contradiction-sweep": "Contradiction scan" };

export function MemoryMaintenancePanel({ initial }: { initial?: MemoryMaintenanceSnapshotT }): JSX.Element | null {
  const [status, setStatus] = useState(initial ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false), alive = useRef(true), request = useRef(0);
  const refresh = useCallback(async () => {
    const sequence = ++request.current;
    const reply = await ipc.call("memory.maintenance.status", {});
    if (!alive.current || sequence !== request.current) return;
    if (!reply.ok) {
      if (reply.message !== "ipc-unavailable") setError(`Memory maintenance status is unavailable: ${reply.message}`);
      return;
    }
    const parsed = StatusReply.safeParse(reply.value);
    if (!parsed.success) { setError("Memory maintenance returned an invalid status"); return; }
    setStatus(parsed.data.status);
  }, []);
  useEffect(() => {
    alive.current = true; void refresh();
    const timer = setInterval(() => { if (!writing.current) void refresh(); }, 2000);
    return () => { alive.current = false; request.current++; clearInterval(timer); };
  }, [refresh]);
  const toggle = async (enabled: boolean) => {
    if (writing.current) return;
    writing.current = true; setBusy(true); setError(null);
    try {
      const read = await ipc.call("settings.get", { key: MEMORY_CONSOLIDATION_KEY });
      if (!read.ok) throw new Error(read.message);
      const previous = SettingsGetResponse.parse(read.value);
      if (previous.exists && typeof previous.value !== "boolean") throw new Error("Stored consolidation setting is invalid");
      const write = await ipc.call("settings.set", { key: MEMORY_CONSOLIDATION_KEY, value: enabled, expectedRevision: previous.revision });
      if (!write.ok) throw new Error(write.message);
      const result = SettingsSetResponse.parse(write.value);
      if (result.state === "conflict") throw new Error(result.message);
      if (result.value !== enabled) throw new Error("The requested consolidation setting was not saved");
      await refresh();
    } catch (cause) {
      if (alive.current) setError(`Memory consolidation did not change: ${cause instanceof Error ? cause.message : "unknown error"}`);
    } finally {
      writing.current = false; if (alive.current) setBusy(false);
    }
  };
  if (!status && !error) return null;
  return <section aria-label="Memory maintenance" data-testid="memory-maintenance" style={{ marginBottom: "var(--space-3)" }}>
    <h3>Maintenance</h3>
    {error ? <p role="alert">{error}</p> : null}
    {status ? <>
      <label><input type="checkbox" checked={status.consolidationEnabled} disabled={busy} onChange={event => void toggle(event.target.checked)} /> Resolve memory contradictions while idle</label>
      <p style={{ color: "var(--fg-muted)" }}>Off by default. When enabled, an owned local model may mark semantic records as superseded. Idle scans run at most eight model calls per pass.</p>
      <ul>{status.workers.map(worker => <li key={worker.id} data-testid={`memory-worker-${worker.id}`}>
        <strong>{names[worker.id]}</strong>: {worker.state}. {worker.message}
      </li>)}</ul>
    </> : <p>Maintenance is unavailable in this backend.</p>}
  </section>;
}
