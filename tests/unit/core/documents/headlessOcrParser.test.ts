/**
 * v1.20.0 Phase 1 (A1) -- bytes-in OCR parser adapter.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DOCUMENT_PARSER_BUSY,
  createHeadlessOcrParser,
  describeParsedPages,
} from "../../../../core/documents/headlessOcrParser.js";
import { OcrParseManager, resetOcrJobIdFactory, setOcrJobIdFactory } from "../../../../core/documents/OcrParseManager.js";
import { InMemoryOcrRuntime } from "../../../../core/documents/OcrRuntimeClient.js";

function okEnvelope(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    engine: "stub",
    text: "hello",
    markdown: null,
    pageCount: 1,
    pages: [{ index: 0, text: "hello" }],
    ...over,
  };
}

let runtime: InMemoryOcrRuntime;

beforeEach(() => {
  let n = 0;
  setOcrJobIdFactory(() => `job-${++n}`);
  runtime = new InMemoryOcrRuntime();
  runtime.setResponse("parse", okEnvelope());
});

afterEach(() => resetOcrJobIdFactory());

describe("createHeadlessOcrParser", () => {
  it("forwards base64 (never a path) and returns the parse envelope", async () => {
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    const result = await parser.parse("QUFB", { maxPages: 3 });
    expect(result.engine).toBe("stub");
    expect(result.text).toBe("hello");
    expect(result.pageCount).toBe(1);
    const request = (runtime.lastParams as { request: Record<string, unknown> }).request;
    expect(request.documentBase64).toBe("QUFB");
    expect(request.maxPages).toBe(3);
    expect(request).not.toHaveProperty("path");
  });

  it("rejects an empty payload", async () => {
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    await expect(parser.parse("")).rejects.toThrow(/documentBase64/);
  });

  it("surfaces a runtime error envelope as a thrown Error", async () => {
    runtime.setResponse("parse", { ok: false, error: "engine-unavailable", message: "install RapidOCR" });
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    await expect(parser.parse("QUFB")).rejects.toThrow(/install RapidOCR/);
  });

  it("passes the runtime's per-page text through (v2.11.0 Phase 3.1)", async () => {
    runtime.setResponse(
      "parse",
      okEnvelope({ pageCount: 2, pages: [{ index: 0, text: "a" }, { index: 1, text: "b" }] }),
    );
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    const result = await parser.parse("QUFB", { maxPages: 200 });
    expect(result.pages.map((p) => p.text)).toStrictEqual(["a", "b"]);
    expect(result.pagesParsed).toBe(2);
    expect(result.partial).toBe(false);
  });

  it("marks a result partial when it reaches the cap or disagrees with pageCount", async () => {
    runtime.setResponse("parse", okEnvelope({ pageCount: 3, pages: [{ index: 0, text: "a" }] }));
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    expect((await parser.parse("QUFB")).partial).toBe(true);
    runtime.setResponse("parse", okEnvelope({ pageCount: 2, pages: [{ index: 0, text: "a" }, { index: 1, text: "b" }] }));
    expect((await parser.parse("QUFB", { maxPages: 2 })).partial).toBe(true);
  });

  it("returns an empty page list rather than failing when the runtime sends none", async () => {
    runtime.setResponse("parse", okEnvelope({ pages: undefined }));
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    const result = await parser.parse("QUFB");
    expect(result.pages).toStrictEqual([]);
    expect(result.pagesParsed).toBe(0);
  });

  it("rejects a second overlapping parse instead of interleaving RPCs", async () => {
    const original = runtime.call.bind(runtime);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.call = async (method, params) => {
      if (method === "parse") await gate;
      return original(method, params);
    };

    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    const first = parser.parse("QUFB");
    await new Promise((r) => setTimeout(r, 0));
    await expect(parser.parse("QkJC")).rejects.toThrow(DOCUMENT_PARSER_BUSY);
    release();
    await expect(first).resolves.toMatchObject({ text: "hello" });
  });
});

// v2.17.0 T093 (DF-147): the true total travels beside the parsed count.
describe("page totals", () => {
  const pages = (n: number) => Array.from({ length: n }, (_, index) => ({ index, text: `p${index}` }));

  it("carries the runtime total and marks a capped parse as partial", async () => {
    runtime.setResponse("parse", okEnvelope({ pageCount: 5, pages: pages(5), totalPages: 230, truncated: true }));
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    const result = await parser.parse("QUFB", { maxPages: 5 });
    expect(result).toMatchObject({ pageCount: 5, pagesParsed: 5, totalPages: 230, partial: true });
    expect(describeParsedPages(result)).toBe("5 of 230 page(s); truncated at the page cap");
  });

  it("is exact when the whole document fits the cap", async () => {
    runtime.setResponse("parse", okEnvelope({ pageCount: 3, pages: pages(3), totalPages: 3, truncated: false }));
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    // Reaching the requested cap is not truncation once the total is known.
    const result = await parser.parse("QUFB", { maxPages: 3 });
    expect(result).toMatchObject({ totalPages: 3, partial: false });
    expect(describeParsedPages(result)).toBe("3 page(s)");
  });

  it("keeps an unknown total unknown and falls back to the cap heuristic", async () => {
    runtime.setResponse("parse", okEnvelope({ pageCount: 2, pages: pages(2), totalPages: null }));
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    const result = await parser.parse("QUFB", { maxPages: 2 });
    expect(result).toMatchObject({ totalPages: null, partial: true });
    expect(describeParsedPages(result)).toBe("2 page(s); may be truncated at the page cap");
  });

  it("treats a malformed total from the runtime as unknown", async () => {
    runtime.setResponse("parse", okEnvelope({ totalPages: -4, truncated: "yes" }));
    const parser = createHeadlessOcrParser(new OcrParseManager(runtime), { pollMs: 0 });
    expect(await parser.parse("QUFB")).toMatchObject({ totalPages: null, partial: false });
  });
});
