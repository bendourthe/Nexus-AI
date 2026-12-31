import { videoEvidence } from "./videoEvidence.js";
import type { FfmpegContext } from "../video/WorkflowMetadata.js";

export interface SampledVideoFrames {
  readonly frames: string[];
  readonly notice?: string;
}

export interface SampleVideoFramesOptions {
  readonly maxFrames?: number;
  readonly fps?: number;
}

/**
 * Decode a `data:` video URL, sample up to `maxFrames` JPEGs, return data URLs.
 * Missing ffmpeg or a failed spawn returns an empty list plus a notice.
 */
export async function sampleVideoFramesFromDataUrl(
  dataUrl: string,
  ctx: FfmpegContext,
  opts: SampleVideoFramesOptions = {},
): Promise<SampledVideoFrames> {
  const result = await videoEvidence(dataUrl,ctx,opts);
  const notice = result.notices.filter(n => n !== "Video has no transcript.").join(" ");
  return { frames: result.frames.map(f => f.dataUrl), ...(notice ? {notice} : {}) };
}
