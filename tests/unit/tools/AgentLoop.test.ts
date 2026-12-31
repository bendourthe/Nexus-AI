import { describe, it, expect, vi, beforeEach } from "vitest";
import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import { formatToolResult } from "../../../modules/coding/tools/ToolCallParser.js";
import type { InboundClassifier } from "../../../modules/coding/security/InboundClassifier.js";
import type { LLMChatRequest } from "../../../modules/coding/llm/types.js";
import { BudgetMiddleware } from "../../../modules/coding/tools/BudgetMiddleware.js";
import { LoopGuards } from "../../../modules/coding/guardrails/LoopGuards.js";
import { toRequestMessages } from "../../../modules/coding/llm/toolHistory.js";
import { toLlmMessages } from "../../../modules/coding/chat/llmMessages.js";
import { ParseDocumentTool } from "../../../modules/coding/tools/handlers/parseDocument.js";
import { mockFs } from "../../setup.js";
import { ConversationManager } from "../../../modules/coding/chat/ConversationManager.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import type { OllamaClient } from "../../../modules/coding/llm/types.js";
import type { ToolCall, ToolResult } from "../../../modules/coding/tools/types.js";
import {
  collectMessages,
  makeConversationManager as makeManager,
  makeMessage,
  makeMultiResponseOllamaClient as makeMultiClient,
  makeOllamaClient as makeClient,
  makeToolRegistry as makeRegistry,
  mockOf,
} from "../../helpers/factories.js";

const toolCallText = '<|tool_call>call:read_file{path:<|"|>src/extension.ts<|"|>}<tool_call|>';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("AgentLoop", () => {
  let manager: ConversationManager;
  let registry: ToolRegistry;

  beforeEach(() => {
    manager = makeManager();
    registry = makeRegistry();
  });

  it.each([false, true])("rejects a near-capacity first response before completion or tools (native=%s)", async (native) => {
    const conversation = new ConversationManager("Mandatory policy.");
    conversation.addUserMessage("Read safe.txt");
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* () {
      yield { message: { role: "assistant", content: native ? "" : "Unverified final answer", ...(native ? { tool_calls: [{ function: { name: "read_file", arguments: { path: "safe.txt" } } }] } : {}) }, done: true, prompt_eval_count: 8_128 };
    }) });
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, conversation, registry, "gemma4:e4b", undefined, undefined, { num_ctx: 8_192 }, undefined, { passStateGating: false }).run(postMessage);
    expect(registry.execute).not.toHaveBeenCalled();
    expect(posted.some((message) => message.type === "messageComplete")).toBe(false);
    expect(posted).toContainEqual(expect.objectContaining({ type: "error", text: expect.stringContaining("Prompt integrity") }));
    expect(conversation.getHistory().some((message) => message.role === "assistant")).toBe(false);
    conversation.dispose();
  });

  it.each(["length", "unfinished", "replaced"])("rejects a %s response before accepting its native call", async (boundary) => {
    const conversation = new ConversationManager("Mandatory policy.");
    conversation.addUserMessage("Read safe.txt");
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* () {
      if (boundary === "replaced") conversation.replaceMessages([makeMessage("replacement", "system", "New session policy.")]);
      yield { message: { role: "assistant", content: "partial", tool_calls: [{ function: { name: "read_file", arguments: { path: "safe.txt" } } }] }, done: boundary !== "unfinished", ...(boundary === "length" ? { done_reason: "length" } : {}), prompt_eval_count: 800 };
    }) });
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, conversation, registry, "gemma4:e4b", undefined, undefined, { num_ctx: 8_192 }, undefined, { passStateGating: false }).run(postMessage);
    expect(registry.execute).not.toHaveBeenCalled();
    expect(posted.some((message) => message.type === "messageComplete")).toBe(false);
    expect(posted.some((message) => message.type === "error")).toBe(true);
    expect(conversation.getHistory().some((message) => message.role === "assistant")).toBe(false);
    conversation.dispose();
  });

  it("sends exact screened native results and budgets argument bytes without completion counts", async () => {
    const conversation = new ConversationManager("System instructions");
    conversation.addUserMessage("Read the documents.");
    const requests: LLMChatRequest[] = [];
    const results: ToolResult[] = [];
    mockFs.readFile.mockResolvedValue(new TextEncoder().encode("%PDF-1.7 fixture"));
    const tool = new ParseDocumentTool({ contextTokens: () => 16_384, resolveParser: () => ({ parse: async () => ({ engine: "rapidocr", text: "word ".repeat(16_000), markdown: null, pageCount: 1 }) }) });
    vi.mocked(registry.execute).mockImplementation(async (call) => {
      const result = await tool.execute(call.parameters);
      results.push(result);
      return result;
    });
    const classifier = mockOf<InboundClassifier>({ screen: vi.fn(async (text: string) => ({ flagged: true, findings: [], annotated: `[screened]\n${text}` })) });
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* (request: LLMChatRequest) {
      requests.push(structuredClone(request));
      yield { message: { role: "assistant", content: requests.length === 1 ? "" : "Done.", ...(requests.length === 1 ? { tool_calls: [{ function: { name: "parse_document", arguments: { path: "a.pdf", padding: "x".repeat(12_000) } } }, { function: { name: "parse_document", arguments: { path: "b.pdf" } } }] } : {}) }, done: true, prompt_eval_count: 9_000 };
    }) });
    await new AgentLoop(client, conversation, registry, "gemma4:12b", undefined, undefined, undefined, undefined, { passStateGating: false, inboundClassifier: classifier }).run(collectMessages().postMessage);
    expect(results).toHaveLength(2);
    const executed = vi.mocked(registry.execute).mock.calls.map(([call]) => call);
    expect(executed[0]?.parameters._usedTokens).toBeGreaterThan(12_000);
    expect(executed[1]?.parameters._usedTokens).toBeGreaterThan(executed[0]!.parameters._usedTokens as number);
    const sent = requests[1]!.messages;
    expect(sent.find((m) => m.tool_calls?.length)?.tool_calls?.map((c) => c.id)).toEqual(executed.map((c) => c.id));
    expect(sent.filter((m) => m.role === "tool")).toEqual(results.map((result, index) => ({ role: "tool", tool_name: "parse_document", tool_call_id: executed[index]!.id, content: formatToolResult("parse_document", { ...result, output: `[screened]\n${result.output}` }) })));
    conversation.dispose();
  });

  it.each(["clear", "replace"])("stops a native batch when the conversation is changed during a tool: %s", async (boundary) => {
    const conversation = new ConversationManager("System.");
    conversation.addUserMessage("Read two files.");
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* () {
      yield { message: { role: "assistant", content: "", tool_calls: ["a", "b"].map((path) => ({ function: { name: "read_file", arguments: { path } } })) }, done: true };
    }) });
    vi.mocked(registry.execute).mockImplementation(async (call) => {
      if (boundary === "clear") conversation.clearHistory();
      else conversation.replaceMessages([makeMessage("new-system", "system", "Loaded another session.")]);
      return { id: call.id, success: true, output: "Old session result." };
    });
    await expect(new AgentLoop(client, conversation, registry, "gemma4:12b", undefined, undefined, undefined, undefined, { passStateGating: false }).run(collectMessages().postMessage)).resolves.toBeUndefined();
    expect(registry.execute).toHaveBeenCalledTimes(1);
    expect(client.streamChat).toHaveBeenCalledTimes(1);
    expect(conversation.getHistory()).toHaveLength(1);
    expect(conversation.getHistory()[0]?.content).not.toContain("Old session result.");
    conversation.dispose();
  });

  it.each(["limit", "error-stop"])("repairs every unexecuted native call after a %s", async (stop) => {
    const conversation = new ConversationManager("System.");
    conversation.addUserMessage("Read three files.");
    let turn = 0;
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* () {
      turn += 1;
      yield { message: { role: "assistant", content: turn === 1 ? "" : "Done.", ...(turn === 1 ? { tool_calls: ["a", "b", "c"].map((path) => ({ function: { name: "read_file", arguments: { path } } })) } : {}) }, done: true };
    }) });
    vi.mocked(registry.execute).mockImplementation(async (call) => ({ id: call.id, success: stop === "limit", output: "", ...(stop === "error-stop" ? { error: "Read failed." } : {}) }));
    const guards = new LoopGuards(stop === "limit" ? { maxExecuting: 1, maxPending: 0 } : { errorBurst: 1 });
    await new AgentLoop(client, conversation, registry, "gemma4:12b", undefined, undefined, undefined, undefined, { passStateGating: false, loopGuards: guards }).run(collectMessages().postMessage);
    expect(registry.execute).toHaveBeenCalledTimes(1);
    const messages = toLlmMessages(conversation.getHistory(), false);
    expect(() => toRequestMessages(messages, "ollama")).not.toThrow();
    const recorded = messages.find((m) => m.tool_calls?.length)!.tool_calls!;
    const results = messages.filter((m) => m.role === "tool");
    expect(results.map((m) => m.tool_call_id)).toEqual(recorded.map((call) => call.id));
    for (const call of recorded.slice(1)) {
      expect(results.find((m) => m.tool_call_id === call.id)?.content).toBe(formatToolResult("read_file", { id: call.id!, success: false, output: "", error: "Tool call was not executed because the batch stopped or exceeded the call limit." }));
    }
    conversation.dispose();
  });

  it.each(["clear", "replace", "compact", "summary", "trim", "model"])("forgets old reported usage after a %s boundary", async (boundary) => {
    const conversation = new ConversationManager("System instructions");
    conversation.addUserMessage("Old context ".repeat(1_000));
    mockFs.readFile.mockResolvedValue(new TextEncoder().encode("%PDF-1.7 fixture"));
    const tool = new ParseDocumentTool({
      contextTokens: () => 16_384,
      resolveParser: () => ({ parse: async () => ({ engine: "rapidocr", text: "word ".repeat(16_000), markdown: null, pageCount: 1 }) }),
    });
    const outputs: ToolResult[] = [];
    vi.mocked(registry.execute).mockImplementation(async (call) => {
      const result = await tool.execute(call.parameters);
      outputs.push(result);
      return result;
    });
    let turn = 0;
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* () {
      turn += 1;
      yield {
        message: { role: "assistant", content: turn === 2 ? "" : "Done.", ...(turn === 2 ? { tool_calls: [{ function: { name: "parse_document", arguments: { path: "scan.pdf" } } }] } : {}) },
        done: true,
        ...(turn === 1 ? { prompt_eval_count: 16_320 } : {}),
      };
    }) });
    const loop = new AgentLoop(client, conversation, registry, "gemma4:12b", undefined, undefined, undefined, undefined, { passStateGating: false });
    await loop.run(collectMessages().postMessage);
    expect(turn).toBe(1);
    expect(outputs).toHaveLength(0);
    if (boundary === "clear") conversation.clearHistory();
    else if (boundary === "replace") conversation.replaceMessages([makeMessage("loaded-system", "system", "Loaded instructions")]);
    else if (boundary === "compact") conversation.replaceMessages([conversation.getHistory()[0]!]);
    else if (boundary === "summary") conversation.replaceWithSummary("Earlier work completed.", 1);
    else if (boundary === "trim") conversation.trimToContextLimit(10);
    else loop.setModelName("qwen3.5:9b");
    conversation.addUserMessage("Read scan.pdf");
    await loop.run(collectMessages().postMessage);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.success).toBe(true);
    expect(outputs[0]!.output.length).toBeGreaterThan(16_384);
    expect(outputs[0]!.output.length).toBeLessThan(17_000);
    expect(outputs[0]?.output).not.toContain("context window is nearly full");
    expect(vi.mocked(registry.execute).mock.calls[0]?.[0].parameters._usedTokens).toBeUndefined();
    conversation.dispose();
  });

  it("forwards per-call usage to the real document handler across turns and within a turn", async () => {
    mockFs.readFile.mockResolvedValue(new TextEncoder().encode("%PDF-1.7 fixture"));
    const tool = new ParseDocumentTool({
      contextTokens: () => 16_384,
      resolveParser: () => ({ parse: async () => ({ engine: "rapidocr", text: "word ".repeat(16_000), markdown: null, pageCount: 1 }) }),
    });
    const outputs: ToolResult[] = [];
    vi.mocked(registry.execute).mockImplementation(async (call) => {
      const result = await tool.execute(call.parameters);
      outputs.push(result);
      return result;
    });
    let turn = 0;
    const client = mockOf<OllamaClient>({ streamChat: vi.fn(async function* () {
      turn += 1;
      const names = turn === 1 ? ["a.pdf"] : turn === 2 ? ["b.pdf", "c.pdf"] : [];
      yield {
        message: { role: "assistant", content: names.length ? "" : "Done.", tool_calls: names.map((path) => ({ function: { name: "parse_document", arguments: { path } } })) },
        done: true,
        prompt_eval_count: turn === 1 ? 0 : turn === 2 ? 13_000 : 15_000,
      };
    }) });
    await new AgentLoop(client, manager, registry, "gemma4:12b").run(collectMessages().postMessage);
    expect(outputs).toHaveLength(3);
    expect(outputs.every((result) => result.success)).toBe(true);
    expect(outputs[0]?.output.length).toBeGreaterThan(outputs[1]?.output.length ?? Number.POSITIVE_INFINITY);
    expect(outputs[1]?.output.length).toBeGreaterThan(outputs[2]?.output.length ?? Number.POSITIVE_INFINITY);
    expect(outputs[2]?.output).toContain("context window is nearly full");
    const calls = vi.mocked(registry.execute).mock.calls.map(([call]) => call.parameters._usedTokens);
    expect(calls[1]).toBeGreaterThan(calls[0] as number);
    expect(calls[2]).toBeGreaterThan(calls[1] as number);
  });

  it("keeps the document handler on its fixed share when no backend count is known", async () => {
    mockFs.readFile.mockResolvedValue(new TextEncoder().encode("%PDF-1.7 fixture"));
    manager.addUserMessage("Context ".repeat(4_000));
    const tool = new ParseDocumentTool({
      contextTokens: () => 4_096,
      resolveParser: () => ({ parse: async () => ({ engine: "rapidocr", text: "word ".repeat(8_000), markdown: null, pageCount: 1 }) }),
    });
    const outputs: ToolResult[] = [];
    vi.mocked(registry.execute).mockImplementation(async (call) => {
      const result = await tool.execute(call.parameters);
      outputs.push(result);
      return result;
    });
    const client = makeMultiClient(['<|tool_call>call:parse_document{path:<|"|>scan.pdf<|"|>}<tool_call|>', "Done."]);
    await new AgentLoop(client, manager, registry, "gemma4:12b").run(collectMessages().postMessage);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.success).toBe(true);
    expect(outputs[0]?.output.length).toBeGreaterThan(4_096);
    expect(outputs[0]?.output.length).toBeLessThan(5_000);
    expect(vi.mocked(registry.execute).mock.calls[0]?.[0].parameters._usedTokens).toBeUndefined();
  });

  it("single turn with no tool call: posts tokens and messageComplete", async () => {
    const client = makeClient("Here is my answer.");
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    expect(posted.some((m) => m.type === "token")).toBe(true);
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
    expect(manager.addAssistantMessage).toHaveBeenCalledWith("Here is my answer.");
  });

  it("single tool call: executes tool and continues to final answer", async () => {
    const client = makeMultiClient([
      toolCallText,       // first turn: model emits a tool call
      "Done reading.",    // second turn: model gives final answer
    ]);
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    expect(registry.execute).toHaveBeenCalledOnce();
    expect(posted.some((m) => m.type === "toolUse")).toBe(true);
    expect(posted.some((m) => m.type === "toolResult")).toBe(true);
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
    // Tool result is injected as user message in Gemma 4 format
    expect(manager.addToolResultMessage).toHaveBeenCalledWith("read_file", expect.stringContaining("<|tool_result>"));
  });

  it("executes a call the backend returns in message.tool_calls with no text call", async () => {
    let turn = 0;
    const streamChat = vi.fn(async function* () {
      turn += 1;
      if (turn === 1) {
        yield {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ function: { name: "read_file", arguments: { path: "src/extension.ts" } } }],
          },
          done: true,
        };
        return;
      }
      yield { message: { role: "assistant", content: "Done reading." }, done: true };
    });
    const client = mockOf<OllamaClient>({ streamChat });
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    expect(registry.execute).toHaveBeenCalledOnce();
    const call = vi.mocked(registry.execute).mock.calls[0]?.[0] as ToolCall | undefined;
    expect(call?.tool).toBe("read_file");
    expect(call?.parameters).toMatchObject({ path: "src/extension.ts" });
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
  });

  it("multi-turn: two consecutive tool calls then final answer", async () => {
    const toolCall2 = '<|tool_call>call:list_directory{path:<|"|>src<|"|>}<tool_call|>';
    const client = makeMultiClient([
      toolCallText,   // turn 1
      toolCall2,      // turn 2
      "All done.",    // turn 3 — final answer
    ]);
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    expect(registry.execute).toHaveBeenCalledTimes(2);
    expect(posted.filter((m) => m.type === "toolUse")).toHaveLength(2);
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
  });

  it("stops and posts an error when max iterations is reached", async () => {
    // Every response contains a tool call → loop never terminates naturally
    const client = makeMultiClient(Array(5).fill(toolCallText));
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 3 /* maxIterations */);
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    const errorMsg = posted.find((m) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect((errorMsg as { type: "error"; text: string }).text).toMatch(/maximum/i);
    expect(posted.some((m) => m.type === "messageComplete")).toBe(false);
  });

  it("cancel() stops the loop before the next iteration", async () => {
    let callCount = 0;
    const streamChat = vi.fn((_req, signal: AbortSignal) => {
      callCount++;
      async function* gen() {
        yield { message: { content: toolCallText, role: "assistant" }, done: true };
        // Simulate detecting cancellation between iterations
      }
      return gen();
    });
    const client = mockOf<OllamaClient>({ streamChat });
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b");

    const { postMessage } = collectMessages();

    // Cancel immediately — the loop should exit after at most one iteration
    loop.cancel();
    await loop.run(postMessage);

    // With immediate cancellation the loop exits right away
    expect(callCount).toBeLessThanOrEqual(1);
  });

  it("registry error is injected as a failed tool result and loop continues", async () => {
    const failingRegistry = mockOf<ToolRegistry>({
      execute: vi.fn<[ToolCall], Promise<ToolResult>>().mockResolvedValueOnce({
        id: "call_001",
        success: false,
        output: "",
        error: "disk full",
      }),
      register: vi.fn(),
      has: vi.fn(() => true),
    });

    const client = makeMultiClient([toolCallText, "Recovered."]);
    const loop = new AgentLoop(client, manager, failingRegistry, "gemma3:27b");
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    const toolResult = posted.find((m) => m.type === "toolResult") as
      | { type: "toolResult"; success: boolean }
      | undefined;
    expect(toolResult?.success).toBe(false);
    // Loop should still complete with a messageComplete
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
  });

  it("toolUse and toolResult messages are posted before the next streaming turn", async () => {
    const client = makeMultiClient([toolCallText, "Final."]);
    const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
    const { posted, postMessage } = collectMessages();

    await loop.run(postMessage);

    const toolUseIdx = posted.findIndex((m) => m.type === "toolUse");
    const toolResultIdx = posted.findIndex((m) => m.type === "toolResult");
    const mcIdx = posted.findIndex((m) => m.type === "messageComplete");

    expect(toolUseIdx).toBeGreaterThanOrEqual(0);
    expect(toolResultIdx).toBeGreaterThan(toolUseIdx);
    expect(mcIdx).toBeGreaterThan(toolResultIdx);
  });

  describe("file edit tracking", () => {
    const writeCallText = '<|tool_call>call:write_file{path:<|"|>src/foo.ts<|"|>,content:<|"|>hello<|"|>}<tool_call|>';
    const editCallText = '<|tool_call>call:edit_file{path:<|"|>src/bar.ts<|"|>,old_string:<|"|>a<|"|>,new_string:<|"|>b<|"|>}<tool_call|>';

    it("tracks modified files after write_file calls", async () => {
      const client = makeMultiClient([writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(loop.getModifiedFiles()).toContain("src/foo.ts");
    });

    it("tracks modified files after edit_file calls", async () => {
      const client = makeMultiClient([editCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(loop.getModifiedFiles()).toContain("src/bar.ts");
    });

    it("tracks recent tool results with a rolling window", async () => {
      const client = makeMultiClient([toolCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      const results = loop.getRecentToolResults();
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0]).toContain("[read_file]");
    });

    it("does not duplicate the same file path in modifiedFiles", async () => {
      // Two write calls to the same file
      const client = makeMultiClient([writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      const modified = loop.getModifiedFiles();
      const fooCount = modified.filter((f) => f === "src/foo.ts").length;
      expect(fooCount).toBe(1);
    });
  });

  describe("auto-verification", () => {
    const writeCallText = '<|tool_call>call:write_file{path:<|"|>src/a.ts<|"|>,content:<|"|>x<|"|>}<tool_call|>';

    it("does not trigger verification when verificationEnabled is false", async () => {
      const subAgentManager = { run: vi.fn() };
      const client = makeMultiClient([writeCallText, writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: false,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(subAgentManager.run).not.toHaveBeenCalled();
    });

    it("does not trigger verification when no subAgentManager is provided", async () => {
      const client = makeMultiClient([writeCallText, writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        verificationThreshold: 3,
        verificationEnabled: true,
      });
      const { postMessage } = collectMessages();

      // Should not throw even without subAgentManager
      await loop.run(postMessage);
    });

    it("triggers verification after reaching the file edit threshold", async () => {
      const subAgentManager = {
        run: vi.fn<any>().mockResolvedValue({
          type: "verification",
          success: true,
          output: "All clear.",
          toolCallCount: 0,
          iterationsUsed: 1,
        }),
      };
      // 3 writes (each in a separate iteration), then done
      const client = makeMultiClient([writeCallText, writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: true,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(subAgentManager.run).toHaveBeenCalledOnce();
      const config = subAgentManager.run.mock.calls[0]![0];
      expect(config.type).toBe("verification");
      expect(config.modifiedFiles.length).toBeGreaterThanOrEqual(1);
    });

    it("fires the audit-worker sub-agent when auditWorkerEnabled and threshold met", async () => {
      const subAgentManager = {
        run: vi.fn<any>().mockResolvedValue({
          type: "audit-worker",
          success: true,
          output: "### Audit Worker\n\nclean.",
          toolCallCount: 1,
          iterationsUsed: 0,
        }),
      };
      const client = makeMultiClient([writeCallText, writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: false,
        auditWorkerEnabled: true,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(subAgentManager.run).toHaveBeenCalledOnce();
      const config = subAgentManager.run.mock.calls[0]![0];
      expect(config.type).toBe("audit-worker");
    });

    it("fires the testgaps-worker sub-agent when testgapsWorkerEnabled and threshold met", async () => {
      const subAgentManager = {
        run: vi.fn<any>().mockResolvedValue({
          type: "testgaps-worker",
          success: true,
          output: "### Test Gaps Worker\n\nclean.",
          toolCallCount: 0,
          iterationsUsed: 0,
        }),
      };
      const client = makeMultiClient([writeCallText, writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: false,
        testgapsWorkerEnabled: true,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(subAgentManager.run).toHaveBeenCalledOnce();
      const config = subAgentManager.run.mock.calls[0]![0];
      expect(config.type).toBe("testgaps-worker");
    });

    it("fires verification + both workers in order when all three are enabled", async () => {
      const subAgentManager = {
        run: vi.fn<any>().mockImplementation(async (config: { type: string }) => ({
          type: config.type,
          success: true,
          output: `${config.type} ok`,
          toolCallCount: 0,
          iterationsUsed: 1,
        })),
      };
      const client = makeMultiClient([writeCallText, writeCallText, writeCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: true,
        auditWorkerEnabled: true,
        testgapsWorkerEnabled: true,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(subAgentManager.run).toHaveBeenCalledTimes(3);
      const types = subAgentManager.run.mock.calls.map((c) => c[0].type);
      expect(types).toEqual(["verification", "audit-worker", "testgaps-worker"]);
    });
  });

  describe("budget middleware integration", () => {
    it("stops the loop when budget middleware returns 'stop'", async () => {
      const middleware = new BudgetMiddleware({
        maxSessionTokens: 100000,
        maxTurnTokens: 100000,
        maxIterations: 0, // exhaust immediately
        warningThresholdPercent: 80,
      });

      const client = makeMultiClient([toolCallText, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        budgetMiddleware: middleware,
      });
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      const errorMsg = posted.find((m) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect((errorMsg as { type: "error"; text: string }).text).toContain("Budget exhausted");
      expect(posted.some((m) => m.type === "messageComplete")).toBe(false);
    });

    it("does not affect behavior when no middleware is provided", async () => {
      const client = makeClient("Hello.");
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
    });

    it("setBudgetMiddleware allows updating middleware after construction", async () => {
      const middleware = new BudgetMiddleware({
        maxSessionTokens: 100000,
        maxTurnTokens: 100000,
        maxIterations: 0,
        warningThresholdPercent: 80,
      });

      const client = makeMultiClient(["Hello."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      loop.setBudgetMiddleware(middleware);

      const { posted, postMessage } = collectMessages();
      await loop.run(postMessage);

      const errorMsg = posted.find((m) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect((errorMsg as { type: "error"; text: string }).text).toContain("Budget exhausted");
    });
  });

  describe("spawnSubAgent", () => {
    it("returns null when no subAgentManager is provided", async () => {
      const loop = new AgentLoop(makeClient("x"), manager, registry, "gemma3:27b");
      const { postMessage } = collectMessages();

      const result = await loop.spawnSubAgent(
        { type: "research", maxIterations: 5, userRequest: "test", modifiedFiles: [], recentToolResults: [] },
        postMessage,
      );

      expect(result).toBeNull();
    });

    it("delegates to subAgentManager.run when provided", async () => {
      const mockResult = {
        type: "research" as const,
        success: true,
        output: "Found info.",
        toolCallCount: 0,
        iterationsUsed: 1,
      };
      const subAgentManager = { run: vi.fn<any>().mockResolvedValue(mockResult) };
      const loop = new AgentLoop(makeClient("x"), manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
      });
      const { postMessage } = collectMessages();

      const config = { type: "research" as const, maxIterations: 5, userRequest: "test", modifiedFiles: [], recentToolResults: [] };
      const result = await loop.spawnSubAgent(config, postMessage);

      expect(subAgentManager.run).toHaveBeenCalledWith(config, postMessage);
      expect(result).toEqual(mockResult);
    });
  });

  // 3.4 — Wire BudgetMiddleware.recordTurnTokens
  describe("BudgetMiddleware integration", () => {
    it("records per-turn tokens and halts the loop on the next iteration after session budget exhaustion", async () => {
      const middleware = new BudgetMiddleware({
        maxSessionTokens: 50, // ~200 chars / 4 -> tripped after one turn
        maxTurnTokens: 1_000_000, // do not trip per-turn limit
        maxIterations: 10,
        warningThresholdPercent: 80,
      });

      // Iter 1 emits a tool call so the loop continues; iter 2's pre-turn
      // check must halt because sessionTokensUsed > maxSessionTokens.
      const filler = "x".repeat(800); // 200 tokens
      const client = makeMultiClient([
        `${filler} ${toolCallText}`,
        "ignored — loop should halt before this",
      ]);
      const loop = new AgentLoop(
        client,
        manager,
        registry,
        "gemma3:27b",
        5,
        undefined,
        undefined,
        undefined,
        { budgetMiddleware: middleware },
      );
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(middleware.getState().sessionTokensUsed).toBeGreaterThanOrEqual(50);

      const budgetError = posted.find(
        (m) => m.type === "error" && /Budget/i.test((m as { text: string }).text),
      );
      expect(budgetError).toBeDefined();

      // Only one stream call — iter 2's pre-turn check halted before streaming.
      expect((client.streamChat as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    });

    it("halts when a single turn exceeds maxTurnTokens", async () => {
      const middleware = new BudgetMiddleware({
        maxSessionTokens: 1_000_000,
        maxTurnTokens: 5, // very low: 40-char response = 10 tokens > 5
        maxIterations: 10,
        warningThresholdPercent: 80,
      });

      const client = makeClient("response that exceeds the per-turn limit");
      const loop = new AgentLoop(
        client,
        manager,
        registry,
        "gemma3:27b",
        5,
        undefined,
        undefined,
        undefined,
        { budgetMiddleware: middleware },
      );
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      const truncErr = posted.find(
        (m) => m.type === "error" && /Turn token limit/i.test((m as { text: string }).text),
      );
      expect(truncErr).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // GitSafetyNet integration (5.2)
  // -------------------------------------------------------------------------

  describe("GitSafetyNet integration", () => {
    type GitSafetyNetLike = import("../../../modules/coding/guardrails/GitSafetyNet.js").GitSafetyNet;

    function makeSafetyNet(overrides: Partial<GitSafetyNetLike> = {}): GitSafetyNetLike {
      return mockOf<GitSafetyNetLike>({
        isGitRepo: vi.fn(async () => true),
        createCheckpoint: vi.fn(async () => ({
          headSha: "abcdef1234",
          stashCreated: false,
          timestamp: Date.now(),
        })),
        commitAgentChanges: vi.fn(async () => "commit_sha"),
        rollback: vi.fn(async () => true),
        ...overrides,
      });
    }

    it("does not call checkpoint when gitSafetyNet is not provided", async () => {
      const client = makeClient("Done.");
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(posted.some((m) => m.type === "gitCheckpoint")).toBe(false);
    });

    it("creates a checkpoint at the start of a run when provided", async () => {
      const gitSafetyNet = makeSafetyNet();
      const client = makeClient("Done.");
      const loop = new AgentLoop(
        client,
        manager,
        registry,
        "gemma3:27b",
        5,
        undefined,
        undefined,
        undefined,
        { gitSafetyNet },
      );
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(gitSafetyNet.createCheckpoint).toHaveBeenCalledTimes(1);
      expect(posted.some((m) => m.type === "gitCheckpoint")).toBe(true);
    });

    it("skips commitAgentChanges when no files are modified", async () => {
      const gitSafetyNet = makeSafetyNet();
      const client = makeClient("No edits here.");
      const loop = new AgentLoop(
        client,
        manager,
        registry,
        "gemma3:27b",
        3,
        undefined,
        undefined,
        undefined,
        { gitSafetyNet },
      );
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(gitSafetyNet.commitAgentChanges).not.toHaveBeenCalled();
    });

    it("keeps running even when createCheckpoint returns null", async () => {
      const gitSafetyNet = makeSafetyNet({
        createCheckpoint: vi.fn(async () => null),
      });
      const client = makeClient("Done.");
      const loop = new AgentLoop(
        client,
        manager,
        registry,
        "gemma3:27b",
        3,
        undefined,
        undefined,
        undefined,
        { gitSafetyNet },
      );
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(gitSafetyNet.createCheckpoint).toHaveBeenCalledTimes(1);
      expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
      // No checkpoint posted because createCheckpoint returned null.
      expect(posted.some((m) => m.type === "gitCheckpoint")).toBe(false);
    });
  });

  describe("pass-state gating (v0.8.0 Phase 2 item C8)", () => {
    const runTerminalCallText =
      '<|tool_call>call:run_terminal{command:<|"|>npm test<|"|>}<tool_call|>';

    it("verified task: run_terminal success counts as verification and the loop terminates normally", async () => {
      const client = makeMultiClient([runTerminalCallText, "All tests pass."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(registry.execute).toHaveBeenCalledOnce();
      expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
      // No nudge injected because the gate was satisfied.
      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(userCalls.some((c) => c.includes("Task cannot complete without verification"))).toBe(false);
    });

    const editCallText =
      '<|tool_call>call:write_file{path:<|"|>src/x.ts<|"|>,content:<|"|>x<|"|>}<tool_call|>';

    it("a reply with no file change (a greeting) finishes without the nudge (v2.17.0 DF-290)", async () => {
      const client = makeMultiClient(["Hello! I'm Nexus. What are you working on?", "unused"]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(userCalls.some((c) => c.includes("Task cannot complete without verification"))).toBe(false);
      expect(client.streamChat).toHaveBeenCalledTimes(1);
      expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
    });

    it("unverified task: emits nudge once and gives the agent another iteration", async () => {
      // An edit, then no tool call on either turn -> first 'Done.' triggers nudge, second terminates.
      const client = makeMultiClient([editCallText, "Done.", "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { posted, postMessage } = collectMessages();

      await loop.run(postMessage);

      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      const nudgeCount = userCalls.filter((c) =>
        c.includes("Task cannot complete without verification"),
      ).length;
      expect(nudgeCount).toBe(1);
      // After the nudge the loop still terminates so the operator can inspect.
      expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
    });

    it("passStateGating: false disables the gate", async () => {
      const client = makeClient("Done with no verification at all.");
      const loop = new AgentLoop(
        client,
        manager,
        registry,
        "gemma3:27b",
        20,
        undefined,
        undefined,
        undefined,
        { passStateGating: false },
      );
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(userCalls.some((c) => c.includes("Task cannot complete without verification"))).toBe(false);
    });

    it("successful verification sub-agent dispatch credits the gate (Phase 6.2)", async () => {
      const writeCall = '<|tool_call>call:write_file{path:<|"|>src/x.ts<|"|>,content:<|"|>x<|"|>}<tool_call|>';
      const subAgentManager = {
        run: vi.fn<any>().mockResolvedValue({
          type: "verification",
          success: true,
          output: "All clear.",
          toolCallCount: 1,
          iterationsUsed: 1,
        }),
      };
      const client = makeMultiClient([writeCall, writeCall, writeCall, "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: true,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      expect(subAgentManager.run).toHaveBeenCalledOnce();
      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      // The verification sub-agent's success credited the gate, so "Done."
      // terminates without the nudge.
      expect(
        userCalls.some((c) => c.includes("Task cannot complete without verification")),
      ).toBe(false);
    });

    it("subAgentVerificationCredit: false suppresses the credit (legacy v0.8.0 behaviour)", async () => {
      const writeCall = '<|tool_call>call:write_file{path:<|"|>src/x.ts<|"|>,content:<|"|>x<|"|>}<tool_call|>';
      const subAgentManager = {
        run: vi.fn<any>().mockResolvedValue({
          type: "verification",
          success: true,
          output: "All clear.",
          toolCallCount: 1,
          iterationsUsed: 1,
        }),
      };
      const client = makeMultiClient([writeCall, writeCall, writeCall, "Done.", "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: true,
        subAgentVerificationCredit: false,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      // With credit disabled, the gate fires even though verification succeeded.
      expect(
        userCalls.some((c) => c.includes("Task cannot complete without verification")),
      ).toBe(true);
    });

    it("failed verification sub-agent does NOT credit the gate", async () => {
      const writeCall = '<|tool_call>call:write_file{path:<|"|>src/x.ts<|"|>,content:<|"|>x<|"|>}<tool_call|>';
      const subAgentManager = {
        run: vi.fn<any>().mockResolvedValue({
          type: "verification",
          success: false,
          output: "",
          toolCallCount: 0,
          iterationsUsed: 0,
          error: "verifier crashed",
        }),
      };
      const client = makeMultiClient([writeCall, writeCall, writeCall, "Done.", "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b", 20, undefined, undefined, undefined, {
        subAgentManager: subAgentManager as any,
        verificationThreshold: 3,
        verificationEnabled: true,
      });
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(
        userCalls.some((c) => c.includes("Task cannot complete without verification")),
      ).toBe(true);
    });

    it("reflect-worker sub-agent return does NOT credit the gate", async () => {
      // Direct invocation against creditSubAgentVerification: reflect-worker
      // is excluded from SUB_AGENT_VERIFICATION_TYPES even when it succeeds.
      const client = makeMultiClient([editCallText, "Done.", "Done."]);
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      // creditSubAgentVerification has no public peek; the assertion below
      // confirms the credit was NOT recorded by observing that the gate
      // still fires on the next run() (verification flag is reset on run
      // start, so we need to credit mid-loop -- here we approximate by
      // calling before run() and confirming reset wipes any state).
      loop.creditSubAgentVerification({
        type: "reflect-worker",
        success: true,
        output: "",
        toolCallCount: 0,
        iterationsUsed: 0,
      });
      const { postMessage } = collectMessages();
      await loop.run(postMessage);
      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(userCalls.some((c) => c.includes("Task cannot complete without verification"))).toBe(true);
    });

    it("failed run_terminal does NOT credit the gate", async () => {
      const failingRegistry = mockOf<ToolRegistry>({
        // The edit succeeds; the verification command fails.
        execute: vi
          .fn<[ToolCall], Promise<ToolResult>>()
          .mockImplementation(async (call) =>
            call.tool === "write_file"
              ? { id: call.id, success: true, output: "Wrote src/x.ts" }
              : { id: call.id, success: false, output: "", error: "exit 1" },
          ),
        register: vi.fn(),
        has: vi.fn(() => true),
      });
      const client = makeMultiClient([editCallText, runTerminalCallText, "Done anyway.", "Done anyway."]);
      const loop = new AgentLoop(client, manager, failingRegistry, "gemma3:27b");
      const { postMessage } = collectMessages();

      await loop.run(postMessage);

      const userCalls = (manager.addUserMessage as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(
        userCalls.some((c) => c.includes("Task cannot complete without verification")),
      ).toBe(true);
    });
  });

  describe("completion evidence verification (v2.21.6 T023/T025)", () => {
    const editCall = '<|tool_call>call:write_file{path:<|"|>src/a.ts<|"|>,content:<|"|>export const a = 1;<|"|>}<tool_call|>';
    const testCall = '<|tool_call>call:run_terminal{command:<|"|>npx vitest run tests/a.test.ts<|"|>}<tool_call|>';

    it("marks ordinary conversation with no mutations as conversation", async () => {
      const client = makeClient("Sure, happy to explain how Vitest works.");
      const loop = new AgentLoop(client, manager, registry, "gemma3:27b");
      const { postMessage } = collectMessages();
      await loop.run(postMessage);
      expect(loop.getCompletionReport().status).toBe("conversation");
    });

    it("marks edit followed by passing trusted test runner as verified", async () => {
      const reg = mockOf<ToolRegistry>({
        execute: vi.fn<[ToolCall], Promise<ToolResult>>().mockImplementation(async (call) =>
          call.tool === "write_file"
            ? { id: call.id, success: true, output: "wrote src/a.ts" }
            : { id: call.id, success: true, output: "Tests  3 passed (3)" },
        ),
        register: vi.fn(),
        has: vi.fn(() => true),
      });
      const client = makeMultiClient([editCall, testCall, "Done."]);
      const loop = new AgentLoop(client, manager, reg, "gemma3:27b");
      const { postMessage } = collectMessages();
      await loop.run(postMessage);
      const report = loop.getCompletionReport({ expectedFilter: "tests/a.test.ts", requireTestEvidence: true });
      expect(report.status).toBe("verified");
      expect(report.eligibleEvidence).toHaveLength(1);
      // Wrong filter rejects verification.
      expect(loop.getCompletionReport({ expectedFilter: "tests/other.test.ts", requireTestEvidence: true }).status).toBe("unverified");
    });

    it("invalidates earlier test evidence after a subsequent file mutation", async () => {
      const reg = mockOf<ToolRegistry>({
        execute: vi.fn<[ToolCall], Promise<ToolResult>>().mockImplementation(async (call) =>
          call.tool === "write_file"
            ? { id: call.id, success: true, output: "wrote src/a.ts" }
            : { id: call.id, success: true, output: "Tests  3 passed (3)" },
        ),
        register: vi.fn(),
        has: vi.fn(() => true),
      });
      // Run tests BEFORE editing -> edit invalidates prior test run!
      const client = makeMultiClient([testCall, editCall, "Done.", "Done."]);
      const loop = new AgentLoop(client, manager, reg, "gemma3:27b");
      const { postMessage } = collectMessages();
      await loop.run(postMessage);
      const report = loop.getCompletionReport({ requireTestEvidence: true });
      expect(report.status).toBe("unverified");
      expect(report.invalidatedEvidenceCount).toBeGreaterThanOrEqual(1);
    });

    it("rejects exit-0 with 0 tests, all-skipped tests, and unsupported runner output", async () => {
      for (const output of ["Tests  0 passed (0)", "Tests  2 skipped (2)", "custom-script finished ok"]) {
        const reg = mockOf<ToolRegistry>({
          execute: vi.fn<[ToolCall], Promise<ToolResult>>().mockImplementation(async (call) =>
            call.tool === "write_file"
              ? { id: call.id, success: true, output: "wrote src/a.ts" }
              : { id: call.id, success: true, output },
          ),
          register: vi.fn(),
          has: vi.fn(() => true),
        });
        const client = makeMultiClient([editCall, testCall, "Done."]);
        const loop = new AgentLoop(client, manager, reg, "gemma3:27b");
        const { postMessage } = collectMessages();
        await loop.run(postMessage);
        expect(loop.getCompletionReport({ requireTestEvidence: true }).status).toBe("unverified");
      }
    });
  });
});
