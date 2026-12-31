import { getLogger } from "../utils/logger.js";
import { instrumentStream } from "./instrumentStream.js";
import { OpenAiToolCallAccumulator } from "./openAiToolCalls.js";
import {
  assertLoopbackBaseUrl,
  MAX_SSE_BUFFER_BYTES,
  OPENAI_FETCH_INIT,
  parseOpenAiModelsPayload,
  parseOpenAiStreamFrame,
  readBoundedJson,
  type ParsedOpenAiUsage,
} from "./openAiWire.js";
import type {
  LLMClient,
  LLMChatRequest,
  LLMEmbedResult,
  LLMModel,
  LLMStreamChunk,
} from "./types.js";
import { LLMError } from "./types.js";
import { toRequestMessages } from "./toolHistory.js";

/**
 * v0.8.0 Phase 4 sub-task 4.2 (item F1) -- second `LLMClient` adapter that
 * speaks the OpenAI-compatible streaming format LM Studio exposes by default
 * on `127.0.0.1:1234`. Wire-shape:
 *
 *   POST /v1/chat/completions
 *     SSE stream of `data: {...}` lines terminated by `data: [DONE]`
 *   POST /v1/embeddings
 *
 * The adapter maps between the OpenAI message shape
 * (`choices[0].delta.content`) and Gemma-Code's `LLMStreamChunk`
 * (`message.content`).
 *
 * Auto-detection lives in `NexusCodingRuntime.getOllamaClient()`: on macOS we
 * probe `:1234/v1/models` first and fall back to Ollama at `:11434`. On
 * Windows / Linux the default is Ollama unless the user explicitly opts in.
 *
 * Local-only by design: the default `baseUrl` is `127.0.0.1` rather than
 * `localhost` so DNS resolution cannot accidentally route to a non-loopback
 * address.
 */

export interface CreateLmStudioClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:1234";
const DEFAULT_TIMEOUT_MS = 60_000;

interface OpenAiEmbeddingsResponse {
  readonly data?: ReadonlyArray<{ readonly embedding: number[] }>;
}

class LmStudioClientImpl implements LLMClient {
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;

  constructor(baseUrl: string, timeoutMs: number) {
    this._baseUrl = assertLoopbackBaseUrl(baseUrl, "LM Studio");
    this._timeoutMs = timeoutMs;
  }

  async checkHealth(): Promise<boolean> {
    try {
      return await this._withTimeout(async (signal) => {
        const res = await fetch(`${this._baseUrl}/v1/models`, {
          ...OPENAI_FETCH_INIT,
          signal,
        });
        if (!res.ok) return false;
        const parsed = await readBoundedJson(res);
        return parseOpenAiModelsPayload(parsed) !== null;
      });
    } catch {
      return false;
    }
  }

  async listModels(): Promise<LLMModel[]> {
    try {
      return await this._withTimeout(async (signal) => {
        const res = await fetch(`${this._baseUrl}/v1/models`, {
          ...OPENAI_FETCH_INIT,
          signal,
        });
        if (!res.ok) {
          throw new LLMError(
            `LM Studio listModels failed: ${res.statusText}`,
            res.status,
          );
        }
        const raw = await readBoundedJson(res);
        const list = parseOpenAiModelsPayload(raw);
        if (!list) {
          throw new LLMError("LM Studio listModels returned an invalid /v1/models payload", res.status);
        }
        return list.map((m) => ({
          name: m.id,
          modified_at: m.created ? new Date(m.created * 1000).toISOString() : "",
          size: 0,
        }));
      });
    } catch (err) {
      if (err instanceof LLMError) throw err;
      throw new LLMError(`LM Studio listModels error: ${formatError(err)}`, 0);
    }
  }

  async embed(text: string, model: string): Promise<LLMEmbedResult> {
    if (!text) return { embedding: null, available: true };
    try {
      return await this._withTimeout(async (signal) => {
        const res = await fetch(`${this._baseUrl}/v1/embeddings`, {
          ...OPENAI_FETCH_INIT,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, input: text }),
          signal,
        });
        if (!res.ok) {
          return { embedding: null, available: res.status !== 404 };
        }
        const data = (await readBoundedJson(res)) as OpenAiEmbeddingsResponse;
        const first = data?.data?.[0];
        return { embedding: first?.embedding ?? null, available: true };
      });
    } catch (err) {
      getLogger().warn(`[LmStudioClient] embed failed: ${formatError(err)}`);
      return { embedding: null, available: true };
    }
  }

  async embedBatch(
    texts: readonly string[],
    model: string,
  ): Promise<LLMEmbedResult[]> {
    if (texts.length === 0) return [];
    try {
      return await this._withTimeout(async (signal) => {
        const res = await fetch(`${this._baseUrl}/v1/embeddings`, {
          ...OPENAI_FETCH_INIT,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, input: texts }),
          signal,
        });
        if (!res.ok) {
          return texts.map(() => ({
            embedding: null,
            available: res.status !== 404,
          }));
        }
        const data = (await readBoundedJson(res)) as OpenAiEmbeddingsResponse;
        const embeddings = data?.data ?? [];
        return texts.map((_, i) => ({
          embedding: embeddings[i]?.embedding ?? null,
          available: true,
        }));
      });
    } catch (err) {
      getLogger().warn(`[LmStudioClient] embedBatch failed: ${formatError(err)}`);
      return texts.map(() => ({ embedding: null, available: true }));
    }
  }

  /**
   * v1.16.0 Phase 2.1 (adoption item A2): transparent per-request metric
   * capture, matching the Ollama client. No memory probe -- LM Studio exposes no
   * `/api/ps` equivalent, so the footprint stays null rather than being guessed.
   */
  streamChat(request: LLMChatRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamChunk> {
    return instrumentStream(this._streamChatRaw(request, signal), {
      model: request.model,
      adapter: "lmstudio",
    });
  }

  private async *_streamChatRaw(
    request: LLMChatRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<LLMStreamChunk> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toRequestMessages(request.messages, "legacy"),
      stream: true,
    };
    if (request.options) {
      if (request.options.temperature !== undefined) body.temperature = request.options.temperature;
      if (request.options.top_p !== undefined) body.top_p = request.options.top_p;
      if (request.options.top_k !== undefined) body.top_k = request.options.top_k;
      if (request.options.num_predict !== undefined) body.max_tokens = request.options.num_predict;
    }
    if (request.tools) {
      body.tools = request.tools;
    }

    const response = await this._withTimeout((effectiveSignal) =>
      fetch(`${this._baseUrl}/v1/chat/completions`, {
        ...OPENAI_FETCH_INIT,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: combineSignal(signal, effectiveSignal),
      }),
    );

    if (!response.ok) {
      throw new LLMError(
        `LM Studio chat failed: ${response.statusText}`,
        response.status,
      );
    }
    if (!response.body) {
      throw new LLMError("LM Studio response body is null", response.status);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let pendingUsage: ParsedOpenAiUsage | undefined;
    let pendingFinalMessage: LLMStreamChunk["message"] | undefined;
    let pendingFinishReason: string | undefined;
    let finishDeadline: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    let finishWaitExpired = false;
    const toolCalls = new OpenAiToolCallAccumulator();
    const withCalls = (message: LLMStreamChunk["message"]): LLMStreamChunk["message"] => {
      const calls = toolCalls.drain();
      return calls.length > 0 ? { ...message, tool_calls: calls } : message;
    };
    const terminalChunk = (): LLMStreamChunk => ({
      message: withCalls(pendingFinalMessage ?? { role: "assistant", content: "" }),
      done: true,
      ...(pendingFinishReason ? { done_reason: pendingFinishReason } : {}),
      ...(pendingUsage ? { usage: pendingUsage } : {}),
      ...(pendingUsage?.prompt_tokens === undefined ? {} : { prompt_eval_count: pendingUsage.prompt_tokens }),
      ...(pendingUsage?.completion_tokens === undefined ? {} : { eval_count: pendingUsage.completion_tokens }),
    });

    try {
      while (true) {
        const next = reader.read();
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await (finishDeadline ? Promise.race([next, finishDeadline]) : next);
        } catch (err) {
          if (!pendingFinalMessage || signal?.aborted) throw err;
          yield terminalChunk();
          return;
        }
        const { done, value } = read;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer, "utf8") > MAX_SSE_BUFFER_BYTES) {
          throw new LLMError("LM Studio SSE line buffer exceeded maximum size", 0);
        }

        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const rawLine = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
          if (!rawLine) continue;
          if (!rawLine.startsWith("data:")) continue;

          const payload = rawLine.slice(5).trim();
          if (payload === "[DONE]") {
            yield terminalChunk();
            return;
          }

          const frame = parseOpenAiStreamFrame(payload);
          if (!frame) continue;
          if (frame.usage) pendingUsage = frame.usage;
          // Ignore later model text, but keep reading for the terminal usage frame.
          if (pendingFinalMessage) continue;
          toolCalls.add(frame.toolCalls);
          const msg: LLMStreamChunk["message"] = {
            role: frame.role,
            content: frame.content,
            ...(frame.thinking !== undefined ? { thinking: frame.thinking } : {}),
          };
          if (frame.hasFinishReason) {
            pendingFinalMessage = msg;
            if (frame.finishReason) pendingFinishReason = frame.finishReason;
            finishDeadline = new Promise((resolve) => {
              finishTimer = setTimeout(() => {
                finishWaitExpired = true;
                resolve({ done: true, value: undefined });
              }, this._timeoutMs);
            });
            continue;
          }
          yield { message: msg, done: false };
        }
      }
      if (pendingFinalMessage) yield terminalChunk();
    } finally {
      clearTimeout(finishTimer);
      if (finishWaitExpired) {
        try { await reader.cancel(); } catch { /* The completed response remains usable if cleanup fails. */ }
      }
      reader.releaseLock();
    }
  }

  private async _withTimeout<T>(
    op: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);
    try {
      return await op(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

function combineSignal(
  userSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): AbortSignal {
  if (!userSignal) return timeoutSignal;
  // Avoid AbortSignal.any when running under older Node where it might be missing.
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([userSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  if (userSignal.aborted) controller.abort();
  if (timeoutSignal.aborted) controller.abort();
  userSignal.addEventListener("abort", () => controller.abort(), { once: true });
  timeoutSignal.addEventListener("abort", () => controller.abort(), { once: true });
  return controller.signal;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function createLmStudioClient(
  options?: CreateLmStudioClientOptions,
): LLMClient {
  const baseUrl = options?.baseUrl ?? DEFAULT_BASE_URL;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new LmStudioClientImpl(baseUrl, timeoutMs);
}

/**
 * Probe the LM Studio `/v1/models` endpoint. Returns `true` only when the
 * endpoint responds OK within `timeoutMs`. Used by `NexusCodingRuntime` auto-detect.
 */
export async function probeLmStudio(
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = 2_000,
): Promise<boolean> {
  const normalized = assertLoopbackBaseUrl(baseUrl, "LM Studio");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${normalized}/v1/models`, {
      ...OPENAI_FETCH_INIT,
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const parsed = await readBoundedJson(res);
    return parseOpenAiModelsPayload(parsed) !== null;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
