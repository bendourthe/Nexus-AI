/**
 * v1.0.0 Phase 7.2 -- IPC client used by `VideoLabPage`.
 *
 * Wraps the three video IPC methods plus the progress-drain channel
 * behind a tiny interface so the page can be tested with an in-memory
 * client that emits scripted progress events. Mirrors
 * `modules/image/diffusionClient.ts` to keep the consumer API uniform
 * across pillars.
 */

import { ipc, type IpcReply } from "../../lib/ipc";
import { streamMediaJob, type MediaJobStreamFn } from "../../shared/studio/mediaJobStream";

export type VideoMode = "text2video" | "image2video" | "audio2video";

export interface VideoContinueFrom {
  readonly priorJobId: string;
  /**
   * Ignored by the sidecar since v2.17.0 T079: it extracts the real last frame
   * from the prior job's verified output. Kept so older callers still validate.
   */
  readonly lastFramePath?: string;
  readonly segmentIndex: number;
  readonly segmentCount: number;
}

export interface VideoBaseRequest {
  readonly modelId: string;
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly width: number;
  readonly height: number;
  readonly durationSeconds: number;
  readonly fps: 12 | 16 | 24;
  readonly steps: number;
  readonly cfgScale: number;
  readonly sampler: string;
  readonly seed: number;
  readonly latentPreview?: boolean;
  readonly continueFrom?: VideoContinueFrom;
  /** v2.1 DF-24 -- frame-anchored comments folded into the next prompt. */
  readonly frameComments?: readonly { readonly frame: number; readonly text: string }[];
  readonly maxCacheVramGB?: number;
  readonly maxCacheRamGB?: number;
  readonly workingMemReserveGB?: number;
  readonly layerStreaming?: boolean;
}

export interface Text2VideoRequest extends VideoBaseRequest {}
export interface Image2VideoRequest extends VideoBaseRequest {
  readonly sourceImage: string;
}

export interface Audio2VideoRequest extends VideoBaseRequest {
  readonly sourceImage: string;
  readonly sourceAudio: string;
  readonly confirmLocalAvatar: true;
  readonly diffusionTier?: string;
  readonly vramGB?: number;
  readonly weightRepo?: string;
}

export interface VideoJobAccepted {
  readonly jobId: string;
  readonly mode: VideoMode;
  readonly offloadStrategy?: string;
  readonly frameCount?: number;
}

export interface VideoProgressEvent {
  /** v2.17.0 T076: `cancelled` ends a job that was cancelled. */
  readonly kind: "progress" | "complete" | "error" | "cancelled";
  /** v2.17.0 T076 (DF-92): typed refusal reason beside `message`. */
  readonly errorKind?: string;
  readonly jobId: string;
  readonly stage?: string;
  readonly step?: number;
  readonly totalSteps?: number;
  /** Bytes of weights read so far / to read while `stage` is `loading`. */
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
  /** Runtime estimate of seconds until the weights are loaded. */
  readonly etaS?: number | null;
  /** Module holding the GPU while `stage` is `queued`. */
  readonly blockedBy?: string;
  /** Base64-encoded JPEG thumbnail for the current second. */
  readonly preview?: string;
  /** Which "second bucket" this preview belongs to (0-indexed). */
  readonly secondIndex?: number;
  /** Canonical durable completion fields emitted by the sidecar. */
  readonly outputPath?: string;
  readonly outputId?: string;
  readonly outputHash?: string;
  /** Legacy in-memory fixture alias. New tests should use `outputPath`. */
  readonly mp4Path?: string;
  readonly message?: string;
}

export interface VideoClient {
  text2video(req: Text2VideoRequest): Promise<VideoJobAccepted>;
  image2video(req: Image2VideoRequest): Promise<VideoJobAccepted>;
  audio2video(req: Audio2VideoRequest): Promise<VideoJobAccepted>;
  drainEvents(jobId: string): Promise<readonly VideoProgressEvent[]>;
  /** v2.17.0 T076: native-channel events; absent on clients that only poll. */
  readonly streamEvents?: MediaJobStreamFn<VideoProgressEvent>;
  extractWorkflow(mp4Path: string): Promise<unknown | null>;
  /** v2.17.0 T077: why a clip cannot play; absent on clients without assets. */
  inspectAsset?(mp4Path: string): Promise<VideoAssetInspection>;
  /** v2.17.0 T077 (NI-8): copy the exact clip to a dialog-chosen path. */
  saveAs?(mp4Path: string, destinationPath: string): Promise<SavedVideoAsset>;
  /** v2.17.0 T077 (NI-8): the clip's final frame as PNG bytes. */
  lastFrame?(mp4Path: string): Promise<VideoLastFrame>;
  /** v2.17.0 T079 (DF-46, DF-103): a restored clip's verified store identity. */
  resolveOutput?(mp4Path: string): Promise<VideoOutputIdentity>;
}

export type VideoOutputIdentity =
  | {
      readonly state: "ok";
      readonly jobId: string;
      readonly outputId: string;
      readonly outputHash: string;
      readonly width: number | null;
      readonly height: number | null;
      readonly fps: number | null;
    }
  | { readonly state: "missing" | "unknown" | "mismatch"; readonly message: string };

export interface VideoAssetInspection {
  readonly state:
    | "ok"
    | "video-asset-missing"
    | "video-asset-outside-scope"
    | "video-asset-empty"
    | "video-asset-invalid";
  readonly message: string;
  readonly bytes?: number;
}

export interface SavedVideoAsset {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface VideoLastFrame {
  /** Base64 PNG bytes. */
  readonly png: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

/** Split a sidecar `video-...: message` refusal into its readable message. */
export function videoAssetErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const match = /^(video-[a-z-]+): (.+)$/s.exec(text.trim());
  return match ? (match[2] ?? text) : text;
}

function unwrap<T>(reply: IpcReply<T>): T {
  if (!reply.ok) {
    throw new Error(reply.message);
  }
  return reply.value;
}

export function createIpcVideoClient(): VideoClient {
  return {
    async text2video(req) {
      return unwrap(
        await ipc.call<VideoJobAccepted>(
          "diffusion.video.text2video",
          req as unknown as Record<string, unknown>,
        ),
      );
    },
    async image2video(req) {
      return unwrap(
        await ipc.call<VideoJobAccepted>(
          "diffusion.video.image2video",
          req as unknown as Record<string, unknown>,
        ),
      );
    },
    async audio2video(req) {
      return unwrap(
        await ipc.call<VideoJobAccepted>(
          "diffusion.video.audio2video",
          req as unknown as Record<string, unknown>,
        ),
      );
    },
    async drainEvents(jobId) {
      const value = unwrap(
        await ipc.call<{ events: VideoProgressEvent[] }>(
          "diffusion.job.drainEvents",
          { jobId },
        ),
      );
      return value.events;
    },
    streamEvents: (jobId, afterSeq, onFrame) => streamMediaJob(jobId, afterSeq, onFrame),
    async extractWorkflow(mp4Path) {
      const value = unwrap(
        await ipc.call<{ workflow: unknown | null }>(
          "diffusion.video.workflow.extract",
          { mp4Path },
        ),
      );
      return value.workflow;
    },
    async inspectAsset(mp4Path) {
      return unwrap(
        await ipc.call<VideoAssetInspection>("video.asset.inspect", { mp4Path }),
      );
    },
    async saveAs(mp4Path, destinationPath) {
      return unwrap(
        await ipc.call<SavedVideoAsset>("video.asset.saveAs", {
          mp4Path,
          destinationPath,
        }),
      );
    },
    async lastFrame(mp4Path) {
      return unwrap(
        await ipc.call<VideoLastFrame>("video.asset.lastFrame", { mp4Path }),
      );
    },
    async resolveOutput(mp4Path) {
      return unwrap(
        await ipc.call<VideoOutputIdentity>("video.output.resolve", { mp4Path }),
      );
    },
  };
}

/**
 * In-memory client used by tests. `scriptEvents` queues synthetic
 * progress / complete / error events so the UI's thumbnail strip,
 * timeline previewer, and gallery flows can be verified end-to-end
 * without a running Python sidecar.
 */
export class InMemoryVideoClient implements VideoClient {
  private nextId = 1;
  private readonly scripts = new Map<string, VideoProgressEvent[]>();
  public lastRequest: {
    mode: VideoMode;
    request: Record<string, unknown>;
  } | null = null;
  public readonly requests: Array<{ mode: VideoMode; request: Record<string, unknown> }> = [];
  public lastExtractInput: string | null = null;
  public extractResult: unknown | null = null;

  scriptEvents(jobId: string, events: VideoProgressEvent[]): void {
    this.scripts.set(jobId, [...events]);
  }

  private accept(mode: VideoMode, req: Record<string, unknown>): VideoJobAccepted {
    const jobId = `mem-video-${this.nextId++}`;
    this.lastRequest = { mode, request: req };
    this.requests.push({ mode, request: req });
    return {
      jobId,
      mode,
      offloadStrategy: "stub",
      frameCount: numberOr(req.durationSeconds, 0) * numberOr(req.fps, 0),
    };
  }

  async text2video(req: Text2VideoRequest): Promise<VideoJobAccepted> {
    return this.accept("text2video", req as unknown as Record<string, unknown>);
  }

  async image2video(req: Image2VideoRequest): Promise<VideoJobAccepted> {
    return this.accept("image2video", req as unknown as Record<string, unknown>);
  }

  async audio2video(req: Audio2VideoRequest): Promise<VideoJobAccepted> {
    return this.accept("audio2video", req as unknown as Record<string, unknown>);
  }

  async drainEvents(jobId: string): Promise<readonly VideoProgressEvent[]> {
    const queue = this.scripts.get(jobId) ?? [];
    this.scripts.delete(jobId);
    return queue;
  }

  async extractWorkflow(mp4Path: string): Promise<unknown | null> {
    this.lastExtractInput = mp4Path;
    return this.extractResult;
  }

  /** v2.17.0 T077 test scripting: per-path inspection, save and frame results. */
  public inspection: VideoAssetInspection = { state: "ok", message: "" };
  public readonly saves: Array<{ mp4Path: string; destinationPath: string }> = [];
  public saveResult: SavedVideoAsset | Error = {
    path: "",
    bytes: 1,
    sha256: "0".repeat(64),
  };
  public readonly frameRequests: string[] = [];
  public frameResult: VideoLastFrame | Error = {
    png: "iVBORw0KGgo=",
    width: 1,
    height: 1,
    bytes: 8,
  };

  async inspectAsset(_mp4Path: string): Promise<VideoAssetInspection> {
    return this.inspection;
  }

  async saveAs(mp4Path: string, destinationPath: string): Promise<SavedVideoAsset> {
    this.saves.push({ mp4Path, destinationPath });
    if (this.saveResult instanceof Error) throw this.saveResult;
    return { ...this.saveResult, path: this.saveResult.path || destinationPath };
  }

  async lastFrame(mp4Path: string): Promise<VideoLastFrame> {
    this.frameRequests.push(mp4Path);
    if (this.frameResult instanceof Error) throw this.frameResult;
    return this.frameResult;
  }

  /** v2.17.0 T079 test scripting: store identities by clip path; anything else is unknown. */
  public readonly outputIdentities = new Map<string, VideoOutputIdentity>();

  async resolveOutput(mp4Path: string): Promise<VideoOutputIdentity> {
    return this.outputIdentities.get(mp4Path) ?? { state: "unknown", message: "not in the generation history" };
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
