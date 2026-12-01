import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { JsonFileSessionStore } from "../sidecar/src/coding/sessionStore";
import type { AgentRunnerInput } from "../sidecar/src/coding/headlessAgentRunner";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import type { LLMClient } from "../../modules/coding/llm/types";
import type { CodingSessionEnvelopeT, CodingSessionEventT } from "../sidecar/src/protocol";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "nexus-coding-stream-")); roots.push(root);
  const file = join(root, "sessions.json");
  let input!: AgentRunnerInput;
  let finish!: (events: readonly CodingSessionEventT[]) => void;
  const manager = new CodingSessionManager({ store: new JsonFileSessionStore(file), agentRunner: async (value) => {
    input = value;
    return new Promise((resolve) => { finish = resolve; });
  } });
  const { sessionId } = manager.start({ modelId: "qwen2.5-coder:7b" });
  const frames: CodingSessionEnvelopeT[] = [];
  const run = manager.sendMessage(sessionId, "hello", {}, { onEvent: (event) => frames.push(event) });
  return { manager, sessionId, frames, run, file, input: () => input, finish: (events: readonly CodingSessionEventT[]) => finish(events) };
}

describe("Coding stream ownership", () => {
  it("delivers deltas before terminal and persists one interrupted turn on cancel", async () => {
    const s = setup(); await tick();
    s.input().onEvent?.({ kind: "token", text: "first " });
    s.input().onEvent?.({ kind: "token", text: "second" });
    expect(s.frames.map((frame) => frame.event.kind)).toEqual(["token", "token"]);
    expect(s.frames.map((frame) => frame.sequence)).toEqual([0, 1]);
    expect(s.frames[0]).toMatchObject({ version: 1, sessionId: s.sessionId, runId: s.input().runId });
    expect(s.frames[0]?.turnId).toBeTruthy();
    s.manager.cancel(s.sessionId);
    const result = await s.run;
    expect(result.at(-1)).toMatchObject({ kind: "done", finishReason: "aborted" });
    s.input().onEvent?.({ kind: "token", text: "LATE" });
    s.finish([{ kind: "token", text: "DUPLICATE" }, { kind: "done" }]); await tick();
    expect(s.frames.map((frame) => frame.event.kind)).toEqual(["token", "token", "done"]);
    const reloaded = new CodingSessionManager({ store: new JsonFileSessionStore(s.file) }).resume(s.sessionId);
    expect(reloaded.turns).toHaveLength(1);
    expect(reloaded.turns?.[0]).toMatchObject({ assistantText: "first second", status: "interrupted", finishReason: "aborted", runId: s.input().runId, turnId: s.frames[0]?.turnId });
  });

  it("does not replay the final array after events were streamed", async () => {
    const s = setup(); await tick();
    const events: CodingSessionEventT[] = [{ kind: "token", text: "once" }, { kind: "done", finishReason: "stop" }];
    events.forEach((event) => s.input().onEvent?.(event)); s.finish(events);
    expect(await s.run).toEqual(events);
    expect(s.manager.resume(s.sessionId).turns?.[0]).toMatchObject({ assistantText: "once", status: "complete" });
  });

  it("records an iteration-limit exit as interrupted rather than complete", async () => {
    const s = setup(); await tick();
    s.input().onEvent?.({ kind: "token", text: "unfinished" });
    s.input().onEvent?.({ kind: "done", finishReason: "max-iterations" });
    await s.run; s.finish([]);
    expect(s.manager.resume(s.sessionId).turns?.[0]).toMatchObject({ assistantText: "unfinished", status: "interrupted", finishReason: "max-iterations" });
  });

  it.each([
    { kind: "toolCallArgDelta", callId: "missing", delta: "{}" },
    { kind: "toolCallComplete", callId: "missing", result: "no" },
    { kind: "token", text: "x".repeat(262_145) },
  ] as const)("refuses malformed or unbounded event $kind", async (event) => {
    const s = setup(); await tick(); s.input().onEvent?.(event);
    expect((await s.run).at(-1)).toMatchObject({ kind: "done", finishReason: "error" });
    expect(s.input().signal?.aborted).toBe(true);
    expect(s.frames.some((frame) => frame.event === event)).toBe(false);
    s.finish([]);
  });

  it("keeps header, argument and result ordering and refuses a repeated call ID", async () => {
    const s = setup(); await tick();
    const events: CodingSessionEventT[] = [
      { kind: "toolCallHeader", callId: "call", name: "read_file" },
      { kind: "toolCallArgDelta", callId: "call", delta: "{}" },
      { kind: "toolCallComplete", callId: "call", result: "text" },
    ];
    events.forEach((event) => s.input().onEvent?.(event));
    expect(s.frames.map((frame) => frame.event)).toEqual(events);
    s.input().onEvent?.(events[0]!);
    expect((await s.run).at(-1)).toMatchObject({ finishReason: "error" }); s.finish([]);
  });

  it.each(["delete", "archive"] as const)("drops late events without resurrecting a %s session", async (operation) => {
    const s = setup(); await tick(); s.input().onEvent?.({ kind: "token", text: "partial" });
    s.manager[operation](s.sessionId); await s.run;
    s.input().onEvent?.({ kind: "token", text: "late" }); s.finish([]); await tick();
    const store = new JsonFileSessionStore(s.file);
    if (operation === "delete") expect(store.get(s.sessionId)).toBeUndefined();
    else expect(store.get(s.sessionId)).toMatchObject({ turns: [expect.objectContaining({ assistantText: "partial", status: "interrupted" })], archivedAt: expect.any(String) });
    expect(s.manager.size()).toBe(0);
  });

  it("cancels from the RPC signal without waiting for an uncooperative provider", async () => {
    let input!: AgentRunnerInput;
    const manager = new CodingSessionManager({ agentRunner: async (i) => { input = i; return new Promise(() => {}); } });
    const { sessionId } = manager.start({ modelId: "qwen2.5-coder:7b" });
    const abort = new AbortController();
    const run = manager.sendMessage(sessionId, "hello", {}, { signal: abort.signal }); await tick();
    input.onEvent?.({ kind: "token", text: "saved" }); abort.abort();
    expect((await run).at(-1)).toMatchObject({ finishReason: "aborted" });
    expect(input.signal?.aborted).toBe(true);
  });

  it("refuses restore during an active run and rejects late updates after explicit cancellation", async () => {
    const s = setup(); await tick(); s.input().onEvent?.({ kind: "token", text: "before restore" });
    expect(() => s.manager.restore(s.sessionId)).toThrow(/active coding run/);
    s.manager.cancel(s.sessionId); await s.run;
    s.input().onEvent?.({ kind: "token", text: "late restore" }); s.finish([]); await tick();
    expect(s.input().signal?.aborted).toBe(true);
    expect(s.manager.resume(s.sessionId).turns?.[0]).toMatchObject({ assistantText: "before restore", status: "interrupted" });
  });

  it("disconnect invalidates a queued turn instead of starting it after cancellation", async () => {
    const s = setup(); await tick();
    const queued = s.manager.sendMessage(s.sessionId, "must not start");
    s.manager.disconnectApprovals(); await s.run;
    expect(await queued).toEqual([{ kind: "done", finishReason: "aborted" }]);
    expect(s.manager.resume(s.sessionId).turns).toHaveLength(1); s.finish([]);
  });

  it("cancels the real runner at its second guarded write and persists the observed partial turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "nexus-coding-tools-")); roots.push(root);
    const file = join(root, "sessions.json");
    let inferenceCalls = 0;
    const llm: LLMClient = {
      checkHealth: async () => true, listModels: async () => [],
      inspectContextWindow: async (model) => ({ model, loadedContextTokens: 8_192, maximumContextTokens: 32_768, configuredContextTokens: null }),
      async *streamChat() {
        inferenceCalls += 1;
        const name = inferenceCalls === 1 ? "first.txt" : "second.txt";
        yield { message: { role: "assistant", content: `Step ${inferenceCalls}. ` }, done: false };
        yield { message: { role: "assistant", content: `<|tool_call>call:write_file{path:<|"|>${name}<|"|>content:<|"|>owned<|"|>}<tool_call|>` }, done: true, prompt_eval_count: 1_000 };
      },
    };
    const manager = new CodingSessionManager({ store: new JsonFileSessionStore(file), agentRunner: createHeadlessAgentRunner({ llm, workspace: root }) });
    const { sessionId } = manager.start({ modelId: "gemma4:e4b", workspacePath: root });
    const frames: CodingSessionEnvelopeT[] = [];
    const run = manager.sendMessage(sessionId, "Write two fixture files", {}, { onEvent: (frame) => frames.push(frame) });
    const pending = async () => {
      for (let i = 0; i < 200; i += 1) {
        const request = (await manager.pendingApprovals(sessionId))[0];
        if (request) return request;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("No approval arrived");
    };
    const first = await pending();
    expect(manager.resolveApproval({ ...first, approved: true })).toEqual({ accepted: true });
    const second = await pending();
    expect(second.requestId).not.toBe(first.requestId);
    expect(existsSync(join(root, "first.txt"))).toBe(true);
    expect(frames.some((frame) => frame.event.kind === "toolCallComplete")).toBe(true);
    manager.cancel(sessionId);
    expect((await run).at(-1)).toMatchObject({ finishReason: "aborted" });
    expect(manager.resolveApproval({ ...second, approved: true })).toEqual({ accepted: false });
    await tick();
    expect(readFileSync(join(root, "first.txt"), "utf8")).toBe("owned");
    expect(existsSync(join(root, "second.txt"))).toBe(false);
    expect(inferenceCalls).toBe(2);
    expect(frames.filter((frame) => frame.event.kind === "done")).toHaveLength(1);
    const restored = new CodingSessionManager({ store: new JsonFileSessionStore(file) }).resume(sessionId);
    expect(restored.turns).toHaveLength(1);
    expect(restored.turns?.[0]).toMatchObject({ status: "interrupted", assistantText: expect.stringContaining("Step 1.") });
  });
});
