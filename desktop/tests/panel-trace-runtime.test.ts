import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InProcessTelemetryBus } from "../../core/telemetry/TelemetryBus";
import { createHookBus } from "../../core/lifecycle/HookBus";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { createPanelTraceRuntime } from "../sidecar/src/coding/panelTraceRuntime";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "nexus-panel-trace-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const bus = new InProcessTelemetryBus(), hooks = createHookBus(bus), path = join(dir, "traces.sqlite");
  const open = () => { const runtime = createPanelTraceRuntime({ path, telemetry: bus, ownsSession: id => id === "a" || id === "b" }); cleanup.push(() => runtime.dispose()); return runtime; };
  return { dir, path, bus, hooks, open };
}
describe("live panel trace", () => {
  it("dispatch reads the selected actual session and rejects unknown identities", async () => {
    const f = fixture(), runtime = f.open();
    const sessions = new CodingSessionManager({ idFactory: () => "a" });
    sessions.start({ modelId: "gemma4:e4b" });
    const ctx = createHandlerContext({ pid: 123, platform: process.platform }, sessions);
    ctx.panelTrace = runtime;
    f.hooks.emit({ kind: "lifecycle.tool.post", sessionId: "a", toolName: "read_file", ok: true, durationMs: 4 });
    expect(await dispatch("coding.trace.subscribe", { sessionId: "a" }, { ...ctx })).toEqual({ events: runtime.read("a") });
    await expect(dispatch("coding.trace.subscribe", { sessionId: "missing" }, { ...ctx })).rejects.toThrow(/unknown session/i);
  });
  it("is empty at fresh defaults and records actual lifecycle metadata by session", () => {
    const f = fixture(), runtime = f.open();
    expect(runtime.read()).toEqual([]);
    f.hooks.emit({ kind: "lifecycle.tool.post", sessionId: "a", toolName: "read_file", ok: true, durationMs: 3 });
    f.hooks.emit({ kind: "lifecycle.skill.entry", sessionId: "b", skillId: "nexus-hub/testing", namespace: "nexus-hub" });
    expect(runtime.read("a")).toMatchObject([{ kind: "tool", hookKind: "lifecycle.tool.post", payload: { sessionId: "a", toolName: "read_file" } }]);
    expect(runtime.read("b")).toMatchObject([{ kind: "skill" }]);
    expect(runtime.read()).toEqual([]);
  });
  it("persists exact event identity over owner restart and detaches subscribers", () => {
    const f = fixture(), first = f.open();
    f.hooks.emit({ kind: "lifecycle.session.start", sessionId: "a", modelId: "local", isoTime: new Date().toISOString() });
    const before = first.read("a");
    cleanup.pop()!();
    expect(f.bus.subscriberCount).toBe(0);
    const second = f.open();
    expect(second.read("a")).toEqual(before);
  });
  it("rejects unknown sessions and never persists prompt text or tool arguments", () => {
    const f = fixture(), runtime = f.open();
    f.hooks.emit({ kind: "lifecycle.user.prompt", sessionId: "unknown", message: "secret prompt", isoTime: new Date().toISOString() });
    // nexus-check-allow-next-line: no-secret-patterns -- fake token that proves the trace store never keeps it
    f.hooks.emit({ kind: "lifecycle.tool.pre", sessionId: "a", toolName: "ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", args: { private: "raw-secret-never-stored" } });
    f.hooks.emit({ kind: "lifecycle.user.prompt", sessionId: "a", message: "prompt-never-stored", isoTime: new Date().toISOString() });
    expect(runtime.read("unknown")).toEqual([]);
    const rows = runtime.read("a");
    expect(JSON.stringify(rows)).toContain("<redacted>");
    expect(JSON.stringify(rows)).not.toMatch(/ghp_|raw-secret|prompt-never/);
    f.hooks.emit({ kind: "lifecycle.tool.post", sessionId: "a", toolName: "sk-abcdefghijklmnopqrstuvwxyz1234", ok: true, durationMs: 1 });
    expect(JSON.stringify(runtime.read("a"))).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234");
    expect(readFileSync(f.path).toString()).not.toMatch(/raw-secret-never-stored|prompt-never-stored/);
  });
  it("bounds results and preserves chronological order", () => {
    const f = fixture(), runtime = f.open();
    for (let i = 0; i < 220; i++) f.hooks.emit({ kind: "lifecycle.tool.post", sessionId: "a", toolName: "tool" + i, ok: true, durationMs: i });
    const rows = runtime.read("a");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(200);
    expect(rows.at(-1)?.payload?.toolName).toBe("tool219");
    expect(rows.some(row => row.payload?.toolName === "tool0")).toBe(false);
  });
});
