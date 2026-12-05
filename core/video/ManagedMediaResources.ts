import { execFile } from "node:child_process";
import { open, readFile, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import { contentHashFile } from "../generations/contentHash.js";
import type { FfmpegContext } from "./WorkflowMetadata.js";

const execute = promisify(execFile);
const BinarySchema = z.object({
  file: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().min(1),
}).strict();
const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  platform: z.enum(["win32", "linux", "darwin"]),
  architecture: z.enum(["x64", "arm64"]),
  binaries: z.object({ ffmpeg: BinarySchema, ffprobe: BinarySchema }).strict(),
}).strict();
export type ManagedMediaIdentity = z.infer<typeof ManifestSchema>;

export function managedMediaRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  if (process.platform === "win32") return path.join(env.LOCALAPPDATA ?? home, "Nexus", "runtime", "ffmpeg");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Nexus", "runtime", "ffmpeg");
  return path.join(home, ".local", "share", "nexus", "runtime", "ffmpeg");
}

async function assertArchitecture(file: string): Promise<void> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const header = buffer.subarray(0, bytesRead);
    let architectures: number[] = [];
    let expected: number;
    if (process.platform === "win32") {
      expected = process.arch === "x64" ? 0x8664 : 0xaa64;
      if (header.length >= 64 && header.toString("ascii", 0, 2) === "MZ") {
        const offset = header.readUInt32LE(60), pe = Buffer.alloc(6);
        if (offset <= 1024 * 1024) {
          const read = await handle.read(pe, 0, 6, offset);
          if (read.bytesRead === 6 && pe.readUInt32LE(0) === 0x4550) architectures = [pe.readUInt16LE(4)];
        }
      }
    } else if (process.platform === "linux") {
      expected = process.arch === "x64" ? 62 : 183;
      if (header.length >= 20 && header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2) {
        if (header[5] === 1) architectures = [header.readUInt16LE(18)];
        if (header[5] === 2) architectures = [header.readUInt16BE(18)];
      }
    } else {
      expected = process.arch === "x64" ? 0x1000007 : 0x100000c;
      if (header.length >= 8) {
        const magic = header.readUInt32BE(0);
        if (magic === 0xcffaedfe) architectures = [header.readUInt32LE(4)];
        if (magic === 0xfeedfacf) architectures = [header.readUInt32BE(4)];
        if (magic === 0xcafebabe || magic === 0xcafebabf) {
          const count = header.readUInt32BE(4), stride = magic === 0xcafebabe ? 20 : 32;
          if (count > 0 && count <= 16 && header.length >= 8 + count * stride) architectures = Array.from({ length: count }, (_, index) => header.readUInt32BE(8 + index * stride));
        }
      }
    }
    if (!architectures.includes(expected)) throw new Error(`Managed media architecture mismatch: ${path.basename(file)}`);
  } finally { await handle.close(); }
}

export async function verifyManagedMediaResources(root: string): Promise<ManagedMediaIdentity> {
  const manifest = ManifestSchema.parse(JSON.parse(await readFile(path.join(root, "media-tools.json"), "utf8")));
  if (manifest.platform !== process.platform || manifest.architecture !== process.arch) throw new Error("Managed media manifest does not match this host");
  const names = ["ffmpeg", "ffprobe"] as const;
  // Check both hashes and architectures before executing either binary.
  for (const tool of names) {
    const entry = manifest.binaries[tool], name = tool + (process.platform === "win32" ? ".exe" : "");
    if (entry.file !== name || !entry.version.startsWith(`${tool} version `)) throw new Error(`Invalid managed media entry: ${tool}`);
    const file = path.join(root, name), stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || await contentHashFile(file) !== entry.sha256) throw new Error(`Managed media hash mismatch: ${tool}`);
    await assertArchitecture(file);
  }
  for (const tool of names) {
    const entry = manifest.binaries[tool];
    const result = await execute(path.join(root, entry.file), ["-version"], { windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 });
    if ((result.stdout || result.stderr).split(/\r?\n/, 1)[0]?.trim() !== entry.version) throw new Error(`Managed media version mismatch: ${tool}`);
  }
  return manifest;
}

/** Existing explicit paths remain accepted only when they identify the same managed pair. */
export function createManagedFfmpegContext(env: NodeJS.ProcessEnv = process.env): FfmpegContext {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const root = managedMediaRoot(env);
  const ffmpegPath = env.NEXUS_FFMPEG_PATH ?? path.join(root, "ffmpeg" + suffix);
  const ffprobePath = env.NEXUS_FFPROBE_PATH ?? path.join(root, "ffprobe" + suffix);
  return {
    ffmpegPath, ffprobePath,
    verifyResources: async () => {
      if (!path.isAbsolute(ffmpegPath) || !path.isAbsolute(ffprobePath) || path.dirname(ffmpegPath) !== path.dirname(ffprobePath) || path.basename(ffmpegPath) !== "ffmpeg" + suffix || path.basename(ffprobePath) !== "ffprobe" + suffix) throw new Error("Managed media requires absolute paths to a matching ffmpeg/ffprobe pair");
      await verifyManagedMediaResources(path.dirname(ffmpegPath));
    },
  };
}
