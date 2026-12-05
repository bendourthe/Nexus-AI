/**
 * v2.17.0 T051 (DF-25) -- the no-action budget trips at its production
 * default (3) in both channels. A turn whose tool calls are all unparsable
 * runs no tool yet continues the loop, so it counts; a final answer is
 * completion and does not. No LoopGuards override is passed anywhere here.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import { DEFAULT_LOOP_GUARDS } from "../../../modules/coding/guardrails/LoopGuards.js";
import { parseAgentToolCalls } from "../../../modules/coding/llm/parseAgentToolCalls.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import type { ToolCall, ToolResult } from "../../../modules/coding/tools/types.js";
import { collectMessages, makeConversationManager, makeMultiResponseOllamaClient, mockOf } from "../../helpers/factories.js";

const BROKEN_CALL = '<|tool_call>call:no_such_tool{path:<|"|>a.ts<|"|>}<tool_call|>';
const FINAL = "All done: the change is in place.";
const EDIT_CALL = '<|tool_call>call:write_file{path:<|"|>a.ts<|"|>,content:<|"|>x<|"|>}<tool_call|>';

function registry(): ToolRegistry {
  return mockOf<ToolRegistry>({
    execute: vi.fn<[ToolCall], Promise<ToolResult>>().mockResolvedValue({ id: "c", success: true, output: "ok" }),
    register: vi.fn(),
    has: vi.fn(() => true),
  });
}

function scriptedLlm(replies: string[]): { llm: LLMClient; calls: () => number } {
  let n = 0;
  const llm = {
    async checkHealth() { return true; },
    async listModels() { return []; },
    async *streamChat(_request: LLMChatRequest) {
      const text = replies[n] ?? replies[replies.length - 1] ?? "";
      n += 1;
      yield { message: { role: "assistant", content: text }, done: true };
    },
  } as LLMClient;
  return { llm, calls: () => n };
}

let ws: string;
beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "no-action-")); });
afterEach(() => { fs.rmSync(ws, { recursive: true, force: true }); });

describe("no-action budget at the production default", () => {
  it("the fixture turn is a detected but unparsable tool call", () => {
    expect(DEFAULT_LOOP_GUARDS.noActionBudget).toBe(3);
    const parsed = parseAgentToolCalls(BROKEN_CALL);
    expect(parsed.hasAny).toBe(true);
    expect(parsed.results.every((r) => !r.ok)).toBe(true);
  });

  it("extension AgentLoop halts after three stalled turns instead of running to the iteration ceiling", async () => {
    const tools = registry();
    const client = makeMultiResponseOllamaClient([BROKEN_CALL]);
    const loop = new AgentLoop(client, makeConversationManager(), tools, "gemma4:e4b", 20);
    const { posted, postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(posted.some((m) => m.type === "error" && /no-action/i.test(String((m as { text?: string }).text)))).toBe(true);
    expect(vi.mocked(client.streamChat).mock.calls.length).toBe(3);
    expect(tools.execute).not.toHaveBeenCalled();
  });

  it("extension AgentLoop still accepts a final answer after two stalled turns", async () => {
    const client = makeMultiResponseOllamaClient([BROKEN_CALL, BROKEN_CALL, FINAL]);
    const loop = new AgentLoop(client, makeConversationManager(), registry(), "gemma4:e4b", 20,
      undefined, undefined, undefined, { passStateGating: false });
    const { posted, postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(posted.filter((m) => m.type === "error")).toEqual([]);
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
  });

  it("with pass-state gating (the default) the gate nudge is the third no-tool turn and halts", async () => {
    // After an edit (v2.17.0 DF-290: the gate needs one), the unverified would-be
    // final answer earns the one-shot nudge, which continues without a tool: two
    // stalled turns plus the nudge trip 3.
    const client = makeMultiResponseOllamaClient([EDIT_CALL, BROKEN_CALL, BROKEN_CALL, FINAL]);
    const loop = new AgentLoop(client, makeConversationManager(), registry(), "gemma4:e4b", 20);
    const { posted, postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(posted.some((m) => m.type === "error" && /no-action/i.test(String((m as { text?: string }).text)))).toBe(true);
    expect(vi.mocked(client.streamChat).mock.calls.length).toBe(4);
  });

  it("headless session halts after three stalled turns", async () => {
    const { llm, calls } = scriptedLlm([BROKEN_CALL]);
    const result = await new HeadlessAgentSession(llm, []).run({ task: "Do it.", workdir: ws, model: "gemma4:e4b", llmOptions: { num_ctx: 32_768 } });
    expect(result.finishReason).toBe("error");
    expect(String(result.error ?? result.finalText)).toMatch(/no-action/i);
    expect(calls()).toBe(3);
  });

  it("headless session accepts a final answer after two stalled turns", async () => {
    const { llm } = scriptedLlm([BROKEN_CALL, BROKEN_CALL, FINAL]);
    const result = await new HeadlessAgentSession(llm, []).run({ task: "Do it.", workdir: ws, model: "gemma4:e4b", llmOptions: { num_ctx: 32_768 } });
    expect(result.finishReason).toBe("done");
    expect(result.finalText).toContain("All done");
  });
});
