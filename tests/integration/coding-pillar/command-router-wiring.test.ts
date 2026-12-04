/**
 * v2.17.0 T051 (DF-36) -- the opt-in command router in production paths. A
 * short, high-confidence command runs through the same guarded tool path a
 * model-proposed call takes (classification, confirmation), skips the model
 * on success, escalates to the model on failure or refusal, and abstains for
 * anything else. Model calls are scripted; the tool path is real.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyShortImperative } from "../../../modules/coding/routing/commandRouter.js";
import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import { createHeadlessTools } from "../../../modules/coding/runtime/headlessTools.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import type { ToolCall, ToolResult } from "../../../modules/coding/tools/types.js";
import { collectMessages, makeConversationManager, makeMultiResponseOllamaClient, mockOf } from "../../helpers/factories.js";

const MODEL_CALL = '<|tool_call>call:run_terminal{command:<|"|>npm test<|"|>}<tool_call|>';

function registry(success: boolean): ToolRegistry {
  return mockOf<ToolRegistry>({
    execute: vi.fn<[ToolCall], Promise<ToolResult>>().mockResolvedValue({ id: "c", success, output: success ? "ok" : "", error: success ? undefined : "1 failed" }),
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
beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "router-")); });
afterEach(() => { fs.rmSync(ws, { recursive: true, force: true }); });

describe("classifier gate", () => {
  it("abstains unless enabled, and for anything but a short known command", () => {
    expect(classifyShortImperative("run the tests")).toBeNull();
    expect(classifyShortImperative("refactor the parser and run the tests", { enabled: true })).toBeNull();
    expect(classifyShortImperative("run the tests", { enabled: true })?.parameters.command).toBe("npm test");
  });
});

describe("extension AgentLoop", () => {
  const routed = classifyShortImperative("run the tests", { enabled: true })!;

  it("runs a routed command with no model call and the same classification as a model call", async () => {
    const tools = registry(true);
    const client = makeMultiResponseOllamaClient(["unused"]);
    const loop = new AgentLoop(client, makeConversationManager(), tools, "gemma4:e4b", 5, undefined, undefined, undefined, { passStateGating: false });
    loop.setRoutedCommand(routed);
    const { posted, postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(vi.mocked(client.streamChat)).not.toHaveBeenCalled();
    expect(tools.execute).toHaveBeenCalledWith(expect.objectContaining({ tool: "run_terminal", parameters: expect.objectContaining({ command: "npm test" }) }));
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
    const routedRisk = posted.find((m) => m.type === "actionClassification") as { risk?: string } | undefined;

    // The same command proposed by the model gets the same classification.
    const modelTools = registry(true);
    const modelLoop = new AgentLoop(makeMultiResponseOllamaClient([MODEL_CALL, "done"]), makeConversationManager(), modelTools, "gemma4:e4b", 5,
      undefined, undefined, undefined, { passStateGating: false });
    const model = collectMessages();
    await modelLoop.run(model.postMessage);
    const modelRisk = model.posted.find((m) => m.type === "actionClassification") as { risk?: string } | undefined;
    expect(routedRisk?.risk).toBeDefined();
    expect(routedRisk?.risk).toBe(modelRisk?.risk);
  });

  it("escalates a failed routed command to the model", async () => {
    const client = makeMultiResponseOllamaClient(["The tests failed; here is why."]);
    const loop = new AgentLoop(client, makeConversationManager(), registry(false), "gemma4:e4b", 5, undefined, undefined, undefined, { passStateGating: false });
    loop.setRoutedCommand(routed);
    const { postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(vi.mocked(client.streamChat)).toHaveBeenCalledTimes(1);
  });

  it("an unarmed run is unchanged (model is called)", async () => {
    const client = makeMultiResponseOllamaClient(["hello"]);
    const loop = new AgentLoop(client, makeConversationManager(), registry(true), "gemma4:e4b", 5, undefined, undefined, undefined, { passStateGating: false });
    const { postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(vi.mocked(client.streamChat)).toHaveBeenCalledTimes(1);
  });
});

describe("desktop HeadlessAgentSession", () => {
  const routed = classifyShortImperative("git status", { enabled: true })!;

  it("runs through the guarded run_terminal (confirmation asked) with no model call on success", async () => {
    const confirm = vi.fn(async () => true);
    const exec = vi.fn(async () => ({ stdout: "On branch main", stderr: "", code: 0 }));
    const tools = createHeadlessTools({ exec, guards: { confirm } } as never);
    const { llm, calls } = scriptedLlm(["unused"]);
    const result = await new HeadlessAgentSession(llm, tools).run({ task: "git status", workdir: ws, model: "gemma4:e4b", llmOptions: { num_ctx: 32_768 }, routedCommand: routed });
    expect(result.finishReason).toBe("done");
    expect(calls()).toBe(0);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("a refused confirmation does not run the command and escalates to the model", async () => {
    const confirm = vi.fn(async () => false);
    const exec = vi.fn(async () => ({ stdout: "", stderr: "", code: 0 }));
    const tools = createHeadlessTools({ exec, guards: { confirm } } as never);
    const { llm, calls } = scriptedLlm(["Okay, I did not run it."]);
    const result = await new HeadlessAgentSession(llm, tools).run({ task: "git status", workdir: ws, model: "gemma4:e4b", llmOptions: { num_ctx: 32_768 }, routedCommand: routed });
    expect(exec).not.toHaveBeenCalled();
    expect(calls()).toBe(1);
    expect(result.finishReason).toBe("done");
  });

  it("a failing command escalates to the model", async () => {
    const exec = vi.fn(async () => ({ stdout: "", stderr: "fatal: not a git repository", code: 128 }));
    const tools = createHeadlessTools({ exec, guards: { confirm: async () => true } } as never);
    const { llm, calls } = scriptedLlm(["This folder is not a git repository."]);
    await new HeadlessAgentSession(llm, tools).run({ task: "git status", workdir: ws, model: "gemma4:e4b", llmOptions: { num_ctx: 32_768 }, routedCommand: routed });
    expect(calls()).toBe(1);
  });
});
