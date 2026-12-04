/**
 * v2.17.0 T077 (DF-184 / NI-8 / MT-24): Video Lab output actions over real
 * files. Save As must write the exact MP4 bytes to the chosen destination and
 * nothing on refusal; Use Last Frame must return the clip's actual final
 * frame; unusable clips are typed refusals, never a success.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createManagedFfmpegContext } from "../../core/video/ManagedMediaResources";
import {
  executeMediaCommand,
  type FfmpegContext,
} from "../../core/video/WorkflowMetadata";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import {
  extractLastFrame,
  resolveOwnedVideo,
  saveVideoAs,
  VideoAssetError,
} from "../sidecar/src/video/videoAssets";

// The managed binaries are the real boundary. A host whose install predates
// the media-tools manifest still has the same binaries; the extraction logic
// is exercised against them without the manifest check (which the product
// keeps, and which `video-frame-unavailable` reports).
const managed = createManagedFfmpegContext();
const verified = await (managed.verifyResources?.() ?? Promise.resolve())
  .then(() => true)
  .catch(() => false);
const binariesPresent = await fs
  .access(managed.ffmpegPath)
  .then(() => true)
  .catch(() => false);
const ffmpeg: FfmpegContext = verified
  ? managed
  : { ffmpegPath: managed.ffmpegPath, ffprobePath: managed.ffprobePath };
const ffmpegReady = verified || binariesPresent;

let scratch: string;
let root: string;
let elsewhere: string;

/** A minimal MP4-shaped file: a valid `ftyp` box and filler bytes. */
function mp4Header(extra = 64): Buffer {
  const box = Buffer.alloc(24);
  box.writeUInt32BE(24, 0);
  box.write("ftypisom", 4, "latin1");
  return Buffer.concat([box, Buffer.alloc(extra, 7)]);
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(VideoAssetError);
  expect((error as VideoAssetError).code).toBe(code);
  expect((error as Error).message.startsWith(`${code}: `)).toBe(true);
}

beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-video-assets-"));
  root = path.join(scratch, "outputs", "videos");
  elsewhere = path.join(scratch, "elsewhere");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(elsewhere, { recursive: true });
});

afterEach(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

describe("resolveOwnedVideo", () => {
  it("accepts a non-empty MP4 inside the output tree", async () => {
    const clip = path.join(root, "clip.mp4");
    await fs.writeFile(clip, mp4Header());
    const owned = await resolveOwnedVideo(clip, root);
    expect(owned.bytes).toBe(88);
    expect(path.basename(owned.path)).toBe("clip.mp4");
  });

  it("types deleted, empty, non-MP4 and outside-scope clips", async () => {
    await expectCode(resolveOwnedVideo(path.join(root, "gone.mp4"), root), "video-asset-missing");
    await fs.writeFile(path.join(root, "empty.mp4"), "");
    await expectCode(resolveOwnedVideo(path.join(root, "empty.mp4"), root), "video-asset-empty");
    await fs.writeFile(path.join(root, "text.mp4"), "this is not a video file");
    await expectCode(resolveOwnedVideo(path.join(root, "text.mp4"), root), "video-asset-invalid");
    await fs.writeFile(path.join(root, "clip.webm"), mp4Header());
    await expectCode(resolveOwnedVideo(path.join(root, "clip.webm"), root), "video-asset-invalid");
    await fs.writeFile(path.join(elsewhere, "clip.mp4"), mp4Header());
    await expectCode(resolveOwnedVideo(path.join(elsewhere, "clip.mp4"), root), "video-asset-outside-scope");
    await expectCode(resolveOwnedVideo("relative/clip.mp4", root), "video-asset-invalid");
  });
});

describe("saveVideoAs", () => {
  it("writes the exact bytes to the chosen destination and reports their digest", async () => {
    const clip = path.join(root, "clip.mp4");
    const bytes = mp4Header(4096);
    await fs.writeFile(clip, bytes);
    const destination = path.join(elsewhere, "My clip.mp4");
    const saved = await saveVideoAs(clip, destination, root);
    const written = await fs.readFile(destination);
    expect(written.equals(bytes)).toBe(true);
    expect(saved.bytes).toBe(bytes.length);
    expect(saved.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(path.basename(saved.path)).toBe("My clip.mp4");
    expect(await fs.readdir(elsewhere)).toEqual(["My clip.mp4"]);
    // The source is untouched.
    expect((await fs.readFile(clip)).equals(bytes)).toBe(true);
  });

  it("replaces an existing regular file the user confirmed in the dialog", async () => {
    const clip = path.join(root, "clip.mp4");
    await fs.writeFile(clip, mp4Header(10));
    const destination = path.join(elsewhere, "old.mp4");
    await fs.writeFile(destination, "older bytes");
    await saveVideoAs(clip, destination, root);
    expect((await fs.readFile(destination)).equals(mp4Header(10))).toBe(true);
  });

  it("refuses bad destinations and writes nothing", async () => {
    const clip = path.join(root, "clip.mp4");
    await fs.writeFile(clip, mp4Header());
    await expectCode(saveVideoAs(clip, path.join(elsewhere, "clip.txt"), root), "video-export-destination-invalid");
    await expectCode(saveVideoAs(clip, path.join(elsewhere, "missing", "clip.mp4"), root), "video-export-destination-invalid");
    await expectCode(saveVideoAs(clip, clip, root), "video-export-destination-invalid");
    await fs.mkdir(path.join(elsewhere, "folder.mp4"));
    await expectCode(saveVideoAs(clip, path.join(elsewhere, "folder.mp4"), root), "video-export-destination-invalid");
    expect(await fs.readdir(elsewhere)).toEqual(["folder.mp4"]);
  });

  it("refuses an unusable clip before touching the destination", async () => {
    const destination = path.join(elsewhere, "out.mp4");
    await expectCode(saveVideoAs(path.join(root, "gone.mp4"), destination, root), "video-asset-missing");
    await fs.writeFile(path.join(elsewhere, "foreign.mp4"), mp4Header());
    await expectCode(saveVideoAs(path.join(elsewhere, "foreign.mp4"), destination, root), "video-asset-outside-scope");
    expect(await fs.readdir(elsewhere)).toEqual(["foreign.mp4"]);
  });
});

describe("extractLastFrame", () => {
  it.runIf(ffmpegReady)(
    "returns the clip's actual final frame as PNG bytes",
    async () => {
      const clip = path.join(root, "clip.mp4");
      // 2 s at 8 fps of a frame-numbered test pattern: every frame differs.
      const made = await executeMediaCommand(
        ffmpeg,
        "ffmpeg",
        ["-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=8:duration=2",
          "-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p", "-y", clip],
        { timeoutMs: 60_000 },
      );
      expect(made.code).toBe(0);
      const scratchDirs = async (): Promise<string[]> =>
        (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("nexus-last-frame-")).sort();
      const before = await scratchDirs();
      const frame = await extractLastFrame(clip, ffmpeg, root);
      expect(await scratchDirs()).toEqual(before);
      const png = Buffer.from(frame.png, "base64");
      expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
      expect([frame.width, frame.height, frame.bytes]).toEqual([96, 64, png.length]);

      // Decode every frame independently; the extracted image is the last one.
      const all = path.join(scratch, "all");
      await fs.mkdir(all);
      const decoded = await executeMediaCommand(
        ffmpeg,
        "ffmpeg",
        ["-hide_banner", "-nostdin", "-v", "error", "-i", clip, "-c:v", "png", "-f", "image2", path.join(all, "f%03d.png")],
        { timeoutMs: 60_000 },
      );
      expect(decoded.code).toBe(0);
      const frames = (await fs.readdir(all)).sort();
      expect(frames).toHaveLength(16);
      const last = await fs.readFile(path.join(all, frames[frames.length - 1]!));
      const previous = await fs.readFile(path.join(all, frames[frames.length - 2]!));
      expect(png.equals(last)).toBe(true);
      expect(png.equals(previous)).toBe(false);
    },
    120_000,
  );

  it.runIf(ffmpegReady)("types an undecodable clip as invalid", async () => {
    const clip = path.join(root, "broken.mp4");
    await fs.writeFile(clip, mp4Header(2048));
    await expectCode(extractLastFrame(clip, ffmpeg, root), "video-asset-invalid");
  }, 60_000);

  it("types missing media tools as frame-unavailable", async () => {
    const clip = path.join(root, "clip.mp4");
    await fs.writeFile(clip, mp4Header());
    const broken = {
      ffmpegPath: path.join(scratch, "no-ffmpeg.exe"),
      ffprobePath: path.join(scratch, "no-ffprobe.exe"),
    };
    await expectCode(extractLastFrame(clip, broken, root), "video-frame-unavailable");
  });
});

describe("video.asset.* over the sidecar dispatch", () => {
  it("inspects, saves and refuses through the registered methods", async () => {
    const previous = process.env.NEXUS_VIDEO_OUTPUT_DIR;
    process.env.NEXUS_VIDEO_OUTPUT_DIR = root;
    try {
      const ctx = createHandlerContext({ pid: 1, platform: process.platform });
      const clip = path.join(root, "clip.mp4");
      await fs.writeFile(clip, mp4Header(32));
      expect(await dispatch("video.asset.inspect", { mp4Path: clip }, ctx)).toEqual({
        state: "ok",
        message: "",
        bytes: 56,
      });
      const gone = (await dispatch("video.asset.inspect", { mp4Path: path.join(root, "gone.mp4") }, ctx)) as {
        state: string;
        message: string;
      };
      expect(gone.state).toBe("video-asset-missing");
      expect(gone.message).toMatch(/deleted or moved/);
      const destination = path.join(elsewhere, "copy.mp4");
      const saved = (await dispatch("video.asset.saveAs", { mp4Path: clip, destinationPath: destination }, ctx)) as {
        path: string;
        bytes: number;
      };
      expect(saved.bytes).toBe(56);
      expect((await fs.readFile(destination)).equals(mp4Header(32))).toBe(true);
      await expect(
        dispatch("video.asset.lastFrame", { mp4Path: path.join(elsewhere, "copy.mp4") }, ctx),
      ).rejects.toThrow(/^video-asset-outside-scope: /);
      await expect(dispatch("video.asset.saveAs", { mp4Path: clip }, ctx)).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VIDEO_OUTPUT_DIR;
      else process.env.NEXUS_VIDEO_OUTPUT_DIR = previous;
    }
  });
});
