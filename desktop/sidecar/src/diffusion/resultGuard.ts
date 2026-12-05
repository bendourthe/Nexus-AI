/**
 * v2.2.5 Phase 2 -- classify a Python diffusion result before the studio
 * pump emits `complete`. Empty, 1x1, or ok:false payloads are typed
 * pre-complete errors, never a successful generate.
 *
 * v2.2.9 T009 -- the Python runtime now raises three DISTINCT typed
 * reasons (no CUDA torch in the diffusion venv / weights missing for the
 * named model id / GPU not available). Any `ok: false` message from the
 * runtime MUST pass through to the UI verbatim; the combined constants
 * below are last-resort fallbacks used only when the runtime returned no
 * message at all (empty or 1x1 payloads with no envelope). Never collapse
 * a typed runtime message back into these constants.
 */

import {
  isUsableImageBase64,
  isUsableVideoPath,
} from "../../../src/shared/studio/usablePayload";

export const IMAGE_RUNTIME_NOT_READY =
  "image runtime is not ready: GPU or diffusion weights unavailable";

export const VIDEO_RUNTIME_NOT_READY =
  "video runtime is not ready: GPU or diffusion weights unavailable";

export interface DiffusionEnvelope {
  readonly ok?: unknown;
  readonly error?: unknown;
  /** v2.17.0 T076 (DF-92): the runtime's typed refusal reason. */
  readonly kind?: unknown;
  readonly message?: unknown;
  readonly pngBase64?: unknown;
  readonly mp4Path?: unknown;
}

/** A typed kind is a short lowercase slug; anything else is not trusted. */
const SAFE_KIND = /^[a-z][a-z0-9-]{0,63}$/;

export function safeErrorKind(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_KIND.test(value) ? value : undefined;
}

/**
 * v2.17.0 T076 (DF-92): a runtime failure that keeps the readable sentence as
 * its message and carries the typed reason beside it, so the studio pump can
 * pass both to the renderer instead of prose only.
 */
export class MediaRuntimeError extends Error {
  readonly kind: string | undefined;

  constructor(message: string, kind: unknown) {
    super(message);
    this.name = "MediaRuntimeError";
    this.kind = safeErrorKind(kind);
  }
}

function failedMessage(accepted: DiffusionEnvelope | null | undefined, fallback: string): string {
  if (!accepted) return fallback;
  if (typeof accepted.message === "string" && accepted.message.trim().length > 0) {
    return accepted.message;
  }
  if (typeof accepted.error === "string" && accepted.error.trim().length > 0) {
    return String(accepted.error);
  }
  return fallback;
}

export function requireUsableImagePng(
  accepted: DiffusionEnvelope | null | undefined,
  stderr: string,
  log: (line: string) => void,
): string {
  if (accepted && accepted.ok === false) {
    throw new MediaRuntimeError(failedMessage(accepted, IMAGE_RUNTIME_NOT_READY), accepted.kind);
  }
  const png = typeof accepted?.pngBase64 === "string" ? accepted.pngBase64 : "";
  if (!isUsableImageBase64(png)) {
    const tail = stderr.trim();
    if (tail.length > 0) {
      log(`[nexus-sidecar] diffusion empty-complete stderr: ${tail}\n`);
    }
    throw new Error(IMAGE_RUNTIME_NOT_READY);
  }
  return png;
}

export function requireUsableVideoPath(
  accepted: DiffusionEnvelope | null | undefined,
  stderr: string,
  log: (line: string) => void,
): string {
  if (accepted && accepted.ok === false) {
    throw new MediaRuntimeError(failedMessage(accepted, VIDEO_RUNTIME_NOT_READY), accepted.kind);
  }
  const mp4Path = typeof accepted?.mp4Path === "string" ? accepted.mp4Path : "";
  if (!isUsableVideoPath(mp4Path)) {
    const tail = stderr.trim();
    if (tail.length > 0) {
      log(`[nexus-sidecar] diffusion empty-complete stderr: ${tail}\n`);
    }
    throw new Error(VIDEO_RUNTIME_NOT_READY);
  }
  return mp4Path;
}
