// v2.17.0 T135 (OWNER-EXT-1): pasted images and dropped files are bounded and kept inside the workspace.
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { describe, expect, it } from "vitest";

import {
  MAX_IMAGE_ATTACHMENTS,
  composeTurnText,
  resolveComposerAttachments,
} from "../../../src/panels/composerAttachments.js";

const root = path.join(os.tmpdir(), "nexus-composer-ws");
const inside = pathToFileURL(path.join(root, "src", "price.js")).href;
const outside = pathToFileURL(path.join(os.tmpdir(), "elsewhere", "secret.txt")).href;
const png = { kind: "image", name: "shot.png", mimeType: "image/png", base64: "iVBORw0KGgo=" } as const;

describe("resolveComposerAttachments", () => {
  it("sends images to a vision model and names workspace files by relative path", () => {
    const result = resolveComposerAttachments([png, { kind: "file", uri: inside }], { workspaceRoots: [root], visionCapable: true });
    expect(result.images).toEqual(["iVBORw0KGgo="]);
    expect(result.files).toEqual(["src/price.js"]);
    expect(result.notices).toEqual([]);
  });

  it("refuses files outside the workspace and says so", () => {
    const result = resolveComposerAttachments([{ kind: "file", uri: outside }, { kind: "file", uri: "https://example.com/a" }], { workspaceRoots: [root], visionCapable: true });
    expect(result.files).toEqual([]);
    expect(result.notices).toHaveLength(2);
  });

  it("keeps images from a model that cannot read them and explains why", () => {
    const result = resolveComposerAttachments([png], { workspaceRoots: [root], visionCapable: false, modelName: "qwen2.5-coder:7b" });
    expect(result.images).toEqual([]);
    expect(result.notices.join(" ")).toMatch(/qwen2\.5-coder:7b does not read images/);
  });

  it("bounds image count, size and type", () => {
    const many = Array.from({ length: MAX_IMAGE_ATTACHMENTS + 2 }, () => png);
    const result = resolveComposerAttachments(
      [...many, { ...png, mimeType: "image/svg+xml" }, { ...png, base64: "not base64!" }],
      { workspaceRoots: [root], visionCapable: true },
    );
    expect(result.images).toHaveLength(MAX_IMAGE_ATTACHMENTS);
    expect(result.notices.join(" ")).toMatch(/only PNG, JPEG, WebP and GIF/);
    expect(result.notices.join(" ")).toMatch(/under 5 MB/);
    expect(result.notices.join(" ")).toMatch(/2 more were not sent/);
  });

  it("ignores malformed payloads", () => {
    expect(resolveComposerAttachments("nope", { workspaceRoots: [root], visionCapable: true })).toEqual({ images: [], files: [], notices: [] });
    expect(resolveComposerAttachments([null, 3, { kind: "video" }], { workspaceRoots: [root], visionCapable: true }).images).toEqual([]);
  });
});

describe("composeTurnText", () => {
  it("lists attached files for the agent and leaves plain text unchanged", () => {
    expect(composeTurnText("Fix it", [])).toBe("Fix it");
    expect(composeTurnText("Fix it", ["src/price.js", "test/price.test.js"])).toBe(
      "Fix it\n\nAttached files (read them with read_file before answering):\n- src/price.js\n- test/price.test.js",
    );
  });
});

it("accepts one video independently of still images and rejects invalid clips", () => {
  const options = { workspaceRoots: [], visionCapable: true };
  const clip = { kind: "video", name: "test", mimeType: "video/mp4", base64:"AAAA" };
  const image = { ...clip, kind: "image", mimeType:"image/png" };
  const result = resolveComposerAttachments([image,image,image,image,clip,clip], options);
  expect(result.video).toBe("data:video/mp4;base64,AAAA");
  expect(result.images).toHaveLength(4);
  expect(result.notices.join(" ")).toMatch(/one video/);
  for (const invalid of [{mimeType:"video/unknown"},{base64:"bad!"},{base64:"A".repeat(35000000)}]) {
    expect(resolveComposerAttachments([{...clip,...invalid}],options).video).toBeUndefined();
  }
  expect(resolveComposerAttachments([clip],{...options,visionCapable:false}).video).toBeUndefined();
});
