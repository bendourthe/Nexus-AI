/**
 * v2.17.0 T087 (WN-21): native tools are sent only to a model the runtime
 * reports as accepting them. A model without `tools` still calls tools through
 * the prompt-declared text format, an "unknown" model keeps native tools and
 * falls back once if Ollama refuses them, and an unrelated error is not
 * retried. The real headless and extension Ollama clients run against a fake
 * Ollama HTTP server; the agent session and its tool parsing are real.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";

vi.mock("../../../modules/coding/config/settings.js", () => ({
  getSettings: () => ({ ollamaUrl: "http://127.0.0.1:11434", requestTimeout: 5000 }),
  onSettingsChange: () => ({ dispose: () => {} }),
}));

const { createHeadlessOllamaClient } = await import("../../../modules/coding/llm/headlessOllamaClient.js");
const { createOllamaClient } = await import("../../../modules/coding/llm/OllamaClient.js");
const { HeadlessAgentSession } = await import("../../../modules/coding/runtime/HeadlessAgentSession.js");
const { toolSupportFromShow } = await import("../../../modules/coding/llm/ollamaToolCapability.js");
type HeadlessTool = import("../../../modules/coding/runtime/headlessTools.js").HeadlessTool;
type LLMChatRequest = import("../../../modules/coding/llm/types.js").LLMChatRequest;

const BASE = "http://127.0.0.1:11434";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

let ws: string;
beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "native-tools-")); });
afterEach(() => { fs.rmSync(ws, { recursive: true, force: true }); });

type ShowReply = { status: number; capabilities?: unknown };
interface FakeOllama {
  readonly chats: Record<string, unknown>[];
  readonly shows: string[];
}

const ndjson = (...chunks: unknown[]) =>
  new HttpResponse(chunks.map((c) => JSON.stringify(c)).join("\n") + "\n", { headers: { "content-type": "application/x-ndjson" } });
const done = (content: string) => ({ message: { role: "assistant", content }, done: true, done_reason: "stop" });
const TEXT_CALL = '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_call>';

/**
 * A fake Ollama. `chat(body, index)` answers the index-th /api/chat request;
 * `show` answers /api/show with optional capabilities.
 */
function fakeOllama(show: ShowReply, chat: (body: Record<string, unknown>, index: number) => Response): FakeOllama {
  const state: FakeOllama = { chats: [], shows: [] };
  server.use(
    http.get(`${BASE}/api/ps`, () => HttpResponse.json({ models: [] })),
    http.post(`${BASE}/api/show`, async ({ request }) => {
      const { model } = (await request.json()) as { model: string };
      state.shows.push(model);
      if (show.status !== 200) return HttpResponse.json({ error: "boom" }, { status: show.status });
      return HttpResponse.json({
        model_info: { "general.architecture": "qwen35", "qwen35.context_length": 32_768 },
        ...(show.capabilities === undefined ? {} : { capabilities: show.capabilities }),
      });
    }),
    http.post(`${BASE}/api/chat`, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      state.chats.push(body);
      return chat(body, state.chats.length - 1);
    }),
  );
  return state;
}

function readFileTool(reads: string[]): HeadlessTool {
  return {
    name: "read_file",
    description: "Read a file.",
    parameters: { path: { type: "string", description: "Path.", required: true } },
    async execute(args) {
      reads.push(String(args["path"]));
      return { success: true, output: "file body" };
    },
  };
}

async function runSession(model: string, reads: string[], client = createHeadlessOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 })) {
  const session = new HeadlessAgentSession(client, [readFileTool(reads)]);
  return session.run({ task: "read a.txt", workdir: ws, model, toolFormat: "qwen-json", llmOptions: { num_ctx: 32_768 } });
}

describe("toolSupportFromShow", () => {
  it.each([
    [{ capabilities: ["completion", "tools"] }, "supported"],
    [{ capabilities: ["completion", "vision"] }, "unsupported"],
    [{ capabilities: [] }, "unknown"],
    [{ capabilities: ["tools", 3] }, "unknown"],
    [{}, "unknown"],
    [null, "unknown"],
  ] as const)("classifies %j as %s", (detail, expected) => {
    expect(toolSupportFromShow(detail)).toBe(expected);
  });
});

describe("desktop: HeadlessAgentSession over the headless Ollama client", () => {
  it("sends native tools to a model that reports them and runs the native call", async () => {
    const ollama = fakeOllama({ status: 200, capabilities: ["completion", "tools"] }, (_body, index) => index === 0
      ? ndjson({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "a.txt" } } }] }, done: false }, done(""))
      : ndjson(done("finished")));
    const reads: string[] = [];
    const result = await runSession("tools-model:1b", reads);
    expect(result.finishReason).toBe("done");
    expect(reads).toEqual(["a.txt"]);
    expect(ollama.chats.every((body) => Array.isArray(body["tools"]) && (body["tools"] as unknown[]).length === 1)).toBe(true);
  });

  it("sends no native tools to a model without them and still runs its text tool call", async () => {
    const ollama = fakeOllama({ status: 200, capabilities: ["completion"] }, (body, index) => {
      if (body["tools"] !== undefined) return HttpResponse.json({ error: "plain-model does not support tools" }, { status: 400 });
      return index === 0 ? ndjson(done(TEXT_CALL)) : ndjson(done("finished"));
    });
    const reads: string[] = [];
    const result = await runSession("plain-model:1b", reads);
    expect(result.finishReason).toBe("done");
    expect(reads).toEqual(["a.txt"]);
    expect(ollama.chats).toHaveLength(2);
    expect(ollama.chats.some((body) => "tools" in body)).toBe(false);
    // The prompt still declares the tool, so the model knows how to call it.
    const system = (ollama.chats[0]!["messages"] as { role: string; content: string }[])[0]!;
    expect(system.content).toContain("read_file");
  });

  it("keeps native tools when the runtime does not say, and falls back once when they are refused", async () => {
    const ollama = fakeOllama({ status: 200 }, (body, index) => {
      if (body["tools"] !== undefined) return HttpResponse.json({ error: "registry.ollama.ai/library/old-model does not support tools" }, { status: 400 });
      return index === 1 ? ndjson(done(TEXT_CALL)) : ndjson(done("finished"));
    });
    const reads: string[] = [];
    const client = createHeadlessOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 });
    const result = await runSession("old-model:1b", reads, client);
    expect(result.finishReason).toBe("done");
    expect(reads).toEqual(["a.txt"]);
    expect(ollama.chats.map((body) => "tools" in body)).toEqual([true, false, false]);
    // The refusal is remembered: the next run on this client sends none.
    const again = await runSession("old-model:1b", [], client);
    expect(again.finishReason).toBe("done");
    expect(ollama.chats.slice(3).some((body) => "tools" in body)).toBe(false);
    expect(await client.nativeToolSupport!("old-model:1b")).toBe("unsupported");
  });

  it("keeps native tools when the capability probe fails", async () => {
    // /api/show also feeds the context-window check, so the probe itself fails here.
    const ollama = fakeOllama({ status: 200, capabilities: ["completion"] }, () => ndjson(done("finished")));
    const client = createHeadlessOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 });
    const failing = { ...client, nativeToolSupport: async () => { throw new Error("probe down"); } };
    const result = await runSession("probe-fails:1b", [], failing);
    expect(result.finishReason).toBe("done");
    expect(ollama.chats.every((body) => "tools" in body)).toBe(true);
  });

  it("reports unknown when the runtime cannot be asked", async () => {
    const { createToolCapabilityProbe } = await import("../../../modules/coding/llm/ollamaToolCapability.js");
    const offline = createToolCapabilityProbe({ postJson: async () => { throw new TypeError("fetch failed"); } });
    expect(await offline.probe("any:1b")).toBe("unknown");
    const failing = createToolCapabilityProbe({ postJson: async () => new Response("{}", { status: 500 }) });
    expect(await failing.probe("any:1b")).toBe("unknown");
    expect(failing.cached("any:1b")).toBe("unknown");
  });

  it("does not retry an unrelated server error", async () => {
    const ollama = fakeOllama({ status: 200 }, () => HttpResponse.json({ error: "out of memory" }, { status: 500 }));
    const result = await runSession("broken:1b", []);
    expect(result.finishReason).toBe("error");
    expect(ollama.chats).toHaveLength(1);
  });
});

describe("extension: OllamaClient", () => {
  const request = (model: string): LLMChatRequest => ({
    model, stream: true, messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read_file", description: "Read.", parameters: { type: "object" } } }],
  });
  const drain = async (client: ReturnType<typeof createOllamaClient>, model: string) => {
    const chunks = [];
    for await (const chunk of client.streamChat(request(model))) chunks.push(chunk);
    return chunks;
  };

  it("keeps tools for a model that reports them", async () => {
    const ollama = fakeOllama({ status: 200, capabilities: ["completion", "tools"] }, () => ndjson(done("ok")));
    await drain(createOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 }), "tools-model:1b");
    expect(ollama.chats.map((body) => "tools" in body)).toEqual([true]);
  });

  it("drops tools for a model without them", async () => {
    const ollama = fakeOllama({ status: 200, capabilities: ["completion"] }, () => ndjson(done("ok")));
    const chunks = await drain(createOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 }), "plain-model:1b");
    expect(chunks.at(-1)?.message.content).toBe("ok");
    expect(ollama.chats.map((body) => "tools" in body)).toEqual([false]);
  });

  it("retries once without tools when an unknown model refuses them, then remembers", async () => {
    const ollama = fakeOllama({ status: 200 }, (body) => body["tools"] !== undefined
      ? HttpResponse.json({ error: "old-model does not support tools" }, { status: 400 })
      : ndjson(done("ok")));
    const client = createOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 });
    await drain(client, "old-model:1b");
    await drain(client, "old-model:1b");
    expect(ollama.chats.map((body) => "tools" in body)).toEqual([true, false, false]);
  });

  it("surfaces an unrelated error without a retry", async () => {
    const ollama = fakeOllama({ status: 200 }, () => HttpResponse.json({ error: "bad" }, { status: 400 }));
    await expect(drain(createOllamaClient({ baseUrl: BASE, timeoutMs: 5_000 }), "x:1b")).rejects.toThrow(/Ollama chat request failed/);
    expect(ollama.chats).toHaveLength(1);
  });
});
