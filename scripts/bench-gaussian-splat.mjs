/**
 * Gaussian splat benchmark.
 * Default mode uses a deterministic one-row splat so CI does not need CUDA.
 * `--real --source <png> [--python <media venv python>]` runs the product
 * `diffusion.splat.generate` handler (TripoSplat on the installed weights)
 * and validates the splat it wrote. A refusal is reported as a failure, never
 * as a measurement.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const real = process.argv.includes("--real");
const root = mkdtempSync(path.join(tmpdir(), "nexus-splat-bench-"));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** Structural checks on real `.splat` bytes (32-byte antimatter rows). */
function validateSplat(bytes) {
  if (bytes.byteLength === 0 || bytes.byteLength % 32 !== 0) return { pass: false, reason: "not whole 32-byte rows" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / 32;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  let opaque = 0;
  for (let i = 0; i < count; i += 1) {
    for (let k = 0; k < 3; k += 1) {
      const p = view.getFloat32(i * 32 + k * 4, true);
      const s = view.getFloat32(i * 32 + 12 + k * 4, true);
      if (!Number.isFinite(p) || !(s > 0)) return { pass: false, reason: `row ${i} has a non-finite position or non-positive scale` };
      lo[k] = Math.min(lo[k], p);
      hi[k] = Math.max(hi[k], p);
    }
    if (bytes[i * 32 + 27] >= 128) opaque += 1;
  }
  const extent = hi.map((h, k) => Number((h - lo[k]).toFixed(4)));
  const pass = extent.every((e) => e > 0.05) && opaque / count > 0.1;
  return { pass, count, extent, opaqueShare: Number((opaque / count).toFixed(4)), reason: pass ? null : "degenerate cloud" };
}

function runReal() {
  const source = argValue("--source");
  const python = argValue("--python") ?? process.env.NEXUS_DIFFUSION_PYTHON;
  if (!source || !python) {
    return { failure: "missing --source or --python (or NEXUS_DIFFUSION_PYTHON)" };
  }
  const outputPath = path.join(root, "bench.splat");
  const payload = { jobId: `bench-${process.pid}`, sourcePath: path.resolve(source), outputPath, seed: 0, numGaussians: 262144 };
  const started = performance.now();
  const child = spawnSync(python, ["-m", "runtimes.diffusion.pipelines.splat_triposplat", JSON.stringify(payload)], {
    cwd: repo,
    env: { ...process.env, PYTHONPATH: repo },
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  const wallMs = Math.round(performance.now() - started);
  let reply;
  try {
    reply = JSON.parse(child.stdout.trim().split("\n").pop() ?? "");
  } catch {
    return { wallMs, failure: `runtime exited ${child.status} without a result` };
  }
  if (!reply.ok) return { wallMs, failure: reply.message ?? reply.error };
  const validation = validateSplat(new Uint8Array(readFileSync(outputPath)));
  return {
    wallMs,
    loadMs: reply.loadMs,
    generateMs: reply.generateMs,
    peakVramBytes: reply.peakVramBytes,
    gaussianCount: reply.gaussians,
    outputBytes: reply.outputBytes,
    backend: reply.backend,
    codeRevision: reply.codeRevision,
    weightsRevision: reply.weightsRevision,
    validation,
    failure: validation.pass ? null : validation.reason,
  };
}

function stubSplat() {
  const bytes = Buffer.alloc(32);
  bytes.writeFloatLE(0, 0);
  bytes.writeFloatLE(0, 4);
  bytes.writeFloatLE(0, 8);
  bytes.writeFloatLE(0.1, 12);
  bytes.writeFloatLE(0.1, 16);
  bytes.writeFloatLE(0.1, 20);
  bytes.set([180, 90, 40, 255], 24);
  bytes.set([0, 0, 0, 255], 28);
  return bytes;
}

function report(row) {
  process.stdout.write(`${JSON.stringify(row)}\n`);
}

try {
  const source = path.join(root, "still.png");
  writeFileSync(source, Buffer.from("object-centric-still"));
  if (readFileSync(source).byteLength === 0) {
    throw new Error("fixture is empty");
  }
  if (real) {
    report({ mode: "real", platform: process.platform, peakRamBytes: "not observed", ...runReal() });
  } else {
    const started = performance.now();
    const bytes = stubSplat();
    const count = bytes.byteLength / 32;
    const wallMs = Math.round(performance.now() - started);
    report({
      mode: "fake",
      platform: process.platform,
      wallMs,
      peakRamBytes: "not observed",
      peakVramBytes: "not observed",
      gaussianCount: count,
      outputBytes: bytes.byteLength,
      validation: count === 1 ? "pass" : "fail",
      failure: null,
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
