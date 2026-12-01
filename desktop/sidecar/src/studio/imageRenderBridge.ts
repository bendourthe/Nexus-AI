/**
 * v2.13.0 Phase 6 -- bounded render requests from the sidecar to the running
 * desktop renderer (docs/releases/v2/v2.13/development/image-command-contract.md).
 *
 * The shell only relays renderer-initiated calls, so the renderer polls
 * `claim` and answers with `complete`. A request nobody claims and answers
 * within the deadline fails as RENDERER_UNAVAILABLE; a response for a dead
 * request id, or one that is not a PNG of the requested size, is refused.
 *
 * v2.17.0 T078 (WN-15 d): a response is bound to the exact request and action.
 * `claim` hands the claiming window a one-time secret token, and every request
 * carries a binding digest over its id, purpose (preview or export), revision,
 * source hash, size, adjustments and marks. `complete` must echo both: a caller
 * without the token cannot answer or fail the request, and an answer whose
 * binding differs fails it.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { crc32 } from "node:zlib";

import { ImageEditError, PNG_SIGNATURE } from "../../../../core/image/ImageEditRecipe.js";
import type { EditMark, ImageAdjustments } from "../../../../core/image/ImageEditRecipe.js";

const PNG_MAGIC = Buffer.from(PNG_SIGNATURE);

/** Encoded output ceiling: 16-bit RGBA at the 2048 x 2048 recipe limit, plus headroom. */
export const MAX_RENDER_OUTPUT_BYTES = 2048 * 2048 * 8 + 1024 * 1024;
export const RENDER_DEADLINE_MS = 8000;
/** Each pending render holds a source copy; bound them so callers cannot pile up memory. */
export const MAX_PENDING_RENDERS = 8;

/**
 * True for a well-formed PNG of exactly `width` x `height`: every chunk's length
 * and CRC check out, IHDR comes first, IEND comes last, and nothing follows it.
 */
export function isWellFormedPng(png: Buffer, width: number, height: number): boolean {
  if (png.length < 8 + 25 + 12 || !png.subarray(0, 8).equals(PNG_MAGIC)) return false;
  let offset = 8;
  let first = true;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (length > png.length || end > png.length) return false;
    const type = png.subarray(offset + 4, offset + 8).toString("latin1");
    if (crc32(png.subarray(offset + 4, offset + 8 + length)) !== png.readUInt32BE(offset + 8 + length)) return false;
    if (first) {
      if (type !== "IHDR" || length !== 13) return false;
      if (png.readUInt32BE(offset + 8) !== width || png.readUInt32BE(offset + 12) !== height) return false;
      first = false;
    }
    offset = end;
    if (type === "IEND") return length === 0 && offset === png.length;
  }
  return false;
}

/** Why the image is rendered; part of the binding, so a preview answer cannot serve an export. */
export type RenderPurpose = "preview" | "export";

export interface RenderInput {
  readonly purpose: RenderPurpose;
  readonly revision: number;
  readonly sourceSha256: string;
  readonly width: number;
  readonly height: number;
  readonly adjustments: ImageAdjustments;
  readonly marks: readonly EditMark[];
  /** The pinned, hashed source snapshot, base64. */
  readonly png: string;
}

export interface RenderRequest extends RenderInput {
  readonly requestId: string;
  /** sha256 over the request's identity and content; the answer echoes it. */
  readonly binding: string;
}

/** What `claim` returns: the request plus the token only the claimant learns. */
export interface ClaimedRenderRequest extends RenderRequest {
  readonly claimToken: string;
}

interface Pending {
  readonly request: RenderRequest;
  claimToken: string | null;
  readonly resolve: (png: Buffer) => void;
  readonly reject: (error: ImageEditError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RenderCompletion {
  readonly requestId: string;
  readonly claimToken: string;
  readonly binding: string;
  readonly ok: boolean;
  readonly png?: string;
  readonly message?: string;
}

/** Key-sorted JSON, so the same request always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The binding digest for one request (everything except the source bytes, which `sourceSha256` names). */
export function renderBinding(request: Omit<RenderRequest, "binding">): string {
  const { requestId, purpose, revision, sourceSha256, width, height, adjustments, marks } = request;
  return createHash("sha256")
    .update(canonical({ requestId, purpose, revision, sourceSha256, width, height, adjustments, marks }))
    .digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class ImageRenderBridge {
  private readonly pending = new Map<string, Pending>();
  private closed = false;

  constructor(private readonly deadlineMs: number = RENDER_DEADLINE_MS) {}

  render(input: RenderInput): Promise<Buffer> {
    if (this.closed) {
      return Promise.reject(new ImageEditError("RENDERER_UNAVAILABLE", "The desktop renderer is shutting down."));
    }
    if (this.pending.size >= MAX_PENDING_RENDERS) {
      return Promise.reject(new ImageEditError("RENDERER_UNAVAILABLE", "The renderer is busy. Retry in a few seconds."));
    }
    const requestId = randomUUID();
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(new ImageEditError(
            "RENDERER_UNAVAILABLE",
            "No running Nexus window rendered the image in time. Open Nexus and retry.",
          ));
        }
      }, this.deadlineMs);
      const request: RenderRequest = { ...input, requestId, binding: renderBinding({ ...input, requestId }) };
      this.pending.set(requestId, { request, claimToken: null, resolve, reject, timer });
    });
  }

  /** The oldest unclaimed request with a fresh claim token; null when there is none. */
  claim(): ClaimedRenderRequest | null {
    for (const entry of this.pending.values()) {
      if (entry.claimToken === null) {
        entry.claimToken = randomUUID();
        return { ...entry.request, claimToken: entry.claimToken };
      }
    }
    return null;
  }

  /**
   * Accepts a response only from the claimant of a live request (its token)
   * and only for that exact request (its binding). A response without the
   * token changes nothing; the claimant's mismatched or invalid answer fails
   * the request.
   */
  complete(response: RenderCompletion): { accepted: boolean } {
    const entry = this.pending.get(response.requestId);
    if (!entry || entry.claimToken === null || typeof response.claimToken !== "string"
      || !sameSecret(response.claimToken, entry.claimToken)) {
      return { accepted: false };
    }
    this.pending.delete(response.requestId);
    clearTimeout(entry.timer);
    if (typeof response.binding !== "string" || !sameSecret(response.binding, entry.request.binding)) {
      entry.reject(new ImageEditError("RENDER_FAILED", "The renderer answered a different render request."));
      return { accepted: false };
    }
    if (!response.ok) {
      entry.reject(new ImageEditError("RENDER_FAILED", response.message?.slice(0, 300) || "The renderer could not render the image."));
      return { accepted: true };
    }
    const png = typeof response.png === "string" ? Buffer.from(response.png, "base64") : Buffer.alloc(0);
    const valid = png.length <= MAX_RENDER_OUTPUT_BYTES
      && isWellFormedPng(png, entry.request.width, entry.request.height);
    if (!valid) {
      entry.reject(new ImageEditError("RENDER_FAILED", "The renderer returned an invalid image."));
      return { accepted: false };
    }
    entry.resolve(png);
    return { accepted: true };
  }

  /** Fails every outstanding request; used when the sidecar shuts down. */
  close(): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new ImageEditError("RENDERER_UNAVAILABLE", "The desktop renderer is shutting down."));
      this.pending.delete(id);
    }
  }
}
