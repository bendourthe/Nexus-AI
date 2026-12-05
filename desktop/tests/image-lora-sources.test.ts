import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listInstalledLoras } from "../sidecar/src/image/loraSources";
import { dispatch, createHandlerContext } from "../sidecar/src/handlers";
import { ImageLorasResponse } from "../sidecar/src/protocol";

const roots: string[] = [];

function modelsRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-loras-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  delete process.env.NEXUS_MODELS_ROOT;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("listInstalledLoras", () => {
  it("reports an honest empty list when the loras folder does not exist", () => {
    const root = modelsRoot();
    expect(listInstalledLoras(root)).toEqual({ root: path.join(root, "loras"), loras: [] });
  });

  it("lists the files the media runtime can load, and only those", () => {
    const root = modelsRoot();
    const loras = path.join(root, "loras");
    mkdirSync(path.join(loras, "film-grain"), { recursive: true });
    mkdirSync(path.join(loras, "two-files"), { recursive: true });
    writeFileSync(path.join(loras, "detail.safetensors"), "1234");
    writeFileSync(path.join(loras, "notes.txt"), "not a lora");
    writeFileSync(path.join(loras, "film-grain", "grain_v2.safetensors"), "12");
    // Two candidates are ambiguous, so the runtime would refuse; so does the list.
    writeFileSync(path.join(loras, "two-files", "a.safetensors"), "1");
    writeFileSync(path.join(loras, "two-files", "b.safetensors"), "1");
    expect(listInstalledLoras(root).loras).toEqual([
      { id: "lora:detail", displayName: "detail", sizeBytes: 4 },
      { id: "lora:film-grain", displayName: "film-grain", sizeBytes: 2 },
    ]);
  });
});

describe("image.loras handler", () => {
  it("reads NEXUS_MODELS_ROOT and answers in the declared response shape", async () => {
    const root = modelsRoot();
    mkdirSync(path.join(root, "loras"));
    writeFileSync(path.join(root, "loras", "ink.safetensors"), "abc");
    process.env.NEXUS_MODELS_ROOT = root;
    const ctx = createHandlerContext({ pid: 1, platform: process.platform });
    const reply = await dispatch("image.loras", {}, ctx);
    expect(ImageLorasResponse.parse(reply)).toEqual({
      root: path.join(root, "loras"),
      loras: [{ id: "lora:ink", displayName: "ink", sizeBytes: 3 }],
    });
  });
});
