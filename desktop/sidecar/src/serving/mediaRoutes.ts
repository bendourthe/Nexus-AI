/**
 * v2.21.11 Phase 3 (T011) -- OpenAI-compatible loopback media routes.
 *
 * Exposes three strictly loopback-only, bearer-token-gated media routes on the
 * opt-in ServingGateway:
 *   - POST /v1/images/generations
 *   - POST /v1/audio/speech
 *   - POST /v1/audio/transcriptions
 *
 * All execution routes through injectable local runtime ports and an optional
 * `GpuScheduler` slot acquirer so concurrent coding token streams retain
 * priority and VRAM is never double-allocated. Zero new runtime dependencies.
 */

import type { ServerResponse } from "node:http";
import { ServingHttpError, badRequest } from "./errors.js";

export interface JsonResponseWriter {
  json(status: number, body: unknown): void;
}

const SUPPORTED_SPEECH_FORMATS = new Set(["wav", "mp3", "pcm", "opus", "flac", "aac"]);
const SUPPORTED_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/webm",
  "audio/flac",
  "audio/mp4",
]);

export interface ImageGenerationRequest {
  readonly prompt: string;
  readonly model?: string;
  readonly size?: string;
  readonly n: number;
}

export interface ImageGenerationResponse {
  readonly created: number;
  readonly data: readonly { readonly b64_json: string }[];
}

export interface AudioSpeechRequest {
  readonly input: string;
  readonly model?: string;
  readonly voice?: string;
  readonly responseFormat: string;
}

export interface AudioSpeechResponse {
  readonly audio: Buffer;
  readonly contentType: string;
}

export interface AudioTranscriptionRequest {
  readonly audioBase64: string;
  readonly mimeType: string;
  readonly model?: string;
  readonly language?: string;
}

export interface AudioTranscriptionResponse {
  readonly text: string;
}

export type GpuSlotKind = "image" | "audio";

export interface ServingMediaPorts {
  readonly generateImage?: (
    req: ImageGenerationRequest,
    signal: AbortSignal,
  ) => Promise<ImageGenerationResponse>;
  readonly synthesizeSpeech?: (
    req: AudioSpeechRequest,
    signal: AbortSignal,
  ) => Promise<AudioSpeechResponse>;
  readonly transcribeAudio?: (
    req: AudioTranscriptionRequest,
    signal: AbortSignal,
  ) => Promise<AudioTranscriptionResponse>;
  /**
   * Optional GpuScheduler coordination hook. Returns a release callback invoked
   * in a `finally` block (including on client abort).
   */
  readonly acquireGpuSlot?: (
    kind: GpuSlotKind,
    signal: AbortSignal,
  ) => Promise<() => void> | (() => void);
}

function serviceUnavailable(message: string): ServingHttpError {
  return new ServingHttpError(503, "api_error", message, "runtime_unavailable");
}

function asRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Request body must be a JSON object.", "invalid_body");
  }
  return body as Record<string, unknown>;
}

async function withGpuSlot<T>(
  ports: ServingMediaPorts | undefined,
  kind: GpuSlotKind,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  const release = ports?.acquireGpuSlot
    ? await Promise.resolve(ports.acquireGpuSlot(kind, signal))
    : null;
  try {
    return await fn();
  } finally {
    release?.();
  }
}

export async function handleOpenAiImageGeneration(
  body: unknown,
  ports: ServingMediaPorts | undefined,
  writer: JsonResponseWriter,
  signal: AbortSignal,
): Promise<void> {
  const obj = asRecord(body);
  const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
  if (!prompt) {
    throw badRequest("Missing required string field: prompt.", "missing_prompt");
  }
  const n = obj.n === undefined ? 1 : Number(obj.n);
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    throw badRequest("Field 'n' must be an integer between 1 and 4.", "invalid_n");
  }
  const model = typeof obj.model === "string" ? obj.model.trim() || undefined : undefined;
  const size = typeof obj.size === "string" ? obj.size.trim() || undefined : undefined;

  if (!ports?.generateImage) {
    throw serviceUnavailable("Local image diffusion runtime is not installed or unavailable.");
  }

  const result = await withGpuSlot(ports, "image", signal, () =>
    ports.generateImage!({ prompt, model, size, n }, signal),
  );
  writer.json(200, result);
}

export async function handleOpenAiAudioSpeech(
  body: unknown,
  ports: ServingMediaPorts | undefined,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const obj = asRecord(body);
  const input = typeof obj.input === "string" ? obj.input.trim() : "";
  if (!input) {
    throw badRequest("Missing required string field: input.", "missing_input");
  }
  const responseFormat =
    typeof obj.response_format === "string" ? obj.response_format.trim().toLowerCase() : "wav";
  if (!SUPPORTED_SPEECH_FORMATS.has(responseFormat)) {
    throw badRequest(
      `Unsupported response_format "${responseFormat}". Supported: ${[...SUPPORTED_SPEECH_FORMATS].join(", ")}.`,
      "invalid_format",
    );
  }
  const model = typeof obj.model === "string" ? obj.model.trim() || undefined : undefined;
  const voice = typeof obj.voice === "string" ? obj.voice.trim() || undefined : undefined;

  if (!ports?.synthesizeSpeech) {
    throw serviceUnavailable("Local audio TTS runtime is not installed or unavailable.");
  }

  const result = await withGpuSlot(ports, "audio", signal, () =>
    ports.synthesizeSpeech!({ input, model, voice, responseFormat }, signal),
  );
  res.writeHead(200, {
    "content-type": result.contentType || "audio/wav",
    "content-length": String(result.audio.byteLength),
  });
  res.end(result.audio);
}

export async function handleOpenAiAudioTranscription(
  body: unknown,
  ports: ServingMediaPorts | undefined,
  writer: JsonResponseWriter,
  signal: AbortSignal,
): Promise<void> {
  const obj = asRecord(body);
  const audioBase64 =
    typeof obj.audio_base64 === "string"
      ? obj.audio_base64.trim()
      : typeof obj.file === "string"
        ? obj.file.trim()
        : "";
  if (!audioBase64) {
    throw badRequest("Missing required audio payload (audio_base64 or file).", "missing_audio");
  }
  const mimeType =
    typeof obj.mime_type === "string" ? obj.mime_type.trim().toLowerCase() : "audio/wav";
  if (!SUPPORTED_AUDIO_MIMES.has(mimeType)) {
    throw badRequest(
      `Unsupported audio mime_type "${mimeType}".`,
      "unsupported_media_type",
    );
  }
  const model = typeof obj.model === "string" ? obj.model.trim() || undefined : undefined;
  const language = typeof obj.language === "string" ? obj.language.trim() || undefined : undefined;

  if (!ports?.transcribeAudio) {
    throw serviceUnavailable("Local audio STT runtime is not installed or unavailable.");
  }

  const result = await withGpuSlot(ports, "audio", signal, () =>
    ports.transcribeAudio!({ audioBase64, mimeType, model, language }, signal),
  );
  writer.json(200, { text: result.text });
}
