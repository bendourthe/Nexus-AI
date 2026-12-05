/**
 * v2.17.0 T087 (WN-21) -- whether a model actually accepts native tools.
 *
 * A catalog tool format says how a model writes tool calls; it does not say
 * the runtime will accept a request carrying `tools`. Ollama's `/api/show`
 * lists a model's `capabilities` (for example `["completion", "tools"]`):
 *
 *   - `tools` listed      -> "supported": send native tools.
 *   - list without tools  -> "unsupported": send no native tools; the model
 *                            still gets the tool declarations in its prompt and
 *                            its text tool calls are parsed, so tools still work.
 *   - no list, malformed
 *     reply or probe error -> "unknown": send native tools (the behavior before
 *                            this check); if Ollama then rejects them, the
 *                            model is remembered as "unsupported" and the
 *                            caller retries without native tools.
 *
 * Only definite answers are cached, per model, for the client's lifetime.
 */

import type { OllamaHttp } from "./OllamaHttp.js";
import { LLMError, type NativeToolSupport } from "./types.js";

export type { NativeToolSupport };

/** Ollama refused a request because the model cannot take native tools. */
export class NativeToolsRejected extends LLMError {
  constructor(readonly model: string, detail: string, statusCode: number) {
    super(`${model} does not accept native tools (${detail}); retrying with prompt-declared tools.`, statusCode);
    this.name = "NativeToolsRejected";
  }
}

/** True for Ollama's "does not support tools" refusal of a request with `tools`. */
export function isNativeToolsRejection(status: number, body: string): boolean {
  return status === 400 && /does not support tools/i.test(body);
}

/** Read at most a small error body; an unreadable body is treated as empty. */
export async function readErrorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 2_000);
  } catch {
    return "";
  }
}

/** Classify an `/api/show` reply. Absent or malformed capabilities are "unknown". */
export function toolSupportFromShow(detail: unknown): NativeToolSupport {
  if (!detail || typeof detail !== "object") return "unknown";
  const capabilities = (detail as { capabilities?: unknown }).capabilities;
  if (!Array.isArray(capabilities) || capabilities.length === 0) return "unknown";
  if (!capabilities.every((entry) => typeof entry === "string")) return "unknown";
  return capabilities.includes("tools") ? "supported" : "unsupported";
}

export interface ToolCapabilityProbe {
  probe(model: string, signal?: AbortSignal): Promise<NativeToolSupport>;
  /** The cached definite answer, without a request. */
  cached(model: string): NativeToolSupport;
  markUnsupported(model: string): void;
}

export function createToolCapabilityProbe(http: Pick<OllamaHttp, "postJson">): ToolCapabilityProbe {
  const known = new Map<string, Exclude<NativeToolSupport, "unknown">>();
  return {
    async probe(model, signal) {
      const cached = known.get(model);
      if (cached) return cached;
      try {
        const response = await http.postJson("/api/show", JSON.stringify({ model }), signal);
        if (!response.ok) return "unknown";
        const support = toolSupportFromShow(await response.json());
        if (support !== "unknown") known.set(model, support);
        return support;
      } catch {
        return "unknown";
      }
    },
    cached(model) {
      return known.get(model) ?? "unknown";
    },
    markUnsupported(model) {
      known.set(model, "unsupported");
    },
  };
}
