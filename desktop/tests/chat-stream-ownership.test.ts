import { describe, expect, it } from "vitest";
import { ChatSessionManager } from "../sidecar/src/chat/sessionManager";
import { createChatMessageHandler, type ChatRunnerInput } from "../sidecar/src/chat/chatMessageHandler";
import { requireModel } from "../sidecar/src/coding/models";
import type { ChatSessionEnvelopeT, ChatSessionEventT } from "../sidecar/src/protocol";
import type { LLMClient } from "../../modules/coding/llm/types";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup() {
  let input!: ChatRunnerInput;
  let finish!: (events: readonly ChatSessionEventT[]) => void;
  const manager = new ChatSessionManager({ runner: async (value) => { input = value; return new Promise((resolve) => { finish = resolve; }); } });
  const { sessionId } = manager.start({ modelId: "gemma4:e4b" });
  const frames: ChatSessionEnvelopeT[] = [];
  const run = manager.sendMessage(sessionId, "hello", undefined, undefined, { onEvent: (frame) => frames.push(frame) });
  return { manager, sessionId, frames, run, input: () => input, finish: (events: readonly ChatSessionEventT[]) => finish(events) };
}

describe("Chat stream ownership", () => {
  it("publishes owned deltas before terminal and cancels without waiting for the provider", async () => {
    const s = setup(); await tick();
    s.input().onEvent?.({ kind: "token", text: "first " });
    s.input().onEvent?.({ kind: "reasoning_delta", text: "reasoning" });
    s.input().onEvent?.({ kind: "token", text: "second" });
    expect(s.frames.map((frame) => frame.event.kind)).toEqual(["started", "token", "reasoning_delta", "token"]);
    expect(s.frames.map((frame) => frame.sequence)).toEqual([0, 1, 2, 3]);
    expect(new Set(s.frames.map((frame) => frame.runId)).size).toBe(1);
    expect(s.frames[0]).toMatchObject({ version: 1, sessionId: s.sessionId, runId: s.input().runId });
    expect(s.manager.cancel(s.sessionId, s.input().runId)).toEqual({ sessionId: s.sessionId, cancelled: true });
    expect(s.manager.cancel(s.sessionId, s.input().runId)).toEqual({ sessionId: s.sessionId, cancelled: false });
    expect((await s.run).at(-1)).toMatchObject({ kind: "done", finishReason: "aborted" });
    expect(s.input().signal?.aborted).toBe(true);
    s.input().onEvent?.({ kind: "token", text: "LATE" }); s.finish([{ kind: "token", text: "REPLAY" }, { kind: "done" }]); await tick();
    expect(s.frames.filter((frame) => frame.event.kind === "done")).toHaveLength(1);
    expect(s.frames.some((frame) => frame.event.kind === "token" && /LATE|REPLAY/.test(frame.event.text))).toBe(false);
  });

  it("a stale run ID cannot cancel a later run and a second active send is refused", async () => {
    const s = setup(); await tick();
    expect(s.manager.cancel(s.sessionId, "wrong-run")).toEqual({ sessionId: s.sessionId, cancelled: false });
    expect(s.input().signal?.aborted).toBe(false);
    await expect(s.manager.sendMessage(s.sessionId, "concurrent")).rejects.toThrow(/active/);
    s.manager.cancel(s.sessionId); await s.run; s.finish([]);
  });

  it.each([
    { kind: "token", text: "x".repeat(262_145) },
    { kind: "toolCallHeader", callId: "agent-tool", name: "write_file" },
    { kind: "started" },
  ])("refuses invalid or excessive runner events without an agent fallback", async (event) => {
    const s = setup(); await tick(); s.input().onEvent?.(event as ChatSessionEventT);
    expect((await s.run).at(-1)).toMatchObject({ kind: "done", finishReason: expect.stringMatching(/^error:/) });
    expect(s.input().signal?.aborted).toBe(true); s.finish([]);
  });

  it("cancellation during memory retrieval prevents a later provider call", async () => {
    let release!: () => void; let calls = 0;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manager = new ChatSessionManager({ retrieveMemory: async () => { await gate; return ["reference"]; }, runner: async () => { calls += 1; return [{ kind: "done" }]; } });
    const { sessionId } = manager.start({ modelId: "gemma4:e4b" });
    const abort = new AbortController();
    const run = manager.sendMessage(sessionId, "hello", undefined, undefined, { signal: abort.signal });
    await tick(); abort.abort();
    expect((await run).at(-1)).toMatchObject({ finishReason: "aborted" });
    release(); await tick(); expect(calls).toBe(0);
  });

  it.each(["count", "bytes"] as const)("stops the provider at the aggregate %s bound", async (bound) => {
    const s = setup(); await tick();
    const text = bound === "count" ? "x" : "x".repeat(200_000);
    const count = bound === "count" ? 10_100 : 30;
    for (let index = 0; index < count; index += 1) s.input().onEvent?.({ kind: "token", text });
    expect((await s.run).at(-1)).toMatchObject({ kind: "done", finishReason: expect.stringMatching(/^error:/) });
    expect(s.input().signal?.aborted).toBe(true);
    expect(s.frames.filter((frame) => frame.event.kind === "done")).toHaveLength(1);
    expect(s.frames.length).toBeLessThan(count + 2); s.finish([]);
  });

  it("the production chat runner emits two real chunks before its final metadata", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const llm: LLMClient = { checkHealth: async () => true, listModels: async () => [], async *streamChat() {
      yield { message: { role: "assistant", content: "first " }, done: false };
      yield { message: { role: "assistant", content: "second" }, done: false };
      await gate;
      yield { message: { role: "assistant", content: "" }, done: true };
    } };
    const events: ChatSessionEventT[] = [];
    const run = createChatMessageHandler({ llm })({ sessionId: "chat", model: requireModel("gemma4:e4b"), messages: [{ role: "user", content: "hello" }], onEvent: (event) => events.push(event) });
    await tick(); expect(events.map((event) => event.kind)).toEqual(["token", "token"]);
    release(); expect((await run).at(-1)).toMatchObject({ kind: "done", finishReason: "stop" });
  });

  it.each(["unfinished", "length", "tool-call"] as const)("retains the partial reply but refuses a %s provider ending", async (ending) => {
    const llm: LLMClient = { checkHealth: async () => true, listModels: async () => [], async *streamChat() {
      yield { message: { role: "assistant", content: "partial" }, done: false };
      if (ending === "length") yield { message: { role: "assistant", content: "" }, done: true, done_reason: "length" };
      if (ending === "tool-call") yield { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "write_file", arguments: { path: "must-not-write.txt" } } }] }, done: true };
    } };
    const events = await createChatMessageHandler({ llm })({ sessionId: "chat", model: requireModel("gemma4:e4b"), messages: [{ role: "user", content: "hello" }] });
    expect(events.filter((event) => event.kind === "token")).toEqual([{ kind: "token", text: "partial" }]);
    expect(events.at(-1)).toMatchObject({ kind: "done", finishReason: expect.stringMatching(/^error:/) });
  });
});
