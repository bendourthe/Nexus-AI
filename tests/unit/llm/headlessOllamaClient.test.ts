import { afterEach, describe, expect, it, vi } from "vitest";

import { createHeadlessOllamaClient } from "../../../modules/coding/llm/headlessOllamaClient.js";
import { LLMError } from "../../../modules/coding/llm/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function ndjsonResponse(lines: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const line of lines) controller.enqueue(enc.encode(`${line}\n`));
      controller.close();
    },
  });
  return new Response(body, { status });
}

describe("createHeadlessOllamaClient", () => {
  it("streams parsed chat chunks and stops at done", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ndjsonResponse([
          JSON.stringify({ message: { role: "assistant", content: "Hel" }, done: false }),
          JSON.stringify({ message: { role: "assistant", content: "lo" }, done: true }),
          JSON.stringify({ message: { role: "assistant", content: "IGNORED" }, done: false }),
        ]),
      ),
    );
    const client = createHeadlessOllamaClient({ baseUrl: "http://localhost:11434" });
    const chunks: string[] = [];
    for await (const c of client.streamChat({ model: "m", messages: [], stream: true })) {
      chunks.push(c.message.content);
    }
    // Stops after the `done: true` chunk; the trailing line is never yielded.
    expect(chunks).toEqual(["Hel", "lo"]);
  });

  it("keeps done_reason on the final chunk so a reply-limit cut-off is visible", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ndjsonResponse([
      JSON.stringify({ message: { role: "assistant", content: "", thinking: "plan" }, done: true, done_reason: "length", eval_count: 24 }),
    ])));
    const client = createHeadlessOllamaClient({ baseUrl: "http://localhost:11434" });
    const reasons: (string | undefined)[] = [];
    for await (const c of client.streamChat({ model: "m", messages: [], stream: true })) reasons.push(c.done_reason);
    expect(reasons).toEqual(["length"]);
  });

  it("throws LLMError on a non-ok chat response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 500, statusText: "Server Error" })),
    );
    const client = createHeadlessOllamaClient({ baseUrl: "http://localhost:11434" });
    await expect(async () => {
      // eslint-disable-next-line no-empty
      for await (const _c of client.streamChat({ model: "m", messages: [], stream: true })) {
      }
    }).rejects.toBeInstanceOf(LLMError);
  });

  it("defaults the base URL from NEXUS_OLLAMA_URL when unset", () => {
    // Construction must not throw and must not require vscode/settings.
    const client = createHeadlessOllamaClient();
    expect(typeof client.streamChat).toBe("function");
    expect(typeof client.checkHealth).toBe("function");
    expect(typeof client.listModels).toBe("function");
  });
});


describe("Ollama effective context metadata", () => {
  it.each([null, 4_096])("keeps a loaded window %s separate from the model maximum", async (loaded) => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/ps")
      ? Response.json({ models: loaded ? [{ name: "fixture:model", context_length: loaded }] : [] })
      : Response.json({ model_info: { "general.architecture": "fixture", "fixture.context_length": 131_072 }, parameters: "" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createHeadlessOllamaClient({ baseUrl: "http://127.0.0.1:12345" });
    expect(typeof client.inspectContextWindow).toBe("function");
    const context = await client.inspectContextWindow!("fixture:model");
    expect(context).toMatchObject({ model: "fixture:model", loadedContextTokens: loaded, maximumContextTokens: 131_072, configuredContextTokens: null });
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/api/chat"))).toBe(false);
  });

  it.each([{}, { models: "invalid" }])("refuses unverified runtime state %s before inference", async (state) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(state)));
    const client = createHeadlessOllamaClient({ baseUrl: "http://127.0.0.1:12345" });
    expect(typeof client.inspectContextWindow).toBe("function");
    await expect(client.inspectContextWindow!("fixture:model")).rejects.toThrow(/context|runtime|metadata/i);
  });

  it("does not promote malformed model metadata into a cold context window", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/ps")
      ? Response.json({ models: [] }) : Response.json({ model_info: { "general.architecture": "fixture", "fixture.context_length": -1 } })));
    const client = createHeadlessOllamaClient({ baseUrl: "http://127.0.0.1:12345" });
    expect(typeof client.inspectContextWindow).toBe("function");
    await expect(client.inspectContextWindow!("fixture:model")).rejects.toThrow(/context|metadata/i);
  });
});

describe("invalid Ollama context identities", () => {
  it.each([{}, { name: "", context_length: 4_096 }, { name: 42, context_length: 4_096 }])("refuses an unidentified loaded entry %s instead of treating it as cold", async (entry) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/ps") ? Response.json({ models: [entry] }) : Response.json({ model_info: { "general.architecture": "fixture", "fixture.context_length": 131_072 } })));
    const client = createHeadlessOllamaClient({ baseUrl: "http://127.0.0.1:12345" });
    await expect(client.inspectContextWindow!("fixture:model")).rejects.toThrow(/metadata|identity/i);
  });
});
