/**
 * v2.17.0 T044 (DF-210, DF-251) -- desktop sidecar lifecycle emits and their
 * real listeners: overlapping tool calls get their own durations, a
 * compaction emits preCompact with real estimates, the reflection hook
 * writes a local reflection for the session and never touches AGENTS.md, and
 * the pre-compact WIP hook probes the session's own workspace.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InProcessHookBus, type LifecycleEvent } from "../../core/lifecycle/HookBus";
import { attachSessionReflectionHook } from "../../core/lifecycle/SessionReflectionHook";
import { attachPreCompactWipHook } from "../../core/lifecycle/PreCompactHook";
import { runEnrichedHeadlessSession, sessionWorkspaceFor } from "../sidecar/src/coding/headlessRunEnrichment";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  dirs.push(d);
  return d;
};

describe("sidecar lifecycle", () => {
  it("emits per-call durations, preCompact, and drives the real reflection and WIP hooks", async () => {
    const workspace = tmp("lc-ws-");
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "original rules\n");
    const home = tmp("lc-home-");
    const bus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    bus.onAny((e) => events.push(e));
    const probed: string[] = [];
    const hooks = [
      attachSessionReflectionHook(bus, { homeDir: home }),
      attachPreCompactWipHook(bus, {
        homeDir: home,
        cwdForSession: sessionWorkspaceFor,
        gitStatus: (cwd) => {
          probed.push(cwd);
          return " M src/a.ts\n";
        },
      }),
    ];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const session = {
      async run(opts: { onEvent?: (e: unknown) => void }) {
        opts.onEvent?.({ kind: "toolCall", callId: "a", name: "read_file", args: { path: "src/a.ts" } });
        opts.onEvent?.({ kind: "toolCall", callId: "b", name: "write_file", args: { path: "src/b.ts", content: "x" } });
        await sleep(30);
        opts.onEvent?.({ kind: "toolResult", callId: "b", name: "write_file", success: true, output: "ok" });
        await sleep(120);
        opts.onEvent?.({ kind: "toolResult", callId: "a", name: "read_file", success: true, output: "text" });
        opts.onEvent?.({ kind: "compaction", elided: 2, charactersSaved: 4000, beforeTokens: 9000, afterTokens: 5000 });
        return { finishReason: "done", iterations: 2, toolCalls: 2, llmCalls: 2, finalText: "Actually, wrong file; fixed it." };
      },
    };
    try {
      await runEnrichedHeadlessSession({
        session: session as never,
        sessionId: "sess-lc",
        model: "test-model",
        message: "Fix it",
        workspacePath: workspace,
        hookBus: bus,
      });
    } finally {
      for (const h of hooks) h.dispose();
    }

    const posts = events.filter((e) => e.kind === "lifecycle.tool.post") as Array<{ toolName: string; durationMs: number }>;
    const read = posts.find((p) => p.toolName === "read_file")!;
    const write = posts.find((p) => p.toolName === "write_file")!;
    expect(write.durationMs).toBeLessThan(100);
    expect(read.durationMs).toBeGreaterThanOrEqual(140);

    const pre = events.find((e) => e.kind === "lifecycle.context.preCompact") as { beforeTokens: number; afterTokens: number; sessionId: string };
    expect(pre).toMatchObject({ sessionId: "sess-lc", beforeTokens: 9000, afterTokens: 5000 });
    expect(probed).toEqual([workspace]);
    expect(fs.existsSync(path.join(home, "checkpoints", "sess-lc.json"))).toBe(true);

    const kinds = events.map((e) => e.kind);
    expect(kinds.slice(-3)).toEqual(["lifecycle.session.end", "lifecycle.session.stop", "lifecycle.session.reflection"]);
    const reflection = fs.readFileSync(path.join(home, "reflections", "sess-lc.md"), "utf8");
    expect(reflection).toContain("src/b.ts");
    expect(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf8")).toBe("original rules\n");
    // The session-to-workspace entry is released when the run ends.
    expect(sessionWorkspaceFor("sess-lc")).toBeUndefined();
  });
});
