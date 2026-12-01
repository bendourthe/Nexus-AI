import { describe, expect, it, vi } from "vitest";

import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { LLMChatRequest, LLMClient, LLMStreamChunk } from "../../../modules/coding/llm/types.js";
import type { HeadlessTool } from "../../../modules/coding/runtime/headlessTools.js";

const WINDOW = 8_192;
const nativeCall = { function: { name: "read_file", arguments: { path: "safe.txt" } } };

function harness(chunk: Partial<LLMStreamChunk>, options: { padding?: string; terminal?: boolean; abort?: AbortController } = {}) {
  const execute = vi.fn(async () => ({ success: true, output: "safe" }));
  const requests: LLMChatRequest[] = [];
  const tool: HeadlessTool = { name: "read_file", description: options.padding ?? "Read a file.", parameters: {}, execute };
  const llm: LLMClient = {
    checkHealth: async () => true,
    listModels: async () => [],
    async *streamChat(request) {
      requests.push(request);
      yield { message: { role: "assistant", content: "Unverified answer." }, done: options.terminal !== false, ...chunk };
      options.abort?.abort();
    },
  };
  const run = () => new HeadlessAgentSession(llm, [tool]).run({
    task: "Read safe.txt, retaining the project instructions.", workdir: process.cwd(), model: "test",
    systemInstructions: "Mandatory project policy.", llmOptions: { num_ctx: WINDOW }, signal: options.abort?.signal,
  });
  return { execute, requests, run };
}

describe("first-response prompt integrity (T009)", () => {
  it.each([false, true])("refuses a near-capacity first response before acceptance or dispatch (native=%s)", async (native) => {
    const { execute, run } = harness({
      message: { role: "assistant", content: native ? "" : "Final answer", ...(native ? { tool_calls: [nativeCall] } : {}) },
      prompt_eval_count: WINDOW - 64,
    });
    const result = await run();
    expect(result.finishReason).toBe("error");
    expect(result.error).toMatch(/integrity|truncat/i);
    expect(result.finalText).toBe("");
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([NaN, -1, 1.5, Infinity])("refuses invalid returned prompt count %s", async (prompt_eval_count) => {
    const { execute, run } = harness({ prompt_eval_count, message: { role: "assistant", content: "", tool_calls: [nativeCall] } });
    expect((await run()).finishReason).toBe("error");
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses inconsistent provider counts", async () => {
    const { run } = harness({ prompt_eval_count: 400, usage: { prompt_tokens: 900 } });
    expect((await run()).finishReason).toBe("error");
  });

  it("refuses a stream that ends without its terminal metadata", async () => {
    const { execute, run } = harness({ message: { role: "assistant", content: "", tool_calls: [nativeCall] } }, { terminal: false });
    expect((await run()).finishReason).toBe("error");
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses missing counters when the complete schema exceeds the conservative byte bound", async () => {
    const { execute, run } = harness({}, { padding: "schema ".repeat(1_100) });
    const result = await run();
    expect(result.llmCalls).toBe(1);
    expect(result.finishReason).toBe("error");
    expect(result.error).toMatch(/integrity|counter/i);
    expect(execute).not.toHaveBeenCalled();
  });

  it("permits a small complete request without counters under the explicit byte-bound policy", async () => {
    const { run } = harness({});
    expect((await run()).finishReason).toBe("done");
  });

  it("permits trustworthy fitting counters without stripping mandatory policy", async () => {
    const { requests, run } = harness({ prompt_eval_count: 800, eval_count: 12 });
    expect((await run()).finishReason).toBe("done");
    expect(requests[0]?.messages[0]?.content).toContain("Mandatory project policy.");
    expect(requests[0]?.tools?.[0]?.function.name).toBe("read_file");
  });

  it("rejects a late final reply after cancellation", async () => {
    const abort = new AbortController();
    const { run } = harness({ prompt_eval_count: 800 }, { abort, terminal: false });
    const result = await run();
    expect(result.finishReason).toBe("aborted");
    expect(result.finalText).toBe("");
  });
});
