import { describe, it, expect, vi } from "vitest";
import {
  parseAgentToolCalls,
  stripAgentToolCalls,
  toolCallSyntax,
  toolFormatForModel,
} from "../../../modules/coding/llm/parseAgentToolCalls.js";
import { TOOL_FORMAT_NAMES } from "../../../modules/coding/llm/ToolCallFormat.js";

describe("toolCallSyntax", () => {
  it.each(TOOL_FORMAT_NAMES.filter((f) => f !== "none"))(
    "teaches %s a call its own parser reads with the arguments intact",
    (format) => {
      const { example } = toolCallSyntax(format);
      const parsed = parseAgentToolCalls(example, format);
      expect(parsed.results).toHaveLength(1);
      const first = parsed.results[0];
      expect(first?.ok).toBe(true);
      if (first?.ok) {
        expect(first.call.tool).toBe("read_file");
        expect(first.call.parameters).toEqual({ path: "src/index.ts" });
      }
    },
  );

  it("never teaches Gemma JSON arguments, which its parser reads as empty", () => {
    const parsed = parseAgentToolCalls('<|tool_call>call:read_file{"path": "src/index.ts"}<tool_call|>', "gemma4-xml");
    expect(parsed.results[0]?.ok && parsed.results[0].call.parameters).toEqual({});
    expect(toolCallSyntax("gemma4-xml").instruction).not.toContain('{"');
  });

  it("gives no call example to a model without tool support", () => {
    expect(toolCallSyntax("none").example).toBe("");
  });
});

describe("parseAgentToolCalls", () => {
  it("keeps Gemma XML parsing byte-identical for gemma4-xml", () => {
    const text =
      '<|tool_call>call:read_file{path:<|"|>src/extension.ts<|"|>}<tool_call|>';
    const parsed = parseAgentToolCalls(text, "gemma4-xml");
    expect(parsed.hasAny).toBe(true);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]?.ok).toBe(true);
    if (parsed.results[0]?.ok) {
      expect(parsed.results[0].call.tool).toBe("read_file");
    }
  });

  it("parses llama3-json into AgentLoop ParseResult shape", () => {
    const text = JSON.stringify({
      name: "read_file",
      parameters: { path: "README.md" },
    });
    const parsed = parseAgentToolCalls(text, "llama3-json");
    expect(parsed.hasAny).toBe(true);
    expect(parsed.results[0]?.ok).toBe(true);
    if (parsed.results[0]?.ok) {
      expect(parsed.results[0].call.tool).toBe("read_file");
      expect(parsed.results[0].call.parameters.path).toBe("README.md");
    }
  });

  it("defaults unknown models to gemma4-xml", () => {
    expect(toolFormatForModel("not-a-real-model")).toBe("gemma4-xml");
  });

  it("strips llama3-json raw from the assistant text", () => {
    const text = '{"name":"read_file","parameters":{"path":"a.ts"}} leftover';
    const stripped = stripAgentToolCalls(text, "llama3-json");
    expect(stripped).not.toContain("read_file");
  });
});

describe("unloadOllamaModel", () => {
  it("posts keep_alive 0 to /api/generate", async () => {
    const { unloadOllamaModel } = await import(
      "../../../modules/coding/llm/ollamaUnload.js"
    );
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await unloadOllamaModel({
      model: "gemma4:e4b",
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      model: "gemma4:e4b",
      keep_alive: 0,
    });
  });
});


describe("native tool-call identity", () => {
  it("preserves a backend-supplied id and allocates an omitted id once", () => {
    const parsed = parseAgentToolCalls("", "gemma4-xml", [
      { id: "native-call-a", function: { name: "read_file", arguments: {} } },
      { function: { name: "read_file", arguments: {} } },
    ]);
    expect(parsed.results[0]).toMatchObject({ ok: true, call: { id: "native-call-a" } });
    expect(parsed.results[1]).toMatchObject({ ok: true, call: { id: expect.any(String) } });
  });
  it("rejects duplicate ids as a batch", () => {
    const call = { id: "same-id", function: { name: "read_file", arguments: {} } };
    expect(() => parseAgentToolCalls("", "gemma4-xml", [call, call])).toThrow(/duplicate native/);
  });
  it.each(["", "x".repeat(201), "bad\u0000id", "TOKEN=abcdefghijklmnop"])("rejects an invalid supplied native id %#", id => {
    expect(() => parseAgentToolCalls("", "gemma4-xml", [{ id, function: { name: "read_file", arguments: {} } }])).toThrow(/native tool-call id/);
  });
});
