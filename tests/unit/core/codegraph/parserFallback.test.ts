/**
 * v2.17.0 T038 -- honest regex fallback (DF-239#4, DF-242#4).
 *
 * This file never calls initTreeSitter(), so no grammar is loaded in its
 * module graph. The shared boundary must then say it used the regex extractor
 * and why, and chunks must carry that identity instead of passing as parser
 * output.
 */

import { describe, expect, it } from "vitest";
import { extractSymbols, isTreeSitterReady } from "../../../../core/codegraph/scanner/index.js";
import { AstChunker } from "../../../../core/memory/chunkers/index.js";

describe("T038 regex fallback is explicit", () => {
  it("reports the regex extractor and the reason when no grammar is loaded", () => {
    expect(isTreeSitterReady()).toBe(false);
    const r = extractSymbols("export function single() { return 1; }\n", "typescript");
    expect(r.extractor).toBe("regex");
    expect(r.fallbackReason).toBe("grammar-unavailable");
    expect(r.symbols.map((s) => s.name)).toContain("single");
  });

  it("marks symbol chunks from the fallback as regex, never as the parser", () => {
    const chunks = new AstChunker().chunk({
      filePath: "src/f.ts",
      content: "export function first() {\n  return 1;\n}\n\nexport function second() {\n  return 2;\n}\n",
    });
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) {
      expect(c.origin).toBe("ast");
      expect(c.extractor).toBe("regex");
    }
  });
});
