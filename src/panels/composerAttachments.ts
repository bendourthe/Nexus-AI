/**
 * v2.17.0 T135 (OWNER-EXT-1): attachments from the chat composer.
 *
 * The webview is untrusted input. Images arrive as base64 with a declared
 * type; files arrive as `file:` URIs dragged from the Explorer. This module
 * bounds both, keeps files inside the open workspace folders, and turns them
 * into what the agent already understands: base64 images for vision-capable
 * models and a list of workspace-relative paths it can read with read_file.
 * vscode-free so the rules are unit-tested directly.
 */

import * as path from "path";
import { fileURLToPath } from "url";

export const MAX_VIDEO_ATTACHMENTS = 1;
export const MAX_VIDEO_FRAMES = 6;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];
export const MAX_IMAGE_ATTACHMENTS = 4;
export const MAX_FILE_ATTACHMENTS = 10;
/** Base64 of about 5 MB of image bytes. */
export const MAX_IMAGE_BASE64_CHARS = 7_000_000;
export const IMAGE_MIME_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export type ComposerAttachment =
  | { readonly kind: "video"; readonly name: string; readonly mimeType: string; readonly base64: string }
  | { readonly kind: "image"; readonly name: string; readonly mimeType: string; readonly base64: string }
  | { readonly kind: "file"; readonly uri: string };

export interface ResolvedAttachments {
  /** Base64 images to send with the turn (empty when the model cannot read images). */
  readonly images: readonly string[];
  readonly video?: string;
  /** Workspace-relative paths, POSIX separators. */
  readonly files: readonly string[];
  /** Plain-language notes for anything not sent, shown to the user. */
  readonly notices: readonly string[];
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function resolveComposerAttachments(
  raw: unknown,
  options: { readonly workspaceRoots: readonly string[]; readonly visionCapable: boolean; readonly modelName?: string },
): ResolvedAttachments {
  const images: string[] = [];
  const files: string[] = [];
  const notices: string[] = [];
  if (!Array.isArray(raw)) return { images, files, notices };
  let skippedImages = 0;
  let video: string | undefined;
  for (const item of raw as readonly unknown[]) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry["kind"] === "video") {
      const data = entry["base64"];
      const mime = entry["mimeType"];
      if (video) { notices.push("Only one video can be attached per turn."); continue; }
      if (!options.visionCapable) { notices.push("Video frames were not sent. Choose a vision model."); continue; }
      if (typeof mime !== "string" || !VIDEO_TYPES.includes(mime) || typeof data !== "string" ||
          data.length > 4 * Math.ceil(MAX_VIDEO_BYTES / 3) || data.length % 4 !== 0 || !BASE64.test(data) ||
          Buffer.byteLength(data, "base64") > MAX_VIDEO_BYTES || Buffer.from(data,"base64").toString("base64") !== data) {
        notices.push("Video was not sent. Attach a valid MP4, WebM or QuickTime clip up to 25 MB.");
        continue;
      }
      video = "data:" + mime + ";base64," + data;
    } else if (entry["kind"] === "image") {
      const base64 = typeof entry["base64"] === "string" ? entry["base64"] : "";
      const mime = typeof entry["mimeType"] === "string" ? entry["mimeType"] : "";
      const name = typeof entry["name"] === "string" && entry["name"] ? entry["name"] : "image";
      if (!IMAGE_MIME_TYPES.includes(mime)) { notices.push(`${name} was not sent: only PNG, JPEG, WebP and GIF images are supported.`); continue; }
      if (base64.length === 0 || base64.length > MAX_IMAGE_BASE64_CHARS || !BASE64.test(base64)) { notices.push(`${name} was not sent: images must be under 5 MB.`); continue; }
      if (images.length >= MAX_IMAGE_ATTACHMENTS) { skippedImages += 1; continue; }
      images.push(base64);
    } else if (entry["kind"] === "file") {
      const relative = workspaceRelative(entry["uri"], options.workspaceRoots);
      if (!relative) { notices.push("A dropped file outside the open workspace folders was not attached."); continue; }
      if (files.includes(relative)) continue;
      if (files.length >= MAX_FILE_ATTACHMENTS) { notices.push(`Only ${MAX_FILE_ATTACHMENTS} files can be attached to one message.`); break; }
      files.push(relative);
    }
  }
  if (skippedImages > 0) notices.push(`Only ${MAX_IMAGE_ATTACHMENTS} images can be sent with one message; ${skippedImages} more were not sent.`);
  if (images.length > 0 && !options.visionCapable) {
    notices.push(`${options.modelName || "The selected model"} does not read images, so ${images.length === 1 ? "the image was" : `${images.length} images were`} not sent. Choose a vision model to include images.`);
    images.length = 0;
  }
  return { images, files, notices, ...(video ? {video} : {}) };
}

/** The turn text with attached files named for the agent, or the text unchanged. */
export function composeTurnText(text: string, files: readonly string[]): string {
  if (files.length === 0) return text;
  const list = files.map((file) => `- ${file}`).join("\n");
  return `${text}\n\nAttached files (read them with read_file before answering):\n${list}`.trim();
}

function workspaceRelative(value: unknown, roots: readonly string[]): string | null {
  if (typeof value !== "string" || !value.startsWith("file:")) return null;
  let absolute: string;
  try {
    absolute = path.resolve(fileURLToPath(value));
  } catch {
    return null;
  }
  for (const root of roots) {
    const relative = path.relative(path.resolve(root), absolute);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/");
  }
  return null;
}
