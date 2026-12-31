import { describe, it, expect, afterEach, vi } from "vitest";
import { createLmStudioClient, probeLmStudio } from "../../../modules/coding/llm/LmStudioClient.js";
import type { LLMStreamChunk } from "../../../modules/coding/llm/types.js";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = vi.fn(impl) as unknown as typeof fetch;
}

describe("LmStudioClient", () => {
  it.each(["sentinel", "eof"])("retains late usage after finish_reason at %s", async (ending) => {
    const frames = [
      { choices: [{ delta: { content: "Hello " }, finish_reason: null }] },
      { choices: [{ delta: { content: "tail" }, finish_reason: "stop" }] },
      { choices: [{ delta: { content: "IGNORED" }, finish_reason: null }] },
      { choices: [], usage: { prompt_tokens: 12_000, completion_tokens: 17 } },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n`);
    if (ending === "sentinel") frames.push("data: [DONE]\n");
    mockFetch(async () => new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } }));
    const client = createLmStudioClient({ baseUrl: "http://127.0.0.1:1234", timeoutMs: 1000 });
    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of client.streamChat({ model: "m", messages: [], stream: true })) chunks.push(chunk);
    expect(chunks.map((chunk) => chunk.message.content).join("")).toBe("Hello tail");
    expect(chunks.filter((chunk) => chunk.done)).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({ done: true, prompt_eval_count: 12_000, eval_count: 17, usage: { prompt_tokens: 12_000, completion_tokens: 17 } });
  });

  it("checkHealth returns true on a valid 200 /v1/models response", async () => {
    mockFetch(async (_url, init) => {
      expect(init?.redirect).toBe("error");
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    const client = createLmStudioClient({
      baseUrl: "http://127.0.0.1:1234",
      timeoutMs: 1000,
    });
    expect(await client.checkHealth()).toBe(true);
  });

  it("checkHealth returns false on a non-OK response", async () => {
    mockFetch(async () => new Response("", { status: 500 }));
    const client = createLmStudioClient({
      baseUrl: "http://127.0.0.1:1234",
      timeoutMs: 1000,
    });
    expect(await client.checkHealth()).toBe(false);
  });

  it("listModels maps OpenAI shape to LLMModel", async () => {
    mockFetch(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "gemma-4-9b", created: 1000000 },
            { id: "gemma-4-2b" },
          ],
        }),
        { status: 200 },
      ),
    );
    const client = createLmStudioClient({
      baseUrl: "http://127.0.0.1:1234",
      timeoutMs: 1000,
    });
    const models = await client.listModels();
    expect(models).toHaveLength(2);
    expect(models[0]!.name).toBe("gemma-4-9b");
    expect(models[0]!.modified_at).not.toBe("");
  });

  it("embed returns the first embedding from /v1/embeddings", async () => {
    mockFetch(async (url) => {
      expect(url).toContain("/v1/embeddings");
      return new Response(
        JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
        { status: 200 },
      );
    });
    const client = createLmStudioClient({
      baseUrl: "http://127.0.0.1:1234",
      timeoutMs: 1000,
    });
    const result = await client.embed!("hello", "nomic-embed-text");
    expect(result.available).toBe(true);
    expect(result.embedding).toEqual([0.1, 0.2, 0.3]);
  });

  it("embed reports available=false on 404", async () => {
    mockFetch(async () => new Response("", { status: 404 }));
    const client = createLmStudioClient({
      baseUrl: "http://127.0.0.1:1234",
      timeoutMs: 1000,
    });
    const result = await client.embed!("hello", "nomic-embed-text");
    expect(result.available).toBe(false);
    expect(result.embedding).toBeNull();
  });

  it("streamChat parses OpenAI SSE delta frames", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{"content":"hel"},"finish_reason":null}]}\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":null}]}\n',
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n"));
        controller.close();
      },
    });
    mockFetch(async () =>
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
    const client = createLmStudioClient({
      baseUrl: "http://127.0.0.1:1234",
      timeoutMs: 1000,
    });
    const chunks: string[] = [];
    let sawDone = false;
    for await (const chunk of client.streamChat({
      model: "gemma-4",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })) {
      if (chunk.message.content) chunks.push(chunk.message.content);
      if (chunk.done) sawDone = true;
    }
    expect(chunks.join("")).toBe("hello");
    expect(sawDone).toBe(true);
  });

  it("probeLmStudio returns false when the endpoint is unreachable", async () => {
    mockFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    const ok = await probeLmStudio("http://127.0.0.1:65535", 500);
    expect(ok).toBe(false);
  });

  it("rejects non-loopback baseUrl in createLmStudioClient and probeLmStudio (v2.21.7 T010)", async () => {
    expect(() => createLmStudioClient({ baseUrl: "https://api.example.com" })).toThrow(/MCP Registry Policy/);
    await expect(probeLmStudio("http://192.168.1.20:1234", 500)).rejects.toThrow(/MCP Registry Policy/);
  });

  it.each(["{}", "<html>ok</html>", "{bad json"])(
    "checkHealth and probeLmStudio return false on HTTP 200 invalid /v1/models body %s (v2.21.7 T010)",
    async (badBody) => {
      mockFetch(async () => new Response(badBody, { status: 200 }));
      const client = createLmStudioClient({ baseUrl: "http://127.0.0.1:1234", timeoutMs: 1000 });
      expect(await client.checkHealth()).toBe(false);
      expect(await probeLmStudio("http://127.0.0.1:1234", 1000)).toBe(false);
    },
  );

  it("maps num_predict to max_tokens, omits max_tokens when only num_ctx is set, and passes redirect error (v2.21.7 T010)", async () => {
    const bodies: Record<string, unknown>[] = [];
    mockFetch(async (_url, init) => {
      expect(init?.redirect).toBe("error");
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("data: [DONE]\n", { headers: { "Content-Type": "text/event-stream" } });
    });
    const client = createLmStudioClient({ baseUrl: "http://127.0.0.1:1234", timeoutMs: 1000 });
    for await (const _c of client.streamChat({ model: "m", messages: [], stream: true, options: { num_predict: 512, num_ctx: 32_768 } })) {
      // drain
    }
    for await (const _c of client.streamChat({ model: "m", messages: [], stream: true, options: { num_ctx: 32_768 } })) {
      // drain
    }
    expect(bodies[0]?.max_tokens).toBe(512);
    expect("max_tokens" in (bodies[1] ?? {})).toBe(false);
  });

  it("parses reasoning_content and reasoning into message.thinking, preserves done_reason and usage.reasoning_tokens (v2.21.7 T010)", async () => {
    const frames = [
      { choices: [{ delta: { reasoning_content: "step 1", reasoning: "ignored-dup" }, finish_reason: null }] },
      { choices: [{ delta: { reasoning: " step 2" }, finish_reason: null }] },
      { choices: [{ delta: { content: "answer" }, finish_reason: "length" }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 25, reasoning_tokens: 12 } },
    ].map((f) => `data: ${JSON.stringify(f)}\n`);
    frames.push("data: [DONE]\n");
    mockFetch(async () => new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } }));
    const client = createLmStudioClient({ baseUrl: "http://127.0.0.1:1234", timeoutMs: 1000 });
    const chunks: LLMStreamChunk[] = [];
    for await (const c of client.streamChat({ model: "m", messages: [], stream: true })) chunks.push(c);
    expect(chunks.map((c) => c.message.thinking ?? "").join("")).toBe("step 1 step 2");
    expect(chunks.map((c) => c.message.content).join("")).toBe("answer");
    expect(chunks.at(-1)).toMatchObject({
      done: true,
      done_reason: "length",
      usage: { prompt_tokens: 100, completion_tokens: 25, reasoning_tokens: 12 },
    });
  });

  it("fails closed when SSE line buffer exceeds maximum size (v2.21.7 T010)", async () => {
    const huge = "x".repeat(2 * 1024 * 1024 + 1024);
    mockFetch(async () => new Response(`data: ${huge}`, { headers: { "Content-Type": "text/event-stream" } }));
    const client = createLmStudioClient({ baseUrl: "http://127.0.0.1:1234", timeoutMs: 1000 });
    await expect(async () => {
      for await (const _c of client.streamChat({ model: "m", messages: [], stream: true })) {
        // never reached
      }
    }).rejects.toThrow(/SSE line buffer exceeded/i);
  });
});
