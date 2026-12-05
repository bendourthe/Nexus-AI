/**
 * v2.17.0 T093 (DF-147) -- the header above a parsed document in Chat and
 * Coding never presents a capped parse as the whole document.
 */

import { describe, expect, it } from "vitest";

import { parsedDocumentHeader } from "../src/modules/chat/documentClient";

const base = { engine: "rapidocr", text: "t", markdown: null, pages: [] };

describe("parsedDocumentHeader", () => {
  it("states the cap when fewer pages were parsed than the document has", () => {
    expect(parsedDocumentHeader({ ...base, pageCount: 200, totalPages: 230, truncated: true })).toBe(
      "Parsed 200 of 230 pages with rapidocr (stopped at the page cap):",
    );
  });

  it("keeps the existing wording for a complete parse", () => {
    expect(parsedDocumentHeader({ ...base, pageCount: 3, totalPages: 3, truncated: false })).toBe(
      "Parsed 3 pages with rapidocr:",
    );
    expect(parsedDocumentHeader({ ...base, pageCount: 1, totalPages: 1 })).toBe("Parsed with rapidocr:");
  });

  it("does not invent a total the runtime did not report", () => {
    expect(parsedDocumentHeader({ ...base, pageCount: 4, totalPages: null })).toBe("Parsed 4 pages with rapidocr:");
    expect(parsedDocumentHeader({ ...base, pageCount: 4 })).toBe("Parsed 4 pages with rapidocr:");
  });
});
