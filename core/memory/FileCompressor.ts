/**
 * Opt-in file compression with approximately 2,000-token source shards and one visible semantic aggregate.
 *
 * Every source shard receives a checked local embedding. The canonical writer commits aggregate, shards, provenance and audit together. An optional legacy graph port remains a secondary projection.
 *
 * The setting is off by default and is rechecked during the operation. Disabled, cancelled or failed work never substitutes a partial observation for success.
 */

import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "../observability/redactSecrets.js";
import type { Embedder } from "./LocalEmbedder.js";
import type { OllamaChatLike } from "./ContradictionResolver.js";
import type { LifecycleProvenance } from "./types.js";

/** Default chunk size in approximate tokens (~ 4 chars / token). */
export const DEFAULT_CHUNK_TOKENS = 2_000;
/** Heuristic char-per-token ratio used to size chunks without a tokenizer. */
export const CHARS_PER_TOKEN = 4;

export interface CompressedShard {
  readonly index: number;
  readonly summary: string;
  readonly keyFacts: ReadonlyArray<string>;
  readonly codePatterns: ReadonlyArray<string>;
}

export interface CompressedObservation {
  readonly summary: string;
  readonly keyFacts: ReadonlyArray<string>;
  readonly codePatterns: ReadonlyArray<string>;
  readonly shards: ReadonlyArray<CompressedShard>;
  readonly sourcePath: string;
  readonly chunkCount: number;
  readonly model: string;
}

/**
 * Writer port the compressor uses to materialize the semantic observation.
 * The sidecar implementation uses the canonical `MemoryCompressionStore`; the in-memory
 * hub wraps `InMemorySemanticMemory.upsert(...)`; tests record calls.
 */
export interface EmbeddedCompressionShard extends CompressedShard {
  readonly content: string;
  readonly embedding: Float32Array;
}

export interface SemanticWriter {
  upsert(args: {
    readonly id: string;
    readonly content: string;
    readonly provenance: LifecycleProvenance;
    readonly metadata: { readonly sourcePath: string; readonly chunkCount: number; readonly model: string };
    readonly embedding?: Float32Array | null;
    readonly shards: readonly EmbeddedCompressionShard[];
  }): Promise<void>;
}

/** Optional graph back-reference port. */
export interface GraphLinker {
  link(args: {
    readonly from: string;
    readonly to: string;
    readonly kind: string;
  }): Promise<void>;
}

export interface FileCompressorOptions {
  /** `nexus.memory.compression.enabled`. When `false` (default), `compressFile` is a no-op. */
  readonly enabled?: boolean;
  readonly isEnabled?: () => boolean;
  readonly scopeId?: string | null;
  /** Approximate tokens per chunk. Default 2,000. */
  readonly chunkTokens?: number;
  /** Maximum number of chunks per compression. Default 32 (caps cost). */
  readonly maxChunks?: number;
  /** Maximum file size in bytes. Default 10 MB. Anything larger is rejected. */
  readonly maxFileBytes?: number;
  /** Injectable file reader (defaults to a bounded UTF-8 source snapshot). */
  readonly readFile?: (path: string, signal?: AbortSignal) => Promise<string>;
  /** Injectable clock for deterministic ids. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export type CompressResultKind = "compressed" | "disabled" | "empty" | "too-large" | "llm-failed" | "cancelled" | "read-failed" | "embedding-failed" | "storage-failed" | "invalid-response";

export interface CompressResult {
  readonly kind: CompressResultKind;
  readonly entryId?: string;
  readonly observation?: CompressedObservation;
  readonly message?: string;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Split `text` into approximately equal-sized chunks of `chunkTokens`
 * tokens each (using the `CHARS_PER_TOKEN` heuristic since we deliberately
 * avoid tiktoken on this path -- it is enough to keep prompts under the
 * model's context window). Boundaries prefer paragraph / line breaks when
 * available; falls back to a hard char-count cut.
 */
export function chunkText(text: string, chunkTokens: number = DEFAULT_CHUNK_TOKENS): string[] {
  if (!text) return [];
  const target = Math.max(1, chunkTokens) * CHARS_PER_TOKEN;
  if (text.length <= target) return [text];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + target);
    if (end < text.length) {
      // Prefer the last paragraph break inside the window; otherwise the
      // last newline; otherwise the last whitespace; otherwise hard cut.
      const window = text.slice(cursor, end);
      const para = window.lastIndexOf("\n\n");
      const nl = window.lastIndexOf("\n");
      const ws = window.lastIndexOf(" ");
      const boundary = para > target / 2 ? para : nl > target / 2 ? nl : ws > target / 2 ? ws : -1;
      if (boundary > 0) end = cursor + boundary + 1;
    }
    chunks.push(text.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}

/**
 * Build the per-shard prompt body. Exported for fixture-based tests.
 */
export function buildCompressionPrompt(shardText: string, shardIndex: number, total: number): string {
  return [
    "You are a careful documentation summarizer. Read the following code/text",
    `chunk (shard ${shardIndex + 1} of ${total}) and respond with compact JSON`,
    "on a single line:",
    "",
    '  {"summary":"<one paragraph>","key_facts":["..."],"code_patterns":["..."]}',
    "",
    "Rules: key_facts must be short standalone statements; code_patterns",
    "must be language/library identifiers or short snippets (max 8 entries",
    "each). Reply with only the JSON object on a single line.",
    "",
    "---begin shard---",
    shardText,
    "---end shard---",
  ].join("\n");
}

interface ShardExtraction {
  readonly summary: string;
  readonly keyFacts: string[];
  readonly codePatterns: string[];
}

/**
 * Best-effort parse of the LLM verdict for a shard. Tolerates code fences
 * and trailing prose; returns an empty extraction when nothing is
 * recoverable (the shard's contribution to the aggregate is then empty).
 */
export function parseShardExtraction(raw: string): ShardExtraction {
  if (!raw) return { summary: "", keyFacts: [], codePatterns: [] };
  const stripped = raw.replace(/```(?:json)?/gi, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { summary: stripped.slice(0, 400), keyFacts: [], codePatterns: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return { summary: stripped.slice(0, 400), keyFacts: [], codePatterns: [] };
  }
  if (!parsed || typeof parsed !== "object") {
    return { summary: "", keyFacts: [], codePatterns: [] };
  }
  const obj = parsed as Record<string, unknown>;
  const summary = typeof obj["summary"] === "string" ? (obj["summary"] as string) : "";
  const keyFacts = Array.isArray(obj["key_facts"])
    ? (obj["key_facts"] as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  const codePatterns = Array.isArray(obj["code_patterns"])
    ? (obj["code_patterns"] as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  return { summary, keyFacts, codePatterns };
}

/**
 * Render the aggregated semantic-tier observation as a single Markdown-ish
 * blob suitable for storage in the `content` column. Keeps the JSON-shaped
 * fields in the same text so downstream BM25 / dense indexers see the
 * facts, not just the summary.
 */
export function renderObservationContent(obs: CompressedObservation): string {
  const lines: string[] = [];
  lines.push(`# Compressed observation: ${obs.sourcePath}`);
  lines.push("");
  lines.push(`Model: ${obs.model}`);
  lines.push(`Chunks: ${obs.chunkCount}`);
  lines.push("");
  lines.push("## Summary");
  lines.push(obs.summary || "(no summary)");
  if (obs.keyFacts.length > 0) {
    lines.push("");
    lines.push("## Key facts");
    for (const f of obs.keyFacts) lines.push(`- ${f}`);
  }
  if (obs.codePatterns.length > 0) {
    lines.push("");
    lines.push("## Code patterns");
    for (const p of obs.codePatterns) lines.push(`- ${p}`);
  }
  return lines.join("\n");
}

/**
 * Compose the semantic-tier id for a compression. Stable across reruns on
 * the same path so re-compressing the same file overwrites the previous
 * observation instead of duplicating it.
 */
export function compressionEntryId(sourcePath: string, scopeId?: string | null): string {
  return scopeId === undefined ? `memory.compress::${sourcePath}` : "memory.compress::" + createHash("sha256").update(JSON.stringify([scopeId, sourcePath])).digest("hex");
}

/** Bound allocation and reject a changing or non-UTF8 source before inference. */
export async function readCompressionFile(sourcePath: string, maxBytes: number = DEFAULT_MAX_FILE_BYTES, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error("Compression was cancelled");
  const handle = await fs.open(sourcePath, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maxBytes) throw new Error("Compression requires a regular file within its byte ceiling");
    const buffer = Buffer.alloc(Math.min(before.size + 1, maxBytes + 1));
    let used = 0;
    while (used < buffer.length) {
      if (signal?.aborted) throw new Error("Compression was cancelled");
      const result = await handle.read(buffer, used, buffer.length - used, used);
      if (result.bytesRead === 0) break;
      used += result.bytesRead;
    }
    const after = await handle.stat();
    if (used !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("Compression source changed while it was read; retry the current file");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
    if (text.includes("\0")) throw new Error("Compression source must be text without NUL bytes");
    return text;
  } finally { await handle.close(); }
}

export class FileCompressor {
  private readonly _embedder: Embedder;
  private readonly _writer: SemanticWriter;
  private readonly _graph: GraphLinker | null;
  private readonly _ollama: OllamaChatLike;
  private readonly _enabled: boolean;
  private readonly _isEnabled?: () => boolean;
  private readonly _scopeId?: string | null;
  private readonly _chunkTokens: number;
  private readonly _maxChunks: number;
  private readonly _maxFileBytes: number;
  private readonly _readFile: (path: string, signal?: AbortSignal) => Promise<string>;

  constructor(args: {
    readonly embedder: Embedder;
    readonly writer: SemanticWriter;
    readonly ollama: OllamaChatLike;
    readonly graph?: GraphLinker | null;
    readonly options?: FileCompressorOptions;
  }) {
    const opts = args.options ?? {};
    this._embedder = args.embedder;
    this._writer = args.writer;
    this._graph = args.graph ?? null;
    this._ollama = args.ollama;
    this._enabled = opts.enabled ?? false;
    this._isEnabled = opts.isEnabled; this._scopeId = opts.scopeId;
    this._chunkTokens = opts.chunkTokens ?? DEFAULT_CHUNK_TOKENS;
    this._maxChunks = opts.maxChunks ?? 32;
    this._maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!Number.isSafeInteger(this._chunkTokens) || this._chunkTokens < 1 || this._chunkTokens > DEFAULT_CHUNK_TOKENS || !Number.isSafeInteger(this._maxChunks) || this._maxChunks < 1 || this._maxChunks > 32 || !Number.isSafeInteger(this._maxFileBytes) || this._maxFileBytes < 1 || this._maxFileBytes > DEFAULT_MAX_FILE_BYTES) throw new TypeError("Compression limits must be positive bounded integers.");
    this._readFile =
      opts.readFile ?? ((p, signal) => readCompressionFile(p, this._maxFileBytes, signal));
  }

  /** Whether the compression toggle is on. */
  get enabled(): boolean {
    return this._isEnabled?.() ?? this._enabled;
  }

  /**
   * Compress `sourcePath` into a single semantic-tier observation. The
   * `provenance` argument is recorded on the entry so the audit log /
   * provenance chips render correctly. Returns the entry id when a row
   * was written; otherwise carries the reason in `result.kind`.
   */
  async compressFile(sourcePath: string, provenance: LifecycleProvenance, options: { readonly signal?: AbortSignal } = {}): Promise<CompressResult> {
    const stopped = (): CompressResult | null => options.signal?.aborted ? { kind: "cancelled", message: "Compression was cancelled before commit." } : !this.enabled ? { kind: "disabled", message: "nexus.memory.compression.enabled is false" } : null;
    const initial = stopped(); if (initial) return initial;
    let text: string;
    try { text = await this._readFile(sourcePath, options.signal); }
    catch (error) { return { kind: "read-failed", message: redactSecrets(error instanceof Error ? error.message : String(error)) }; }
    const afterRead = stopped(); if (afterRead) return afterRead;
    if (!text.trim()) return { kind: "empty", message: "File is empty." };
    if (Buffer.byteLength(text, "utf8") > this._maxFileBytes) return { kind: "too-large", message: "File exceeds the compression byte ceiling." };
    const chunks = chunkText(text, this._chunkTokens).map(redactSecrets);
    if (chunks.length > this._maxChunks) return { kind: "too-large", message: "File exceeds the bounded shard count; split the file and retry." };
    const shards: CompressedShard[] = [], embedded: EmbeddedCompressionShard[] = [];
    const extraction = z.object({ summary: z.string().min(1).max(4096), key_facts: z.array(z.string().max(1024)).max(8), code_patterns: z.array(z.string().max(1024)).max(8) }).strict();
    for (let i = 0; i < chunks.length; i++) {
      const before = stopped(); if (before) return before;
      let reply: string;
      try { reply = await this._ollama.chat(buildCompressionPrompt(chunks[i]!, i, chunks.length)); }
      catch (error) { return stopped() ?? { kind: "llm-failed", message: redactSecrets(error instanceof Error ? error.message : String(error)) }; }
      const afterModel = stopped(); if (afterModel) return afterModel;
      if (reply.length > 4096) return { kind: "invalid-response", message: "Compression extraction exceeded its reply bound; no memory was written." };
      let parsed: z.infer<typeof extraction>;
      try { parsed = extraction.parse(JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "").trim())); }
      catch { return { kind: "invalid-response", message: "The local model did not return the required bounded extraction JSON; no memory was written." }; }
      const shard: CompressedShard = { index: i, summary: redactSecrets(parsed.summary), keyFacts: parsed.key_facts.map(redactSecrets), codePatterns: parsed.code_patterns.map(redactSecrets) };
      let vector: Float32Array;
      try {
        vector = await this._embedder.embed(chunks[i]!);
        if (!(vector instanceof Float32Array) || vector.length < 1 || vector.length !== this._embedder.dim || !vector.every(Number.isFinite) || !vector.some(value => value !== 0) || this._embedder.backend === "hash-fallback") throw new Error("Compression requires a real finite nonzero local embedding; no memory was written.");
      } catch (error) { return stopped() ?? { kind: "embedding-failed", message: redactSecrets(error instanceof Error ? error.message : String(error)) }; }
      const afterEmbedding = stopped(); if (afterEmbedding) return afterEmbedding;
      shards.push(shard); embedded.push({ ...shard, content: chunks[i]!, embedding: new Float32Array(vector) });
    }
    const observation: CompressedObservation = { summary: shards.map(shard => shard.summary).join("\n\n"), keyFacts: dedupeStrings(shards.flatMap(shard => shard.keyFacts)), codePatterns: dedupeStrings(shards.flatMap(shard => shard.codePatterns)), shards, sourcePath, chunkCount: chunks.length, model: this._ollama.model };
    const entryId = compressionEntryId(sourcePath, this._scopeId);
    const beforeCommit = stopped(); if (beforeCommit) return beforeCommit;
    try { await this._writer.upsert({ id: entryId, content: renderObservationContent(observation), provenance: { ...provenance, toolName: "memory.compress" }, metadata: { sourcePath, chunkCount: chunks.length, model: this._ollama.model }, embedding: null, shards: embedded }); }
    catch (error) { return stopped() ?? { kind: "storage-failed", message: redactSecrets(error instanceof Error ? error.message : String(error)) }; }
    if (this._graph) { try { await this._graph.link({ from: entryId, to: "file://" + sourcePath, kind: "memory.compress.source" }); } catch { /* optional legacy graph projection */ } }
    return { kind: "compressed", entryId, observation };
  }
}

/** Order-preserving string dedupe. */
function dedupeStrings(values: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
