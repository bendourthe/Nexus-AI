/**
 * v2.17.0 T051 (DF-174) -- pinned models stay resident on both hosts. The real
 * ModelPinRegistry feeds keep_alive into the actual inference request of the
 * desktop HeadlessAgentSession and the extension AgentLoop; pins persist
 * through the settings store; the extension Memory panel pins, unpins and
 * unloads from its Models tab. Only the model client and fetch are fakes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelPinRegistry } from "../../../core/registry/ModelPinRegistry.js";
import { InMemorySettingsStore } from "../../../core/storage/SettingsStore.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import { collectMessages, makeConversationManager, mockOf } from "../../helpers/factories.js";

const MODEL = "gemma4:e4b";

function recordingLlm(requests: LLMChatRequest[]): LLMClient {
  return {
    async checkHealth() { return true; },
    async listModels() { return []; },
    async *streamChat(request: LLMChatRequest) {
      requests.push(request);
      yield { message: { role: "assistant", content: "done" }, done: true };
    },
  } as LLMClient;
}

let ws: string;
beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "pin-ka-")); });
afterEach(() => { fs.rmSync(ws, { recursive: true, force: true }); vi.unstubAllGlobals(); });

describe("desktop: HeadlessAgentSession request keep_alive", () => {
  it("sends -1 for a pinned model and the default after unpinning", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    await pins.setPinned(MODEL, true);
    const requests: LLMChatRequest[] = [];
    const session = new HeadlessAgentSession(recordingLlm(requests), [], undefined, {
      resolveKeepAlive: (m) => pins.keepAliveFor(m),
    });
    await session.run({ task: "t", workdir: ws, model: MODEL, llmOptions: { num_ctx: 32_768 } });
    expect(requests.at(-1)?.keep_alive).toBe(-1);
    await pins.setPinned(MODEL, false);
    await session.run({ task: "t", workdir: ws, model: MODEL, llmOptions: { num_ctx: 32_768 } });
    expect(requests.at(-1)?.keep_alive).toBe("5m");
  });

  it("omits keep_alive when no resolver is wired", async () => {
    const requests: LLMChatRequest[] = [];
    await new HeadlessAgentSession(recordingLlm(requests), []).run({ task: "t", workdir: ws, model: MODEL, llmOptions: { num_ctx: 32_768 } });
    expect(requests.at(-1)).not.toHaveProperty("keep_alive");
  });
});

describe("extension: AgentLoop request keep_alive", () => {
  it("the real inference request carries -1 for a pinned model", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    await pins.setPinned(MODEL, true);
    const requests: LLMChatRequest[] = [];
    const registry = mockOf<ToolRegistry>({ execute: vi.fn(), register: vi.fn(), has: vi.fn(() => true) });
    const loop = new AgentLoop(recordingLlm(requests) as never, makeConversationManager(), registry, MODEL, 5,
      undefined, undefined, undefined, { passStateGating: false, resolveKeepAlive: (m) => pins.keepAliveFor(m) });
    const { postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.keep_alive === -1)).toBe(true);
  });
});

describe("pins persist through the settings store", () => {
  it("a new registry over the same store hydrates the pin", async () => {
    const store = new InMemorySettingsStore();
    await new ModelPinRegistry({ settings: store }).setPinned(MODEL, true);
    const reopened = new ModelPinRegistry({ settings: store });
    await reopened.hydrate();
    expect(reopened.keepAliveFor(MODEL)).toBe(-1);
  });
});

describe("extension: Memory panel Models tab", () => {
  it("lists records and pins, unpins and unloads through the panel messages", async () => {
    const { MemoryPanel } = await import("../../../src/panels/MemoryPanel.js");
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    pins.recordLoad(MODEL);
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const posted: Record<string, unknown>[] = [];
    let handler: ((msg: unknown) => void) | null = null;
    const view = {
      webview: {
        options: {},
        html: "",
        cspSource: "vscode-resource:",
        onDidReceiveMessage: (cb: (msg: unknown) => void) => { handler = cb; return { dispose() {} }; },
        postMessage: async (msg: Record<string, unknown>) => { posted.push(msg); return true; },
      },
      onDidDispose: () => ({ dispose() {} }),
    };
    const panel = new MemoryPanel({ fsPath: ws } as never, {
      getMemoryFiles: () => null,
      getMemoryStore: () => null,
      getModelPins: () => pins,
      getOllamaUrl: () => "http://127.0.0.1:11434",
    });
    panel.resolveWebviewView(view as never, {} as never, {} as never);
    const send = async (msg: unknown): Promise<void> => {
      handler?.(msg);
      await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
    };

    await send({ type: "ready" });
    const snapshot = posted.find((m) => m.type === "memorySnapshot") as { models?: { records: { model: string; pinned: boolean }[] } };
    expect(snapshot.models?.records).toEqual([expect.objectContaining({ model: MODEL, pinned: false })]);

    posted.length = 0;
    await send({ type: "modelPin", model: MODEL });
    await vi.waitFor(() => expect(pins.isPinned(MODEL)).toBe(true));
    expect(pins.keepAliveFor(MODEL)).toBe(-1);

    posted.length = 0;
    await send({ type: "modelUnpin", model: MODEL });
    await vi.waitFor(() => expect(pins.isPinned(MODEL)).toBe(false));

    posted.length = 0;
    await send({ type: "modelUnload", model: MODEL });
    await vi.waitFor(() => expect(posted.some((m) => m.type === "memoryToast")).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:11434/api/generate", expect.objectContaining({
      body: JSON.stringify({ model: MODEL, keep_alive: 0, prompt: "" }),
    }));
    expect(posted.find((m) => m.type === "memoryToast")?.text).toBe(`Unloaded ${MODEL}.`);
  });
});
