/**
 * Optional local TripoSplat generate. The media runtime's
 * `diffusion.splat.generate` method runs the vendored official inference
 * code against the catalog-pinned weights the installer placed under the
 * models root. This module does not download weights, does not spawn a
 * process of its own and does not call a remote splat service.
 */

import fs from "node:fs";
import path from "node:path";
import { MAX_GAUSSIANS, isRemoteSplatLocation } from "../../../../core/image/GaussianSplat.js";

export const TRIPOSPLAT_MODEL_ID = "triposplat";
export const SPLAT_GENERATE_METHOD = "diffusion.splat.generate";

/** The files the official pipeline reads, as pinned in core/registry/catalog.json. */
export const TRIPOSPLAT_FILES: readonly string[] = [
  "background_removal/birefnet.safetensors",
  "clip_vision/dino_v3_vit_h.safetensors",
  "diffusion_models/triposplat_fp16.safetensors",
  "vae/flux2-vae.safetensors",
  "vae/triposplat_vae_decoder_fp16.safetensors",
];

export class TripoSplatUnavailable extends Error {
  readonly code = "unavailable";

  constructor(message: string) {
    super(message);
    this.name = "TripoSplatUnavailable";
  }
}

/** The media runtime surface this adapter needs (JSON-RPC call). */
export interface SplatRuntime {
  call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
}

interface SplatGenerateReply {
  readonly ok: boolean;
  readonly message?: string;
  readonly backend?: string;
  readonly codeRevision?: string;
  readonly weightsRevision?: string;
}

export interface TripoSplatResult {
  readonly bytes: Uint8Array;
  readonly backend: string;
  readonly backendVersion: string;
}

/** The installer's weights folder when every pinned file is present, else null. */
export function resolveTripoSplatWeights(modelsRoot: string): string | null {
  const weightsRoot = path.resolve(modelsRoot, "weights");
  const dir = path.resolve(weightsRoot, TRIPOSPLAT_MODEL_ID);
  const relative = path.relative(weightsRoot, dir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return TRIPOSPLAT_FILES.every((file) => fs.existsSync(path.join(dir, ...file.split("/")))) ? dir : null;
}

export async function runTripoSplatAdapter(input: {
  readonly modelsRoot: string;
  readonly sourcePngPath: string;
  readonly stagingDir: string;
  readonly jobId: string;
  readonly runtime: SplatRuntime;
  readonly seed?: number;
  readonly signal: AbortSignal;
}): Promise<TripoSplatResult> {
  if (input.signal.aborted) {
    throw new TripoSplatUnavailable("Splat generate was cancelled.");
  }
  if (!resolveTripoSplatWeights(input.modelsRoot)) {
    throw new TripoSplatUnavailable("TripoSplat weights are not installed. Generate did not start.");
  }
  if (isRemoteSplatLocation(input.sourcePngPath)) {
    throw new TripoSplatUnavailable("Splat generate accepts only a local source image.");
  }
  const seed = Number.isFinite(input.seed) ? Math.trunc(input.seed as number) : 0;
  fs.mkdirSync(input.stagingDir, { recursive: true });
  const outputPath = path.join(input.stagingDir, "backend.splat");
  const cancel = (): void => {
    void input.runtime.call("job.cancel", { jobId: input.jobId }).catch(() => undefined);
  };
  input.signal.addEventListener("abort", cancel, { once: true });
  try {
    const reply = await input.runtime.call<SplatGenerateReply>(SPLAT_GENERATE_METHOD, {
      jobId: input.jobId,
      sourcePath: path.resolve(input.sourcePngPath),
      outputPath,
      seed,
      numGaussians: MAX_GAUSSIANS,
    });
    if (input.signal.aborted) {
      throw new TripoSplatUnavailable("Splat generate was cancelled.");
    }
    if (!reply?.ok) {
      throw new TripoSplatUnavailable(reply?.message ?? "TripoSplat exited without a splat.");
    }
    const bytes = new Uint8Array(fs.readFileSync(outputPath));
    return {
      bytes,
      backend: reply.backend ?? TRIPOSPLAT_MODEL_ID,
      backendVersion: `code ${reply.codeRevision ?? "unknown"}; weights ${reply.weightsRevision ?? "unknown"}`,
    };
  } finally {
    input.signal.removeEventListener("abort", cancel);
    fs.rmSync(outputPath, { force: true });
  }
}
