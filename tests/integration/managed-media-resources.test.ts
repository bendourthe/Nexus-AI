import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createManagedFfmpegContext, managedMediaRoot, verifyManagedMediaResources } from "../../core/video/ManagedMediaResources.js";
import { executeMediaCommand, type FfmpegContext } from "../../core/video/WorkflowMetadata.js";

const roots: string[] = [];
async function temporary() { const root = await mkdtemp(path.join(tmpdir(), "nexus-media-control-")); roots.push(root); return root; }
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

describe("managed media resource boundary", () => {
  it("uses absolute managed paths even with an empty PATH and refuses absent manifests", async () => {
    const root = await temporary();
    const env = { LOCALAPPDATA: root, USERPROFILE: root, HOME: root, PATH: "" };
    const context = createManagedFfmpegContext(env);
    expect(path.isAbsolute(context.ffmpegPath)).toBe(true);
    expect(path.dirname(context.ffprobePath)).toBe(managedMediaRoot(env));
    await expect(context.verifyResources?.()).rejects.toThrow(/media-tools.json/);
  });

  it("rejects malformed and mismatched manifests before looking up any executable", async () => {
    const root = await temporary();
    const file = path.join(root, "media-tools.json");
    await writeFile(file, "{}");
    await expect(verifyManagedMediaResources(root)).rejects.toThrow();
    const entry = { file: "ffmpeg", sha256: "0".repeat(64), version: "ffmpeg version control" };
    await writeFile(file, JSON.stringify({ schemaVersion: 1, platform: process.platform, architecture: process.arch === "x64" ? "arm64" : "x64", binaries: { ffmpeg: entry, ffprobe: { ...entry, file: "ffprobe", version: "ffprobe version control" } } }));
    await expect(verifyManagedMediaResources(root)).rejects.toThrow("does not match this host");
  });

  it("refuses relative or split explicit tool overrides", async () => {
    const context = createManagedFfmpegContext({ NEXUS_FFMPEG_PATH: "ffmpeg", NEXUS_FFPROBE_PATH: "ffprobe" });
    await expect(context.verifyResources?.()).rejects.toThrow("absolute paths");
  });

  it("runs actual bounded Node subprocess controls and waits for cancellation exit", async () => {
    const root = await temporary();
    const context: FfmpegContext = { ffmpegPath: process.execPath, ffprobePath: process.execPath };
    const pidFile = path.join(root, "cancel.pid"), successFile = path.join(root, "other-job.txt");
    const controller = new AbortController();
    const running = executeMediaCommand(context, "ffmpeg", ["-e", "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)", pidFile], { signal: controller.signal, timeoutMs: 5000 });
    // Register the rejection before aborting so it cannot become unhandled.
    const cancelled = expect(running).rejects.toThrow(/abort/i);
    let pid: number | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { pid = Number(await readFile(pidFile, "utf8")); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    expect(pid).toBeGreaterThan(0);
    const other = await executeMediaCommand(context, "ffmpeg", ["-e", "require('node:fs').writeFileSync(process.argv[1],'owned-success')", successFile]);
    expect(other.code).toBe(0);
    controller.abort();
    await cancelled;
    if (pid !== undefined) expect(() => process.kill(pid, 0)).toThrow();
    expect(await readFile(successFile, "utf8")).toBe("owned-success");
    const timeout = await executeMediaCommand(context, "ffmpeg", ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 100 });
    expect(timeout.code).not.toBe(0);
  });
});
