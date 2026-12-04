/**
 * v1.20.0 Phase 1 (A1) -- bytes-in parser over `OcrParseManager`.
 *
 * The `parse_document` tool (VS Code and headless) owns path resolution. This
 * adapter only ever sees base64, starts a job, and drains it to a terminal
 * result. A second overlapping call is rejected (not queued) so two `parse`
 * RPCs cannot interleave on the Python child's synchronous stdin loop.
 */

import type { OcrParseManager, OcrParseResult } from "./OcrParseManager.js";

/** What both `HeadlessDocumentParser` and `DocumentParser` need back. */
export interface BytesDocumentParser {
  parse(
    documentBase64: string,
    opts?: { readonly maxPages?: number },
  ): Promise<{
    readonly engine: string;
    readonly text: string;
    readonly markdown: string | null;
    readonly pageCount: number;
    /**
     * v2.11.0 Phase 3.1 -- per-page text the runtime already returns. Additive:
     * `parse_document` ignores it, so its output is unchanged.
     */
    readonly pages: ReadonlyArray<{ readonly index: number; readonly text: string }>;
    /** Number of pages actually returned. */
    readonly pagesParsed: number;
    /**
     * v2.17.0 T093 (DF-147): the document's own page total before any cap;
     * null when its format has no page boundaries or the runtime is older.
     */
    readonly totalPages: number | null;
    /**
     * True when the result does not cover the whole document. With a known
     * total it is exact; without one, a page list that disagrees with
     * `pageCount` or reaches the requested cap is treated as partial.
     */
    readonly partial: boolean;
  }>;
}

/**
 * v2.17.0 T093 (DF-147): the page summary both `parse_document` tools print.
 * A known total that exceeds what was parsed is stated as truncation; a
 * partial result with no known total (format without pages, or an older
 * runtime) says it may be truncated.
 */
export function describeParsedPages(parsed: {
  readonly pageCount: number;
  readonly pagesParsed?: number;
  readonly totalPages?: number | null;
  readonly partial?: boolean;
}): string {
  const done = parsed.pagesParsed ?? parsed.pageCount;
  const total = parsed.totalPages;
  if (typeof total === "number" && done < total) {
    return `${done} of ${total} page(s); truncated at the page cap`;
  }
  if (typeof total !== "number" && parsed.partial === true) {
    return `${done} page(s); may be truncated at the page cap`;
  }
  return `${done} page(s)`;
}

export const DOCUMENT_PARSER_BUSY =
  "document parser is busy: a previous parse is still running";

export interface HeadlessOcrParserOptions {
  /** Drain poll cadence. Tests pass 0 so the event loop yields without sleeping. */
  readonly pollMs?: number;
}

const DEFAULT_POLL_MS = 50;

async function waitForJob(
  manager: OcrParseManager,
  jobId: string,
  pollMs: number,
): Promise<OcrParseResult> {
  for (;;) {
    const drained = manager.drain(jobId);
    const err = drained.events.find((e) => e.kind === "error");
    if (err) {
      throw new Error(err.message ?? "document parse failed");
    }
    if (drained.done) {
      if (!drained.result) {
        throw new Error("document parse produced no result");
      }
      return drained.result;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollMs);
    });
  }
}

/**
 * Wrap an `OcrParseManager` as a bytes-in parser. The Python child (or the
 * in-memory stub) is reached only through the manager; no filesystem path is
 * forwarded.
 */
export function createHeadlessOcrParser(
  manager: OcrParseManager,
  options: HeadlessOcrParserOptions = {},
): BytesDocumentParser {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  let inflight = false;

  return {
    async parse(documentBase64, opts) {
      if (!documentBase64) {
        throw new Error("invalid-params: documentBase64 is required");
      }
      if (inflight) {
        throw new Error(DOCUMENT_PARSER_BUSY);
      }
      inflight = true;
      try {
        const jobId = manager.start({
          documentBase64,
          maxPages: opts?.maxPages,
        });
        const result = await waitForJob(manager, jobId, pollMs);
        const pages = Array.isArray(result.pages) ? result.pages : [];
        const cap = opts?.maxPages;
        return {
          engine: result.engine,
          text: result.text,
          markdown: result.markdown,
          pageCount: result.pageCount,
          pages,
          pagesParsed: pages.length,
          totalPages: result.totalPages,
          partial:
            result.totalPages !== null
              ? result.truncated || pages.length < result.totalPages
              : pages.length !== result.pageCount || (cap !== undefined && pages.length >= cap),
        };
      } finally {
        inflight = false;
      }
    },
  };
}
