// v1.16.0 Phase 1 (adoption item A1) -- vscode-free OpenAI-compatible client.
//
// The exact counterpart of `headlessOllamaClient.ts`, for the same reason:
// `createLmStudioClient` (LmStudioClient.ts) statically imports `utils/logger`,
// which does `import * as vscode`, so it cannot be bundled by esbuild or loaded
// in a plain-Node host. This factory builds the same `LLMClient` over `fetch`
// with no logger dependency, so the desktop sidecar's serving gateway can route
// to an OpenAI-compatible local runtime (LM Studio, an mlx-vlm server, or any
// `nexus.llm.localAdapters` manifest with `protocol: "openai"`).
//
// The SSE parsing loop mirrors `LmStudioClientImpl.streamChat`; consolidating the
// two behind one shared helper (once LmStudioClient.ts is decoupled from the
// vscode-bound logger) is a recorded follow-up, the same one
// `headlessOllamaClient.ts` records for the Ollama pair.

import { instrumentStream } from "./instrumentStream.js";
import { toRequestMessages } from "./toolHistory.js";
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
import {
  LLMError,
  type LLMChatRequest,
  type LLMClient,
  type LLMModel,
  type LLMStreamChunk,
} from "./types.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:1234";
const DEFAULT_TIMEOUT_MS = 120_000;

export interface HeadlessOpenAiClientOptions {
  /** Base URL of the OpenAI-compatible server (no trailing `/v1`). */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

export function createHeadlessOpenAiClient(
  options: HeadlessOpenAiClientOptions = {},
): LLMClient {
  const baseUrl = assertLoopbackBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL, "Headless OpenAI");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  const serializeRequest = (request: LLMChatRequest): Readonly<Record<string, unknown>> => {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: toRequestMessages(request.messages, "legacy"),
    stream: true,
  };
  if (request.options) {
    const { temperature, top_p, top_k, num_predict } = request.options;
    if (temperature !== undefined) body.temperature = temperature;
    if (top_p !== undefined) body.top_p = top_p;
    if (top_k !== undefined) body.top_k = top_k;
    if (num_predict !== undefined) body.max_tokens = num_predict;
  }
  if (request.tools) body.tools = request.tools;

    return body;
  };

  /**
   * The uninstrumented SSE stream. A `usage` block, when the runtime sends one,
   * arrives on a late frame (often after `finish_reason`, sometimes alongside
   * `[DONE]`), so it is held in `pendingUsage` and attached to the terminal
   * chunk -- otherwise the early `return` on `finish_reason` would drop it and
   * the metrics layer would fall back to an estimate.
   */
  async function* streamChatRaw(
    request: LLMChatRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<LLMStreamChunk> {
    const body = serializeRequest(request);
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      ...OPENAI_FETCH_INIT,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new LLMError(`Chat request failed: ${response.statusText}`, response.status);
    }
    if (!response.body) {
      throw new LLMError("Response body is null", response.status);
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
      for (;;) {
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
          throw new LLMError("Headless OpenAI SSE line buffer exceeded maximum size", 0);
        }

        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const rawLine = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
          if (!rawLine || !rawLine.startsWith("data:")) continue;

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
              }, timeoutMs);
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

  return {
    serializeRequest,
    async checkHealth(): Promise<boolean> {
      try {
        return await withTimeout(async (signal) => {
          const res = await fetch(`${baseUrl}/v1/models`, { ...OPENAI_FETCH_INIT, signal });
          if (!res.ok) return false;
          const parsed = await readBoundedJson(res);
          return parseOpenAiModelsPayload(parsed) !== null;
        });
      } catch {
        return false;
      }
    },

    async listModels(): Promise<LLMModel[]> {
      return withTimeout(async (signal) => {
        const res = await fetch(`${baseUrl}/v1/models`, { ...OPENAI_FETCH_INIT, signal });
        if (!res.ok) {
          throw new LLMError(`Model list request failed: ${res.statusText}`, res.status);
        }
        const raw = await readBoundedJson(res);
        const entries = parseOpenAiModelsPayload(raw);
        if (!entries) {
          throw new LLMError("Model list response did not contain a valid data array", res.status);
        }
        return entries.map((m) => ({ name: m.id, modified_at: "", size: 0 }));
      });
    },

    // v1.16.0 Phase 2.1 (adoption item A2): transparent per-request metric
    // capture. No memory probe -- an OpenAI-compatible runtime exposes no
    // equivalent of Ollama's `/api/ps`, so the footprint stays null rather than
    // being guessed.
    streamChat(request: LLMChatRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamChunk> {
      return instrumentStream(streamChatRaw(request, signal), {
        model: request.model,
        adapter: "openai",
      });
    },
  };
}
