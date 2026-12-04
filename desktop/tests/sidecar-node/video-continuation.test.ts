// @vitest-environment node
/**
 * v2.17.0 T079 (DF-34, DF-46, DF-103): continuation and restored clips over a
 * real generation store, real MP4 files and the real ffmpeg. A segment that
 * names a prior job becomes image-to-video from that clip's verified last
 * frame; a missing or changed prior clip is a typed refusal, never a fresh
 * text-to-video clip. A restored clip resolves to its stored identity only
 * while its bytes still match.
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { contentHashFile } from "../../../core/generations/contentHash.js";
import { closeStudioRuntime, createStudioRuntime, type StudioRuntime } from "../../sidecar/src/generations/studioRuntime.js";
import { createManagedFfmpegContext } from "../../../core/video/ManagedMediaResources.js";
import { executeMediaCommand, type FfmpegContext } from "../../../core/video/WorkflowMetadata.js";
import { extractLastFrame } from "../../sidecar/src/video/videoAssets.js";
import {
  continuationUnsupported,
  prepareContinuation,
  resolveVideoOutput,
  VideoContinuationError,
} from "../../sidecar/src/video/videoContinuation.js";

const managed = createManagedFfmpegContext();
const verified = await (managed.verifyResources?.() ?? Promise.resolve()).then(() => true, () => false);
const present = await fs.access(managed.ffmpegPath).then(() => true, () => false);
const ffmpeg: FfmpegContext = verified ? managed : { ffmpegPath: managed.ffmpegPath, ffprobePath: managed.ffprobePath };
const ffmpegReady = verified || present;

let scratch: string;
let root: string;
let studio: StudioRuntime;
let index: StudioRuntime["index"];

const BASE = {
  modelId: "sana-video-2b-720p", prompt: "a fox", width: 1280, height: 720, durationSeconds: 4, fps: 24,
  steps: 20, cfgScale: 6, sampler: "flow-dpm-solver", seed: 3,
};

async function clip(name: string, pattern = "testsrc2"): Promise<string> {
  const file = path.join(root, name);
  const made = await executeMediaCommand(
    ffmpeg,
    "ffmpeg",
    ["-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", `${pattern}=size=96x64:rate=8:duration=2`,
      "-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p", "-y", file],
    { timeoutMs: 60_000 },
  );
  expect(made.code).toBe(0);
  return file;
}

/** As the product does: a finished queue job, then its output under the job id. */
async function stored(jobId: string, file: string): Promise<void> {
  studio.queue.enqueue({ id: jobId, pillar: "video", jobType: "text2video", parameters: BASE });
  studio.queue.markDone(jobId);
  index.putOutput({
    id: jobId, jobId, pillar: "video", outputPath: file, contentHash: await contentHashFile(file),
    workflow: { kind: "video", width: 96, height: 64, fps: 8 },
  });
}

async function refusal(promise: Promise<unknown>): Promise<VideoContinuationError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(VideoContinuationError);
  return error as VideoContinuationError;
}

beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-video-continuation-"));
  root = path.join(scratch, "outputs", "videos");
  await fs.mkdir(root, { recursive: true });
  studio = createStudioRuntime({ dbPath: path.join(scratch, "studio.db") });
  index = studio.index;
});

afterEach(async () => {
  await closeStudioRuntime(studio);
  await fs.rm(scratch, { recursive: true, force: true });
});

describe("prepareContinuation", () => {
  it("leaves a job without continueFrom, and an avatar job, unchanged", async () => {
    const deps = { index, ffmpeg, root };
    expect(await prepareContinuation("text2video", BASE, deps)).toEqual({ mode: "text2video", parameters: BASE });
    const avatar = { ...BASE, continueFrom: { priorJobId: "job-1", segmentIndex: 1, segmentCount: 2 } };
    expect(await prepareContinuation("audio2video", avatar, deps)).toEqual({ mode: "audio2video", parameters: avatar });
  });

  it.runIf(ffmpegReady)("conditions the segment on the verified prior clip's real last frame", async () => {
    const prior = await clip("job-1.mp4");
    await stored("job-1", prior);
    const request = {
      ...BASE,
      continueFrom: { priorJobId: "job-1", lastFramePath: "C:/client/claims/this.mp4", segmentIndex: 1, segmentCount: 3 },
    };
    const prepared = await prepareContinuation("text2video", request, { index, ffmpeg, root });
    expect(prepared.mode).toBe("image2video");
    const expectedFrame = await extractLastFrame(prior, ffmpeg, root);
    expect(prepared.parameters["sourceImage"]).toBe(`data:image/png;base64,${expectedFrame.png}`);
    const continueFrom = prepared.parameters["continueFrom"] as Record<string, unknown>;
    expect(continueFrom).toMatchObject({
      priorJobId: "job-1", priorOutputId: "job-1", priorOutputHash: await contentHashFile(prior),
      lastFrameSize: [96, 64], conditionedOnLastFrame: true, segmentIndex: 1, segmentCount: 3,
    });
    expect(continueFrom["lastFrameSha256"]).toMatch(/^[a-f0-9]{64}$/);
    // A client-supplied path is never read or forwarded.
    expect(continueFrom).not.toHaveProperty("lastFramePath");
    // An image-to-video chain also continues from the last frame, not its original source image.
    const i2v = await prepareContinuation("image2video", { ...request, sourceImage: "data:image/png;base64,AAAA" }, { index, ffmpeg, root });
    expect(i2v.parameters["sourceImage"]).toBe(`data:image/png;base64,${expectedFrame.png}`);
  }, 60_000);

  it.runIf(ffmpegReady)("refuses a prior clip that is unknown, deleted or changed", async () => {
    const deps = { index, ffmpeg, root };
    const request = (priorJobId: string) => ({ ...BASE, continueFrom: { priorJobId, segmentIndex: 1, segmentCount: 2 } });
    expect((await refusal(prepareContinuation("text2video", request("nope"), deps))).code).toBe("continuation-source-missing");

    const gone = await clip("job-2.mp4");
    await stored("job-2", gone);
    await fs.rm(gone);
    const deleted = await refusal(prepareContinuation("text2video", request("job-2"), deps));
    expect(deleted.code).toBe("continuation-source-missing");
    expect(deleted.message).toBe("continuation-source-missing: The clip this segment continues is no longer on disk. Start a new clip.");

    const edited = await clip("job-3.mp4");
    await stored("job-3", edited);
    await fs.appendFile(edited, Buffer.from([0]));
    const changed = await refusal(prepareContinuation("text2video", request("job-3"), deps));
    expect(changed.code).toBe("continuation-source-mismatch");
    expect(changed.kind).toBe("continuation-source-mismatch");
  }, 60_000);

  it("names the model when its runtime cannot condition on an image", () => {
    const error = continuationUnsupported("wan2.1-t2v-1.3b");
    expect(error.code).toBe("continuation-unsupported");
    expect(error.message).toContain("wan2.1-t2v-1.3b makes text-to-video only");
  });
});

describe("resolveVideoOutput", () => {
  it.runIf(ffmpegReady)("returns the stored identity only while the clip's bytes match", async () => {
    const file = await clip("job-7.mp4");
    await stored("job-7", file);
    expect(await resolveVideoOutput(file, index, root)).toEqual({
      state: "ok", jobId: "job-7", outputId: "job-7", outputHash: await contentHashFile(file), width: 96, height: 64, fps: 8,
    });
    await fs.appendFile(file, Buffer.from([0]));
    expect((await resolveVideoOutput(file, index, root)).state).toBe("mismatch");
    await fs.rm(file);
    expect((await resolveVideoOutput(file, index, root)).state).toBe("missing");
  }, 60_000);

  it.runIf(ffmpegReady)("does not adopt a clip the store does not hold at that path", async () => {
    const stray = await clip("job-8.mp4");
    expect((await resolveVideoOutput(stray, index, root)).state).toBe("unknown");
    // A record for job-9 names a different file, so a copy named job-9 is not that output.
    const real = await clip("real-9.mp4");
    await stored("job-9", real);
    const copy = path.join(root, "job-9.mp4");
    await fs.copyFile(real, copy);
    expect((await resolveVideoOutput(copy, index, root)).state).toBe("unknown");
    // Outside the video output tree is never resolved.
    const outside = path.join(scratch, "job-9.mp4");
    await fs.copyFile(real, outside);
    expect((await resolveVideoOutput(outside, index, root)).state).toBe("unknown");
  }, 60_000);
});
