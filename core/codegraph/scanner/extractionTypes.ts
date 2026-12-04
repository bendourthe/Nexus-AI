/**
 * v1.4.0 Phase 7 (T022 / gap 3.3.P2.G) -- shared symbol/call extraction types.
 *
 * Extracted into their own module so both the regex extractor (RepoScanner.ts)
 * and the Tree-sitter extractor (TreeSitterScanner.ts) can import them without
 * a circular dependency (RepoScanner.extractSymbols delegates to the
 * Tree-sitter path, so RepoScanner imports TreeSitterScanner, which would
 * otherwise have to import its types back from RepoScanner).
 */

import type { SymbolKind } from "../types.js";

export interface ExtractedSymbol {
  readonly name: string;
  readonly kind: SymbolKind;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly signatureText: string;
}

export type ExtractedSymbolRef = ExtractedSymbol;

export interface ExtractedCall {
  readonly calleeName: string;
  readonly line: number;
}

/** v2.17.0 T038: which extractor produced a result, so fallback is visible. */
export type ExtractorKind = "tree-sitter" | "regex";

/** Why the shared boundary used the regex extractor instead of Tree-sitter. */
export type ExtractorFallbackReason = "grammar-unavailable" | "parse-error";

export interface ExtractionResult {
  readonly symbols: readonly ExtractedSymbol[];
  readonly calls: readonly ExtractedCall[];
  /** Set by `extractSymbols`; direct extractor calls may omit it. */
  readonly extractor?: ExtractorKind;
  /** Present only when `extractor` is `regex` because Tree-sitter could not run. */
  readonly fallbackReason?: ExtractorFallbackReason;
}
