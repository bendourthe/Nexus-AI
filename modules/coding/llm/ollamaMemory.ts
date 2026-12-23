/**
 * v1.16.0 Phase 2.1 (adoption item A2) -- resident model size from Ollama.
 *
 * Ollama's `/api/ps` lists currently-loaded models with a `size_vram` (and
 * `size`) byte count. That is the only memory-footprint figure a local LLM
 * backend hands us directly, so it is what the per-model analytics report.
 *
 * Two design constraints drive the shape here:
 *
 *   1. It must be SYNCHRONOUS at read time. The metric is recorded in the
 *      `finally` of a streaming generator (`instrumentStream.ts`), and awaiting
 *      an HTTP round trip there would add latency to every completion. So the
 *      probe reads a cached value and refreshes in the background.
 *   2. It must never throw or reject visibly. Ollama may be gone by the time we
 *      look; a missing footprint is reported as `null`, never as a zero and
 *      never as an error that could surface to a user mid-completion.
 */

import { ContextInspectionUnavailable, type LLMContextWindowInfo } from "./types.js";
import type { OllamaHttp } from "./OllamaHttp.js";

/** How long a `/api/ps` reading stays fresh before a background refresh. */
export const DEFAULT_MEMORY_TTL_MS = 5_000;

interface PsEntry {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
}

/** Parse `/api/ps` into a model-name -> resident-bytes map. Never throws. */
export function parsePsResponse(raw: unknown): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  if (typeof raw !== "object" || raw === null) return out;
  const models = (raw as { models?: unknown }).models;
  if (!Array.isArray(models)) return out;
  for (const entry of models as PsEntry[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const name = typeof entry.name === "string" ? entry.name : entry.model;
    if (typeof name !== "string" || name.length === 0) continue;
    // Prefer VRAM residency; fall back to total size for a CPU-resident model.
    const bytes =
      typeof entry.size_vram === "number" && entry.size_vram > 0
        ? entry.size_vram
        : typeof entry.size === "number" && entry.size > 0
          ? entry.size
          : null;
    if (bytes !== null) out.set(name, bytes);
  }
  return out;
}

/**
 * v2.11.0 -- the context window a loaded model is actually running with, from
 * `/api/ps` `context_length`. Hosts that never set `num_ctx` (the desktop
 * sidecar) otherwise cannot know it. `null` when the model is not loaded,
 * Ollama is unreachable, or the field is absent. Never throws.
 */
export async function loadedContextLength(
  http: Pick<OllamaHttp, "get">,
  model: string,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    const res = await http.get("/api/ps", signal);
    if (!res.ok) return null;
    const models = ((await res.json()) as { models?: unknown }).models;
    if (!Array.isArray(models)) return null;
    for (const entry of models as Array<{ name?: unknown; model?: unknown; context_length?: unknown }>) {
      const name = typeof entry.name === "string" ? entry.name : entry.model;
      if (typeof name !== "string" || !(name === model || name.startsWith(`${model}:`))) continue;
      const length = entry.context_length;
      return typeof length === "number" && Number.isFinite(length) && length > 0 ? length : null;
    }
    return null;
  } catch {
    return null;
  }
}

export interface OllamaMemoryProbeOptions {
  readonly ttlMs?: number;
  /** Injected for deterministic tests. Defaults to `Date.now()`. */
  readonly now?: () => number;
}

/**
 * A cached, synchronous memory probe for one model.
 *
 * The first call returns `null` (nothing cached yet) and kicks off a background
 * refresh; subsequent calls return the cached byte count until the TTL expires.
 * Deliberately eventually-consistent: a footprint that is a few seconds stale is
 * fine for an analytics panel, whereas blocking a completion is not.
 */
export function createOllamaMemoryProbe(
  http: Pick<OllamaHttp, "get">,
  opts: OllamaMemoryProbeOptions = {},
): (model: string) => number | null {
  const ttlMs = opts.ttlMs ?? DEFAULT_MEMORY_TTL_MS;
  const now = opts.now ?? (() => Date.now());

  let cache: ReadonlyMap<string, number> = new Map();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let inFlight = false;

  const refresh = (): void => {
    if (inFlight) return;
    inFlight = true;
    void (async () => {
      try {
        const res = await http.get("/api/ps");
        if (res.ok) {
          cache = parsePsResponse((await res.json()) as unknown);
          fetchedAt = now();
        }
      } catch {
        // Ollama unreachable: keep whatever is cached, report null for misses.
      } finally {
        inFlight = false;
      }
    })();
  };

  return (model: string): number | null => {
    if (now() - fetchedAt >= ttlMs) refresh();
    // Ollama keys `/api/ps` by tag (e.g. `gemma4:12b`); accept an untagged id by
    // falling back to a `<name>:` prefix match so `gemma4` still resolves.
    const exact = cache.get(model);
    if (exact !== undefined) return exact;
    for (const [name, bytes] of cache) {
      if (name === model || name.startsWith(`${model}:`)) return bytes;
    }
    return null;
  };
}

interface ModelTag { name: string; size: number; digest?: string }

async function modelTag(http: OllamaHttp, model: string, signal: AbortSignal): Promise<ModelTag | undefined> {
  try {
    const response = await http.get("/api/tags", signal);
    if (!response.ok) return undefined;
    const { models } = await response.json() as { models?: ModelTag[] };
    return models?.find(tag => tag.name === model || tag.name === model + ":latest");
  } catch {
    return undefined;
  }
}

interface Detail { model_info: Record<string, unknown>; parameters?: unknown }
const details = new Map<string, Promise<Detail>>();

async function showModel(http: OllamaHttp, model: string, digest?: string): Promise<Detail> {
  const id = http.url + "/" + digest;
  const cached = digest && details.get(id);
  if (cached) return cached;
  // Each digest owns its fetch timeout. One cancelled run cannot cancel other waiters.
  const fetchDetail = async (): Promise<Detail> => {
    const bounded = http.combineSignal(undefined);
    try {
      const shown = await http.postJson("/api/show", JSON.stringify({ model, verbose: true }), bounded.signal)
        .catch(() => { throw new ContextInspectionUnavailable(); });
      if (!shown.ok) throw new ContextInspectionUnavailable();
      const detail = await shown.json() as Detail;
      if (!detail?.model_info || typeof detail.model_info !== "object") throw new Error("Missing model context metadata.");
      const arch = detail.model_info["general.architecture"];
      if (typeof arch !== "string" || !arch) throw new Error("Invalid model context metadata.");
      // Verbose responses contain tokenizer arrays. Retain only the context and attention layout.
      const model_info = Object.fromEntries(Object.entries(detail.model_info).filter(([key]) =>
        key === "general.architecture" || key.startsWith(arch + ".attention.") ||
        [".context_length", ".embedding_length", ".block_count"].some(suffix => key === arch + suffix)));
      return { model_info, parameters: detail.parameters };
    } finally {
      bounded.dispose();
    }
  };
  const pending = fetchDetail();
  if (digest) {
    if (details.size >= 64) details.delete(details.keys().next().value ?? "");
    details.set(id, pending);
    void pending.catch(() => { if (details.get(id) === pending) details.delete(id); });
  }
  return pending;
}

export async function inspectOllamaContext(
  http: OllamaHttp, model: string, signal?: AbortSignal,
): Promise<LLMContextWindowInfo> {
  if (!model.trim()) throw new Error("A model is required to inspect context metadata.");
  const bounded = http.combineSignal(signal);
  try {
    const running = await http.get("/api/ps", bounded.signal);
    if (!running.ok) throw new Error("Could not inspect runtime context state.");
    const raw: unknown = await running.json();
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { models?: unknown }).models)) {
      throw new Error("Invalid runtime context metadata.");
    }
    let residentBytes = 0;
    let loadedContextTokens: number | null = null;
    for (const item of (raw as { models: unknown[] }).models) {
      if (!item || typeof item !== "object") throw new Error("Invalid runtime model metadata.");
      const entry = item as { name?: unknown; model?: unknown; size_vram?: unknown; context_length?: unknown };
      const names = [entry.name, entry.model].filter((name): name is string => typeof name === "string" && name.trim().length > 0);
      if (names.length === 0 || [entry.name, entry.model].some((name) => name !== undefined && (typeof name !== "string" || name.trim().length === 0))) {
        throw new Error("Invalid runtime model identity metadata.");
      }
      if (!names.some(name => name === model || name === model + ":latest")) continue;
      const value = entry.context_length;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 ||
        (loadedContextTokens !== null && loadedContextTokens !== value)) {
        throw new Error("Invalid or ambiguous loaded context window.");
      }
      loadedContextTokens = value;
      if (typeof entry.size_vram === "number" && Number.isSafeInteger(entry.size_vram) && entry.size_vram > 0) {
        residentBytes = entry.size_vram;
      }
    }
    const tag = await modelTag(http, model, bounded.signal);
    const detail = await showModel(http, model, tag?.digest);
    const info = (detail as { model_info?: unknown }).model_info;
    if (!info || typeof info !== "object") throw new Error("Missing model context metadata.");
    const values = info as Record<string, unknown>;
    const architecture = values["general.architecture"];
    const maximum = typeof architecture === "string" ? values[architecture + ".context_length"] : undefined;
    if (typeof maximum !== "number" || !Number.isSafeInteger(maximum) || maximum <= 0 ||
      (loadedContextTokens !== null && loadedContextTokens > maximum)) {
      throw new Error("Invalid maximum context metadata.");
    }
    const parameters = (detail as { parameters?: unknown }).parameters;
    if (parameters !== undefined && typeof parameters !== "string") throw new Error("Invalid context parameter metadata.");
    let configuredContextTokens: number | null = null;
    for (const line of (typeof parameters === "string" ? parameters : "").split(/\r?\n/)) {
      if (!/^\s*num_ctx(?:\s|$)/.test(line)) continue;
      const match = /^\s*num_ctx\s+(\d+)\s*$/.exec(line);
      const value = match ? Number(match[1]) : Number.NaN;
      if (!Number.isSafeInteger(value) || value <= 0 || value > maximum ||
        (configuredContextTokens !== null && configuredContextTokens !== value)) {
        throw new Error("Invalid configured context metadata.");
      }
      configuredContextTokens = value;
    }
    return { model, loadedContextTokens, maximumContextTokens: maximum, configuredContextTokens,
      modelInfo: values, residentBytes, ...(tag ? { weightBytes: tag.size } : {}) };
  } finally {
    bounded.dispose();
  }
}
