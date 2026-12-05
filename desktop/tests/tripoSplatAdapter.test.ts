import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stubSplatBytes } from "../../core/image/SplatGenerate";
import {
  SPLAT_GENERATE_METHOD,
  TRIPOSPLAT_FILES,
  resolveTripoSplatWeights,
  runTripoSplatAdapter,
  type SplatRuntime,
} from "../sidecar/src/image/TripoSplatAdapter";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function modelsRoot(files: readonly string[] = TRIPOSPLAT_FILES): string {
  const root = tempRoot("nexus-tripo-");
  for (const file of files) {
    const target = path.join(root, "weights", "triposplat", ...file.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "weights");
  }
  return root;
}

/** A media runtime that writes `bytes` to the requested output path. */
function runtimeWriting(
  bytes: Uint8Array | null,
  calls: { method: string; params: Record<string, unknown> }[],
  reply: Record<string, unknown> = {},
): SplatRuntime {
  return {
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ method, params });
      if (method === SPLAT_GENERATE_METHOD && bytes) writeFileSync(String(params.outputPath), bytes);
      return { ok: bytes !== null, backend: "triposplat", codeRevision: "c0de", weightsRevision: "5eed", ...reply } as T;
    },
  };
}

describe("TripoSplatAdapter", () => {
  it("refuses when any pinned weight file is missing and never calls the runtime", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const partial = modelsRoot(TRIPOSPLAT_FILES.slice(1));
    expect(resolveTripoSplatWeights(partial)).toBeNull();
    await expect(
      runTripoSplatAdapter({
        modelsRoot: partial,
        sourcePngPath: "C:/shots/still.png",
        stagingDir: tempRoot("nexus-tripo-stage-"),
        jobId: "job-1",
        runtime: runtimeWriting(stubSplatBytes(), calls),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(calls).toEqual([]);
  });

  it("asks the media runtime with local paths only and returns the bytes with their provenance", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const stagingDir = tempRoot("nexus-tripo-stage-");
    const result = await runTripoSplatAdapter({
      modelsRoot: modelsRoot(),
      sourcePngPath: "C:/shots/still.png",
      stagingDir,
      jobId: "job-2",
      runtime: runtimeWriting(stubSplatBytes(), calls),
      seed: 3,
      signal: new AbortController().signal,
    });
    expect(result.bytes.byteLength).toBe(32);
    expect(result.backend).toBe("triposplat");
    expect(result.backendVersion).toBe("code c0de; weights 5eed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe(SPLAT_GENERATE_METHOD);
    expect(calls[0]?.params).toMatchObject({ jobId: "job-2", seed: 3, numGaussians: 262144 });
    expect(JSON.stringify(calls[0]?.params)).not.toMatch(/https?:|ftp:/i);
    expect(existsSync(String(calls[0]?.params.outputPath))).toBe(false);
  });

  it("rejects a remote source and surfaces a runtime refusal as unavailable", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const base = {
      modelsRoot: modelsRoot(),
      stagingDir: tempRoot("nexus-tripo-stage-"),
      jobId: "job-3",
      signal: new AbortController().signal,
    };
    await expect(
      runTripoSplatAdapter({ ...base, sourcePngPath: "https://3daistudio.com/a.png", runtime: runtimeWriting(stubSplatBytes(), calls) }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(calls).toEqual([]);
    await expect(
      runTripoSplatAdapter({
        ...base,
        sourcePngPath: "C:/shots/still.png",
        runtime: runtimeWriting(null, calls, { message: "splat runtime is not ready: weights-mismatch: vae" }),
      }),
    ).rejects.toThrow(/weights-mismatch/);
  });

  it("forwards an abort to the runtime as job.cancel and keeps no staged file", async () => {
    const controller = new AbortController();
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const runtime: SplatRuntime = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === SPLAT_GENERATE_METHOD) {
          writeFileSync(String(params.outputPath), stubSplatBytes());
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { ok: false, message: "job job-4 was cancelled" } as T;
        }
        return { ok: true } as T;
      },
    };
    const stagingDir = tempRoot("nexus-tripo-stage-");
    await expect(
      runTripoSplatAdapter({
        modelsRoot: modelsRoot(),
        sourcePngPath: "C:/shots/still.png",
        stagingDir,
        jobId: "job-4",
        runtime,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(calls.map((c) => c.method)).toEqual([SPLAT_GENERATE_METHOD, "job.cancel"]);
    expect(calls[1]?.params).toEqual({ jobId: "job-4" });
    expect(existsSync(path.join(stagingDir, "backend.splat"))).toBe(false);
  });
});
