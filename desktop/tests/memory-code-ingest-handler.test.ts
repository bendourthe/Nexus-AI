// @vitest-environment node
// The sidecar runs in Node; jsdom's separate realm breaks the ONNX embedder's
// Float32Array check, which is a test-environment artifact.
/**
 * v2.17.0 T048 (DF-245) -- the production sidecar entry point
 * (`memory.code.ingest`) routes every workspace file through
 * HybridRetriever.ingestFile into the requested tier's index folder.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HybridRetriever } from "../../core/memory/HybridRetriever";
import { handlers } from "../sidecar/src/handlers";

const HOME_KEY = process.platform === "win32" ? "USERPROFILE" : "HOME";
let prevHome: string | undefined;
let home: string;
let ws: string;

beforeEach(() => {
  prevHome = process.env[HOME_KEY];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ingest-home-")));
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ingest-ws-")));
  process.env[HOME_KEY] = home;
  fs.mkdirSync(path.join(ws, "src"));
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "export function alpha(): number {\n  return 1;\n}\n");
  fs.writeFileSync(path.join(ws, "src", "b.py"), "def beta():\n    return 2\n");
  fs.writeFileSync(path.join(ws, ".gitignore"), "skip/\n");
  fs.mkdirSync(path.join(ws, "skip"));
  fs.writeFileSync(path.join(ws, "skip", "c.ts"), "export const c = 3;\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

const call = (params: unknown) =>
  (handlers as Record<string, (p: unknown, c: unknown) => Promise<unknown>>)["memory.code.ingest"]!(params, { workspacePath: ws } as never) as Promise<{
    indexDir: string;
    report: { filesIngested: number; astChunks: number; indexedChunks: number; tier: string };
  }>;

describe("memory.code.ingest", () => {
  it.each(["standard", "pruned"] as const)("routes each file through ingestFile into the %s index", async (tier) => {
    const spy = vi.spyOn(HybridRetriever.prototype, "ingestFile");
    const result = await call({ tier });
    expect(result.report.tier).toBe(tier);
    expect(result.report.filesIngested).toBe(2);
    expect(result.report.astChunks).toBeGreaterThanOrEqual(2);
    const paths = spy.mock.calls.map(([input]) => input.filePath).sort();
    expect(paths).toEqual(["src/a.ts", "src/b.py"]);
    expect(result.indexDir.startsWith(path.join(home, ".nexus", "memory", "code"))).toBe(true);
    expect(fs.existsSync(path.join(result.indexDir, "chunks.json"))).toBe(true);
    expect(fs.existsSync(path.join(result.indexDir, tier === "pruned" ? "pruned.idx" : "dense.idx"))).toBe(true);
  }, 60_000);

  it("refuses a missing workspace", async () => {
    await expect(call({ workspacePath: path.join(ws, "nope"), tier: "standard" })).rejects.toThrow(/workspace not found/);
  });
});
