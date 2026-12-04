import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryMaintenancePanel } from "../src/modules/coding/panels/MemoryMaintenancePanel";
import { setInvokeOverride, clearInvokeOverride } from "../src/lib/ipc";
import { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem";
import { InProcessHookBus } from "../../core/lifecycle/HookBus";
import { MEMORY_CONSOLIDATION_KEY } from "../../core/memory/maintenance";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { IdleScheduler } from "../sidecar/src/runtime/idleScheduler";
import { registerMemoryMaintenance } from "../sidecar/src/runtime/memoryMaintenance";
import { createSettingsRuntime } from "../sidecar/src/runtime/settingsRuntime";

const dispose: Array<() => void> = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-maintenance-ui-"));
  const memory = new MemorySubsystem({ dbPath: path.join(root, "memory.db"), embeddingModel: null, hybridMinCorpus: 100 });
  const settings = createSettingsRuntime({ home: path.join(root, "settings") }), scheduler = new IdleScheduler();
  const runtime = registerMemoryMaintenance({ scheduler, memory: () => memory, settings: settings.port, hookBus: new InProcessHookBus() });
  const ctx = createHandlerContext({ pid: process.pid, platform: process.platform }); ctx.memoryMaintenance = runtime; ctx.settingsPort = settings.port;
  let conflict = false;
  setInvokeOverride(async (_command, args) => {
    const request = args as { method: string; params: Record<string, unknown> };
    const reply = await dispatch(request.method, request.params, ctx);
    if (conflict && request.method === "settings.get") { conflict = false; settings.port.set(MEMORY_CONSOLIDATION_KEY, true); }
    return reply;
  });
  dispose.push(() => { runtime.dispose(); scheduler.stop(); memory.close(); rmSync(root, { recursive: true, force: true }); });
  return { settings, runtime, root, conflict: () => { conflict = true; } };
}
afterEach(() => { cleanup(); clearInvokeOverride(); for (const close of dispose.splice(0)) close(); });

describe("maintenance panel over actual scoped settings dispatch", () => {
  it("shows the disabled default and persists explicit opt-in and opt-out", async () => {
    const f = fixture(); render(<MemoryMaintenancePanel />);
    const toggle = await screen.findByRole("checkbox", { name: "Resolve memory contradictions while idle" });
    expect(toggle).not.toBeChecked(); expect(screen.getByTestId("memory-worker-memory.contradiction-sweep")).toHaveTextContent("disabled");
    await userEvent.click(toggle); await waitFor(() => expect(toggle).toBeChecked());
    expect(f.settings.port.get(MEMORY_CONSOLIDATION_KEY)).toBe(true);
    expect(createSettingsRuntime({ home: path.join(f.root, "settings") }).port.get(MEMORY_CONSOLIDATION_KEY)).toBe(true);
    await userEvent.click(toggle); await waitFor(() => expect(toggle).not.toBeChecked()); expect(f.settings.port.get(MEMORY_CONSOLIDATION_KEY)).toBe(false);
  });
  it("reports a concurrent persisted setting conflict without claiming the toggle changed", async () => {
    const f = fixture(); render(<MemoryMaintenancePanel />); const toggle = await screen.findByRole("checkbox");
    f.conflict(); await userEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent(/did not change|conflict|changed/i);
    expect(f.settings.port.get(MEMORY_CONSOLIDATION_KEY)).toBe(true);
  });
  it("displays the real typed worker state instead of fixture success", async () => {
    const f = fixture(); render(<MemoryMaintenancePanel initial={f.runtime.snapshot()} />);
    expect(screen.getByTestId("memory-worker-memory.warm-rebuild")).toHaveTextContent("queued");
    expect(screen.getByTestId("memory-worker-memory.contradiction-sweep")).toHaveTextContent("Off; no memory scanning or model requests");
  });
});
