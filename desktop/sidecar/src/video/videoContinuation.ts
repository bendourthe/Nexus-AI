/**
 * v2.17.0 T079 (DF-34, DF-46, DF-103) -- continuation segments and restored
 * clips are anchored in the canonical generation store.
 *
 * A video job is stored under its job id with its output path and SHA-256
 * (`GenerationQueue.completeGenerationOutput`). A segment that names
 * `continueFrom.priorJobId` used to be carried only as metadata, so the real
 * executor generated a fresh text-to-video clip. Now the prior output is read
 * back from the store, its bytes are checked against the stored hash, its real
 * last frame is decoded as a PNG, and the segment runs as image-to-video from
 * that frame. Anything that cannot be proven fails with a typed reason instead
 * of silently starting over. A path the client sends as `lastFramePath` is
 * never read; the frame always comes from the verified prior output.
 *
 * `resolveVideoOutput` gives a restored clip (a disk path in a studio turn)
 * back its job id, output id and hash, so Enhance and continuation survive a
 * remount or restart, and refuses a clip whose bytes no longer match.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

import { contentHashFile } from "../../../../core/generations/contentHash.js";
import { extractLastFrame, resolveOwnedVideo, videoOutputRoot, VideoAssetError } from "./videoAssets.js";

type FfmpegContext = Parameters<typeof extractLastFrame>[1];

export type VideoContinuationErrorCode =
  | "continuation-source-missing"
  | "continuation-source-mismatch"
  | "continuation-frame-unavailable"
  | "continuation-unsupported";

/** `<code>: <message>`, the sidecar's typed error transport. */
export class VideoContinuationError extends Error {
  constructor(readonly code: VideoContinuationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "VideoContinuationError";
  }

  /** The studio pump forwards `kind` to the renderer as the typed failure reason. */
  get kind(): string {
    return this.code;
  }
}

export interface StoredVideoOutput {
  readonly id: string;
  readonly jobId: string;
  readonly outputPath: string;
  readonly contentHash: string;
  readonly workflow: Record<string, unknown>;
}

export interface VideoOutputLookup {
  getOutputForJob(jobId: string): StoredVideoOutput | null;
}

export interface ContinuationDeps {
  readonly index: VideoOutputLookup;
  readonly ffmpeg: FfmpegContext;
  readonly root?: string;
}

export type ContinuableMode = "text2video" | "image2video" | "audio2video";

export interface PreparedVideoJob {
  readonly mode: ContinuableMode;
  readonly parameters: Record<string, unknown>;
  /** Present when the segment now starts from a verified prior frame. */
  readonly continuation?: Readonly<Record<string, unknown>>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

async function verifiedOutput(index: VideoOutputLookup, jobId: string): Promise<StoredVideoOutput> {
  const stored = index.getOutputForJob(jobId);
  if (!stored) {
    throw new VideoContinuationError(
      "continuation-source-missing",
      "The clip this segment continues is not in the generation history. Start a new clip.",
    );
  }
  let hash: string;
  try {
    hash = await contentHashFile(stored.outputPath);
  } catch {
    throw new VideoContinuationError(
      "continuation-source-missing",
      "The clip this segment continues is no longer on disk. Start a new clip.",
    );
  }
  if (hash !== stored.contentHash) {
    throw new VideoContinuationError(
      "continuation-source-mismatch",
      "The clip this segment continues was changed after it was generated, so it cannot be continued. Start a new clip.",
    );
  }
  return stored;
}

/**
 * Turn a text/image-to-video job that names a prior job into an image-to-video
 * job conditioned on that clip's verified last frame. Jobs without
 * `continueFrom`, and avatar (audio-to-video) jobs, are returned unchanged.
 */
export async function prepareContinuation(
  mode: ContinuableMode,
  parameters: Record<string, unknown>,
  deps: ContinuationDeps,
): Promise<PreparedVideoJob> {
  const requested = record(parameters["continueFrom"]);
  if (!requested || mode === "audio2video") return { mode, parameters };
  const priorJobId = typeof requested["priorJobId"] === "string" ? requested["priorJobId"] : "";
  if (!priorJobId) {
    throw new VideoContinuationError("continuation-source-missing", "The segment does not name the clip it continues.");
  }
  const stored = await verifiedOutput(deps.index, priorJobId);
  let frame: Awaited<ReturnType<typeof extractLastFrame>>;
  try {
    frame = await extractLastFrame(stored.outputPath, deps.ffmpeg, deps.root ?? videoOutputRoot());
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(/^[a-z-]+: /, "") : "The last frame could not be read.";
    throw new VideoContinuationError("continuation-frame-unavailable", reason);
  }
  const png = Buffer.from(frame.png, "base64");
  const continuation = {
    priorJobId,
    priorOutputId: stored.id,
    priorOutputHash: stored.contentHash,
    lastFrameSha256: createHash("sha256").update(png).digest("hex"),
    lastFrameSize: [frame.width, frame.height],
    conditionedOnLastFrame: true,
    ...(typeof requested["segmentIndex"] === "number" ? { segmentIndex: requested["segmentIndex"] } : {}),
    ...(typeof requested["segmentCount"] === "number" ? { segmentCount: requested["segmentCount"] } : {}),
  };
  return {
    mode: "image2video",
    parameters: { ...parameters, sourceImage: `data:image/png;base64,${frame.png}`, continueFrom: continuation },
    continuation,
  };
}

/** A runtime that cannot condition on an image answers mode-unsupported; say what that means here. */
export function continuationUnsupported(modelId: unknown): VideoContinuationError {
  const name = typeof modelId === "string" && modelId.length > 0 ? modelId : "This model";
  return new VideoContinuationError(
    "continuation-unsupported",
    `${name} makes text-to-video only, so it cannot continue a clip from its last frame. Choose an image-to-video model such as SANA-Video, or start a new clip.`,
  );
}

export type ResolvedVideoOutput =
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

/**
 * Identify a restored clip: it must be an owned MP4 named `<jobId>.mp4`, the
 * store must hold that job's output at the same real path, and its bytes must
 * still hash to the stored value.
 */
export async function resolveVideoOutput(
  mp4Path: string,
  index: VideoOutputLookup,
  root: string = videoOutputRoot(),
): Promise<ResolvedVideoOutput> {
  try {
    await resolveOwnedVideo(mp4Path, root);
  } catch (error) {
    if (error instanceof VideoAssetError && error.code === "video-asset-missing") {
      return { state: "missing", message: error.message };
    }
    return { state: "unknown", message: error instanceof Error ? error.message.replace(/^[a-z-]+: /, "") : "This clip cannot be read." };
  }
  const jobId = path.basename(mp4Path, path.extname(mp4Path));
  const stored = index.getOutputForJob(jobId);
  let samePath = false;
  if (stored) {
    try {
      samePath = (await fs.realpath(stored.outputPath)) === (await fs.realpath(mp4Path));
    } catch {
      samePath = false;
    }
  }
  if (!stored || !samePath) {
    return { state: "unknown", message: "This clip is not in the generation history, so Enhance and continuation are unavailable for it." };
  }
  let hash: string;
  try {
    hash = await contentHashFile(mp4Path);
  } catch {
    return { state: "missing", message: "The video file is no longer on disk. Generate the video again." };
  }
  if (hash !== stored.contentHash) {
    return { state: "mismatch", message: "This clip changed after it was generated, so Enhance and continuation are unavailable for it." };
  }
  const workflow = stored.workflow ?? {};
  const num = (key: string): number | null => (typeof workflow[key] === "number" && Number.isFinite(workflow[key]) ? (workflow[key] as number) : null);
  return { state: "ok", jobId: stored.jobId, outputId: stored.id, outputHash: stored.contentHash, width: num("width"), height: num("height"), fps: num("fps") };
}
