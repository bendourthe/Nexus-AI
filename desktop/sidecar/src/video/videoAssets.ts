/**
 * v2.17.0 T077 (DF-184, NI-8, MT-24) -- Video Lab output actions.
 *
 * A generated clip is only ever read from the private video output tree
 * (`~/.nexus/outputs/videos`, the same tree the Tauri asset scope serves).
 * Save As copies the exact bytes to a destination the user chose in the
 * native dialog; Use Last Frame decodes the clip's final frame to a PNG.
 * Every refusal is a typed `VideoAssetError` whose message starts with its
 * code, so the page can write an actionable reason instead of a success.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { nexusHome } from "../../../../core/storage/paths.js";
import {
  executeMediaCommand,
  type FfmpegContext,
} from "../../../../core/video/WorkflowMetadata.js";

export type VideoAssetErrorCode =
  | "video-asset-missing"
  | "video-asset-outside-scope"
  | "video-asset-empty"
  | "video-asset-invalid"
  | "video-export-destination-invalid"
  | "video-export-failed"
  | "video-frame-unavailable";

export class VideoAssetError extends Error {
  readonly code: VideoAssetErrorCode;

  constructor(code: VideoAssetErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "VideoAssetError";
    this.code = code;
  }
}

/** Largest PNG a last-frame extraction may return (base64 grows it by 4/3). */
const MAX_FRAME_BYTES = 48 * 1024 * 1024;
const FRAME_TIMEOUT_MS = 60_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The private tree generated clips live in (mirrors the Python runtime). */
export function videoOutputRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NEXUS_VIDEO_OUTPUT_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(nexusHome(), "outputs", "videos");
}

export interface OwnedVideo {
  readonly path: string;
  readonly bytes: number;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function validMp4Name(value: string): boolean {
  return (
    value.length > 0 &&
    !/[\u0000-\u001f]/.test(value) &&
    path.isAbsolute(value) &&
    path.extname(value).toLowerCase() === ".mp4"
  );
}

/** Resolve a clip path to a readable, non-empty MP4 inside the output tree. */
export async function resolveOwnedVideo(
  mp4Path: string,
  root: string = videoOutputRoot(),
): Promise<OwnedVideo> {
  if (!validMp4Name(mp4Path)) {
    throw new VideoAssetError(
      "video-asset-invalid",
      "This clip has no usable local MP4 path. Generate the video again.",
    );
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    throw new VideoAssetError(
      "video-asset-missing",
      "The video output folder is missing, so this clip is no longer on disk. Generate the video again.",
    );
  }
  let info;
  try {
    info = await fs.lstat(mp4Path);
  } catch (error) {
    if (isMissing(error)) {
      throw new VideoAssetError(
        "video-asset-missing",
        "The video file is no longer on disk; it was deleted or moved. Generate the video again.",
      );
    }
    throw new VideoAssetError("video-asset-invalid", "The video file cannot be read.");
  }
  if (info.isSymbolicLink()) {
    throw new VideoAssetError(
      "video-asset-outside-scope",
      "The video path is a link. Only clips stored in the Nexus video output folder can be played or exported.",
    );
  }
  let real: string;
  try {
    real = await fs.realpath(mp4Path);
  } catch {
    throw new VideoAssetError(
      "video-asset-missing",
      "The video file is no longer on disk; it was deleted or moved. Generate the video again.",
    );
  }
  if (!inside(realRoot, real)) {
    throw new VideoAssetError(
      "video-asset-outside-scope",
      "The video is outside the Nexus video output folder, so it cannot be played or exported from Video Lab.",
    );
  }
  if (!info.isFile()) {
    throw new VideoAssetError("video-asset-invalid", "The video path is not a file.");
  }
  if (info.size === 0) {
    throw new VideoAssetError(
      "video-asset-empty",
      "The video file is empty (0 bytes); the generation did not write a clip. Generate the video again.",
    );
  }
  const header = Buffer.alloc(12);
  const handle = await fs.open(real, "r");
  try {
    await handle.read(header, 0, 12, 0);
  } finally {
    await handle.close();
  }
  if (info.size < 12 || header.subarray(4, 8).toString("latin1") !== "ftyp") {
    throw new VideoAssetError(
      "video-asset-invalid",
      "The file is not a playable MP4 (no MP4 header). Generate the video again.",
    );
  }
  return { path: real, bytes: info.size };
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export interface SavedVideo {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Copy the exact clip bytes to the user-chosen destination. The copy goes to
 * a sibling temporary file first and is renamed only after its digest matches
 * the source, so a failed save never leaves a partial MP4 at the destination.
 */
export async function saveVideoAs(
  mp4Path: string,
  destinationPath: string,
  root: string = videoOutputRoot(),
): Promise<SavedVideo> {
  const source = await resolveOwnedVideo(mp4Path, root);
  if (!validMp4Name(destinationPath) || path.basename(destinationPath).includes(":")) {
    throw new VideoAssetError(
      "video-export-destination-invalid",
      "Choose a local file name that ends in .mp4.",
    );
  }
  let parent: string;
  try {
    parent = await fs.realpath(path.dirname(destinationPath));
    if (!(await fs.stat(parent)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new VideoAssetError(
      "video-export-destination-invalid",
      "The destination folder is unavailable. Choose an existing folder.",
    );
  }
  const destination = path.join(parent, path.basename(destinationPath));
  if (samePath(destination, source.path)) {
    throw new VideoAssetError(
      "video-export-destination-invalid",
      "The destination is the clip itself. Choose another location.",
    );
  }
  try {
    const existing = await fs.lstat(destination);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new VideoAssetError(
        "video-export-destination-invalid",
        "The destination is a link or a folder. Choose a regular file name.",
      );
    }
  } catch (error) {
    if (error instanceof VideoAssetError) throw error;
    if (!isMissing(error)) {
      throw new VideoAssetError("video-export-destination-invalid", "The destination cannot be checked.");
    }
  }
  const expected = await sha256File(source.path);
  const staging = path.join(parent, `.${path.basename(destination)}.${randomUUID()}.partial`);
  try {
    await fs.copyFile(source.path, staging, constants.COPYFILE_EXCL);
    const copied = await sha256File(staging);
    if (copied !== expected) throw new Error("copy digest mismatch");
    await fs.rename(staging, destination);
  } catch (error) {
    await fs.rm(staging, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new VideoAssetError(
      "video-export-failed",
      `The video could not be saved to the chosen location (${detail}). Nothing was written there; check the folder permissions and free space, then retry.`,
    );
  }
  return { path: destination, bytes: source.bytes, sha256: expected };
}

export interface LastFrame {
  /** Base64 PNG bytes of the clip's final decoded frame. */
  readonly png: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (png.subarray(12, 16).toString("latin1") !== "IHDR") return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Decode the clip's final frame to a PNG with the managed ffmpeg. */
export async function extractLastFrame(
  mp4Path: string,
  ffmpeg: FfmpegContext,
  root: string = videoOutputRoot(),
): Promise<LastFrame> {
  const source = await resolveOwnedVideo(mp4Path, root);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-last-frame-"));
  const output = path.join(scratch, "last.png");
  try {
    let result;
    try {
      // Seek to the last second and keep overwriting one image, so the file
      // left behind is the final decoded frame.
      result = await executeMediaCommand(
        ffmpeg,
        "ffmpeg",
        [
          "-hide_banner", "-nostdin", "-v", "error",
          "-sseof", "-1", "-i", source.path,
          "-an", "-sn", "-dn",
          "-update", "1", "-c:v", "png", "-f", "image2", "-y", output,
        ],
        { timeoutMs: FRAME_TIMEOUT_MS },
      );
    } catch {
      throw new VideoAssetError(
        "video-frame-unavailable",
        "The bundled media tools (ffmpeg) are missing or unverified, so the last frame cannot be extracted. Run the Nexus installer again to restore them, then retry.",
      );
    }
    let png: Buffer | null = null;
    if (result.code === 0) png = await fs.readFile(output).catch(() => null);
    const size = png ? pngSize(png) : null;
    if (!png || !size || png.length > MAX_FRAME_BYTES) {
      throw new VideoAssetError(
        "video-asset-invalid",
        "The clip could not be decoded, so no last frame was extracted. Generate the video again.",
      );
    }
    return { png: png.toString("base64"), width: size.width, height: size.height, bytes: png.length };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
