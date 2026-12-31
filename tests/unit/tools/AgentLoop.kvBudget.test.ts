import { describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import { contextLimit, UNKNOWN_BUDGET } from "../../../modules/coding/llm/contextCeiling.js";
import { createHeadlessOllamaClient } from "../../../modules/coding/llm/headlessOllamaClient.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import { collectMessages, makeConversationManager, makeMultiResponseOllamaClient, mockOf } from "../../helpers/factories.js";
import models from "../core/registry/fixtures/kv-model-info.json";

const model = "qwen2.5-coder:14b";
const info = {
  model, maximumContextTokens: 131072, loadedContextTokens: null, configuredContextTokens: null,
  modelInfo: models[model], weightBytes: 10_000_000_000, residentBytes: 9_000_000_000,
};
const opts = { num_ctx: 32768, num_predict: 1024 };
const free = 2_700_000_000; // 1.7 GB left for KV. 8192 fits, 16384 does not.

function clientWithMemory(bytes: number | null) {
  const client = makeMultiResponseOllamaClient(["Done."]);
  client.inspectContextWindow = vi.fn(async () => info);
  client.freeVramBytes = vi.fn(async () => bytes);
  return client;
}

describe("GPU budget on the serialized coding request", () => {
  it.each([
    [free, 8192, "Context window lowered"],
    [10_000_000_000, 32768, undefined],
    [0, 32768, UNKNOWN_BUDGET],
  ] as const)("desktop at %s free bytes", async (available, expected, notice) => {
    const client = clientWithMemory(available);
    const session = new HeadlessAgentSession(client, [], undefined, { freeVramBytes: client.freeVramBytes });
    const run = () => session.run({ task: "Say hello", model, workdir: process.cwd(), llmOptions: opts });
    const result = await run();
    expect(vi.mocked(client.streamChat).mock.calls[0]?.[0].options?.num_ctx).toBe(expected);
    if (notice) expect(result.requestBudget?.memoryNotice).toContain(notice);
    else expect(result.requestBudget?.memoryNotice).toBeUndefined();
    if (!available) expect((await run()).requestBudget?.memoryNotice).toBeUndefined();
  });

  it.each([
    [free, 10, 8192, "Context window lowered"],
    [free, 44000, 32768, "Keeping 32768"],
    [10_000_000_000, 10, 32768, undefined],
    [0, 10, 32768, UNKNOWN_BUDGET],
  ] as const)("extension at %s free bytes with %s history characters", async (bytes, length, expected, notice) => {
    const client = clientWithMemory(bytes);
    const manager = makeConversationManager();
    manager.addUserMessage("x".repeat(length));
    const registry = mockOf<ToolRegistry>({ execute: vi.fn(), register: vi.fn(), has: vi.fn(() => true) });
    const { posted, postMessage } = collectMessages();
    const run = () => new AgentLoop(client, manager, registry, model, 4, undefined, opts).run(postMessage);
    await run();
    expect(vi.mocked(client.streamChat).mock.calls[0]?.[0].options?.num_ctx).toBe(expected);
    if (!bytes) await run();
    if (notice) {
      expect(posted.filter(m => m.type === "token" && JSON.stringify(m).includes(notice))).toHaveLength(1);
      expect(JSON.stringify(manager.getHistory())).not.toContain(notice);
    } else expect(JSON.stringify(posted)).not.toContain("Context window lowered");
  });

  it("retains the mandatory desktop minimum when even the smallest rung exceeds free memory", () => {
    expect(contextLimit(info, 100, 32768, 6789, false).tokens).toBe(6789);
    expect(contextLimit(info, 100, 32768, 6789, true).tokens).toBe(32768);
  });

  it("shares verbose inspection by digest and never uses resident bytes as the model weight", async () => {
    let shows = 0;
    const http = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/ps")) return Response.json({ models: [{ name: model, context_length: 4096, size_vram: 250 }] });
      if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: model, digest: "kv-fixture", size: 400 }] });
      expect(JSON.parse(String(init?.body))).toEqual({ model, verbose: true });
      shows++;
      return Response.json({ model_info: { ...info.modelInfo, "qwen2.context_length": 131072, "tokenizer.ggml.tokens": ["unused"] } });
    });
    vi.stubGlobal("fetch", http);
    try {
      const client = createHeadlessOllamaClient({ baseUrl: "http://localhost:11997" });
      const results = await Promise.all([client.inspectContextWindow!(model), client.inspectContextWindow!(model)]);
      expect(shows).toBe(1);
      for (const result of results) {
        expect(result).toMatchObject({ weightBytes: 400, residentBytes: 250 });
        expect(result.modelInfo?.["tokenizer.ggml.tokens"]).toBeUndefined();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
