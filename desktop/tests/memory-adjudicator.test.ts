// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { LLMChatRequest, LLMClient } from "../../modules/coding/llm/types";
import { createMemoryAdjudicator } from "../sidecar/src/runtime/memoryAdjudicator";

function fixture(loaded: number | null = null) {
  let enabled = true;
  const requests: LLMChatRequest[] = [];
  const inspect = vi.fn(async (model: string) => ({ model, loadedContextTokens: loaded, maximumContextTokens: 131_072, configuredContextTokens: null }));
  const llm: LLMClient = { checkHealth: async () => true, listModels: async () => [], inspectContextWindow: inspect,
    async *streamChat(request) { requests.push(request); yield { model: request.model, message: { role: "assistant", content: '{"winner":"B","justification":"Controlled response"}' }, done: true, done_reason: "stop", prompt_eval_count: 100, eval_count: 20 }; } };
  const judge = createMemoryAdjudicator({ model: "fixture:model", llm, enabled: () => enabled });
  return { judge, llm, requests, inspect, setEnabled: (value: boolean) => { enabled = value; } };
}

describe("bounded production memory adjudication", () => {
  it("sends a bounded cold request instead of loading the advertised model maximum", async () => {
    const f = fixture(); await f.judge.chat("Compare two small fixture records");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.options).toMatchObject({ num_ctx: 4_096, num_predict: 512 });
  });
  it("preserves a verified loaded window independently of its output cap", async () => {
    const f = fixture(8_192); await f.judge.chat("Compare two small fixture records");
    expect(f.requests[0]?.options).toMatchObject({ num_ctx: 8_192, num_predict: 512 });
  });
  it("does no metadata inspection or inference while disabled", async () => {
    const f = fixture(); f.setEnabled(false);
    await expect(f.judge.chat("Compare fixture records")).rejects.toThrow(/disabled/);
    expect(f.inspect).not.toHaveBeenCalled(); expect(f.requests).toHaveLength(0);
  });
  it("rechecks the toggle after metadata inspection before inference", async () => {
    const f = fixture(); f.inspect.mockImplementation(async model => { f.setEnabled(false); return { model, loadedContextTokens: null, maximumContextTokens: 131_072, configuredContextTokens: null }; });
    await expect(f.judge.chat("Compare fixture records")).rejects.toThrow(/disabled/);
    expect(f.requests).toHaveLength(0);
  });
  it("refuses truncation and tool-bearing output before returning a verdict", async () => {
    const f = fixture(); f.llm.streamChat = async function* (request) { yield { model: request.model, message: { role: "assistant", content: '{"winner":"B"}' }, done: true, done_reason: "length", prompt_eval_count: 100, eval_count: 512 }; };
    await expect(f.judge.chat("Compare fixture records")).rejects.toThrow(/incomplete/);
    f.llm.streamChat = async function* (request) { yield { model: request.model, message: { role: "assistant", content: "", tool_calls: [{ id: "hostile", function: { name: "write_file", arguments: {} } }] }, done: true, done_reason: "stop" }; };
    await expect(f.judge.chat("Compare fixture records")).rejects.toThrow(/cannot execute tools/);
  });
  it("stops at eight calls without issuing a ninth request", async () => {
    const f = fixture(); for (let i = 0; i < 8; i++) await f.judge.chat("Compare fixture records");
    await expect(f.judge.chat("Compare fixture records")).rejects.toThrow(/budget exhausted/);
    expect(f.requests).toHaveLength(8);
  });
  it("rejects an oversized input before metadata or inference", async () => {
    const f = fixture(); await expect(f.judge.chat("x".repeat(32_769))).rejects.toThrow(/input bound/);
    expect(f.inspect).not.toHaveBeenCalled(); expect(f.requests).toHaveLength(0);
  });
});
