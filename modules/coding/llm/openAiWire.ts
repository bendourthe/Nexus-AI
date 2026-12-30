/**
 * v2.21.7 Phase 2 (T006) -- vscode-free shared OpenAI loopback wire helper.
 *
 * Centralizes loopback URL enforcement, `redirect: "error"` fetch defaults,
 * bounded `/v1/models` JSON parsing, and runtime-validated SSE delta,
 * reasoning (`reasoning_content` / `reasoning`), `finish_reason`, and usage
 * extraction so `LmStudioClient.ts` (VS Code) and `headlessOpenAiClient.ts`
 * (desktop sidecar) share one hardened contract.
 */

import { isLoopbackEndpoint } from "./loopback.js";
import type { OpenAiToolCallDelta } from "./openAiToolCalls.js";

export const OPENAI_FETCH_INIT: Readonly<Pick<RequestInit, "redirect">> = Object.freeze({
  redirect: "error",
});

export const DEFAULT_MAX_MODELS_BYTES = 1_048_576;
export const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;

export interface OpenAiModelEntry {
  readonly id: string;
  readonly created?: number;
}

export interface ParsedOpenAiUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly reasoning_tokens?: number;
}

export interface ParsedOpenAiFrame {
  readonly role: string;
  readonly content: string;
  readonly thinking?: string;
  readonly toolCalls?: readonly OpenAiToolCallDelta[];
  readonly finishReason?: string;
  readonly hasFinishReason: boolean;
  readonly usage?: ParsedOpenAiUsage;
}

/**
 * Enforce loopback-only endpoints before any `fetch()` call, citing the
 * AGENTS.md MCP Registry Policy. Returns the normalized URL without trailing
 * slashes.
 */
export function assertLoopbackBaseUrl(baseUrl: string, label: string): string {
  if (!isLoopbackEndpoint(baseUrl)) {
    throw new Error(
      `${label} endpoint "${baseUrl}" is not a loopback address. ` +
        `The Nexus MCP Registry Policy (AGENTS.md) restricts local adapters to loopback endpoints (127.0.0.0/8, ::1, localhost).`,
    );
  }
  return baseUrl.replace(/\/+$/, "");
}

/**
 * Read and parse a JSON response body up to `maxBytes` (default 1 MB) inside
 * the caller's active timeout signal. Fails closed on overflow or invalid JSON.
 */
export async function readBoundedJson(
  res: Response,
  maxBytes = DEFAULT_MAX_MODELS_BYTES,
): Promise<unknown> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Best-effort cancel before failing closed.
          }
          throw new Error(`Response body exceeded ${maxBytes} byte cap.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder().decode(merged);
    return JSON.parse(text) as unknown;
  }

  if (typeof res.text === "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes} byte cap.`);
    }
    return JSON.parse(text) as unknown;
  }

  if (typeof res.json === "function") {
    const value = (await res.json()) as unknown;
    const serialized = JSON.stringify(value);
    if (serialized && Buffer.byteLength(serialized, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes} byte cap.`);
    }
    return value;
  }

  throw new Error("Response body is unreadable.");
}

/**
 * Validate an OpenAI `/v1/models` payload. Requires a non-null object with
 * `Array.isArray(raw.data)` so arbitrary HTTP 200 `{}` or HTML bodies fail
 * health checks instead of reporting healthy.
 */
export function parseOpenAiModelsPayload(raw: unknown): OpenAiModelEntry[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = (raw as Record<string, unknown>)["data"];
  if (!Array.isArray(data)) return null;
  const entries: OpenAiModelEntry[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec["id"] !== "string" || rec["id"].length === 0) continue;
    const created = typeof rec["created"] === "number" && Number.isFinite(rec["created"])
      ? rec["created"]
      : undefined;
    entries.push(created === undefined ? { id: rec["id"] } : { id: rec["id"], created });
  }
  return entries;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Runtime-validate a single OpenAI SSE `data:` JSON payload without unchecked
 * casts. Keeps `content` and `thinking` strictly separate, prefers
 * `delta.reasoning_content` over `delta.reasoning`, and preserves finite usage
 * counters including `reasoning_tokens`.
 */
export function parseOpenAiStreamFrame(payload: string): ParsedOpenAiFrame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  let usage: ParsedOpenAiUsage | undefined;
  const rawUsage = rec["usage"];
  if (rawUsage && typeof rawUsage === "object" && !Array.isArray(rawUsage)) {
    const u = rawUsage as Record<string, unknown>;
    const promptTokens = finiteNumber(u["prompt_tokens"]);
    const completionTokens = finiteNumber(u["completion_tokens"]);
    const totalTokens = finiteNumber(u["total_tokens"]);
    const details =
      u["completion_tokens_details"] &&
      typeof u["completion_tokens_details"] === "object" &&
      !Array.isArray(u["completion_tokens_details"])
        ? (u["completion_tokens_details"] as Record<string, unknown>)
        : undefined;
    const reasoningTokens =
      finiteNumber(u["reasoning_tokens"]) ?? finiteNumber(details?.["reasoning_tokens"]);
    if (
      promptTokens !== undefined ||
      completionTokens !== undefined ||
      totalTokens !== undefined ||
      reasoningTokens !== undefined
    ) {
      usage = {
        ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
        ...(completionTokens !== undefined ? { completion_tokens: completionTokens } : {}),
        ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoning_tokens: reasoningTokens } : {}),
      };
    }
  }

  const choices = Array.isArray(rec["choices"]) ? rec["choices"] : [];
  const first = choices[0];
  const choice =
    first && typeof first === "object" && !Array.isArray(first)
      ? (first as Record<string, unknown>)
      : undefined;
  const delta =
    choice?.["delta"] && typeof choice["delta"] === "object" && !Array.isArray(choice["delta"])
      ? (choice["delta"] as Record<string, unknown>)
      : undefined;

  const role = typeof delta?.["role"] === "string" && delta["role"].length > 0
    ? delta["role"]
    : "assistant";
  const content = typeof delta?.["content"] === "string" ? delta["content"] : "";

  const rc = typeof delta?.["reasoning_content"] === "string" && delta["reasoning_content"].length > 0
    ? delta["reasoning_content"]
    : undefined;
  const r = typeof delta?.["reasoning"] === "string" && delta["reasoning"].length > 0
    ? delta["reasoning"]
    : undefined;
  const thinking = rc ?? r;

  const rawToolCalls = delta?.["tool_calls"];
  const toolCalls = Array.isArray(rawToolCalls)
    ? (rawToolCalls as readonly OpenAiToolCallDelta[])
    : undefined;

  const rawFinish = choice?.["finish_reason"];
  const hasFinishReason = rawFinish !== null && rawFinish !== undefined;
  const finishReason = typeof rawFinish === "string" && rawFinish.length > 0 ? rawFinish : undefined;

  return {
    role,
    content,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    hasFinishReason,
    ...(usage !== undefined ? { usage } : {}),
  };
}
