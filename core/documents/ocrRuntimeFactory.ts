// v1.16.0 Phase 3 (adoption item A5) -- OCR runtime selection for the sidecar.
//
// Mirrors `diffusion/runtimeFactory.ts`. Production spawns the real Python
// runtime (`python -m runtimes.ocr.main`); tests and hosts without a Python
// environment set `NEXUS_OCR_INMEMORY=1` to exercise the IPC contract with no
// interpreter, no model weights, and no GPU.
//
// Env knobs:
//   NEXUS_OCR_INMEMORY -> force the in-memory mock (tests / dev)
//   NEXUS_OCR_PYTHON   -> python executable (default: the managed interpreter)
//   NEXUS_OCR_CWD      -> cwd from which `runtimes.ocr.main` is importable
//
// v2.17.0 T093 (WN-11): without the env knobs, both parse_document hosts (the
// sidecar and the VS Code extension) use the interpreter and runtimes root the
// installer recorded in ~/.nexus/runtime.json, the managed environment that
// carries the pinned OCR packages. A bare `python` is the last resort only.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  ChildProcessOcrRuntime,
  InMemoryOcrRuntime,
  type OcrRuntimeClient,
} from "./OcrRuntimeClient.js";
import { OcrParseManager } from "./OcrParseManager.js";

/** The installer-provisioned interpreter and runtimes root, when recorded. */
export interface ManagedPythonRuntime {
  readonly python?: string;
  readonly cwd?: string;
}

/** Tolerant read of ~/.nexus/runtime.json: empty when absent or malformed. */
export function readManagedPythonRuntime(home: string = homedir()): ManagedPythonRuntime {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, ".nexus", "runtime.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as { diffusionPython?: unknown; diffusionCwd?: unknown };
    const text = (value: unknown): string | undefined =>
      typeof value === "string" && value.length > 0 ? value : undefined;
    const python = text(record.diffusionPython);
    const cwd = text(record.diffusionCwd);
    return { ...(python ? { python } : {}), ...(cwd ? { cwd } : {}) };
  } catch {
    return {};
  }
}

export interface OcrRuntimeFactoryOptions {
  /** Injectable spawn (tests). Forwarded to ChildProcessOcrRuntime. */
  readonly spawnFn?: typeof spawn;
  /** Test seam; production reads ~/.nexus/runtime.json. */
  readonly managedRuntime?: ManagedPythonRuntime;
}

export function createOcrRuntime(
  env: NodeJS.ProcessEnv = process.env,
  options: OcrRuntimeFactoryOptions = {},
): OcrRuntimeClient {
  if (env["NEXUS_OCR_INMEMORY"]) {
    return new InMemoryOcrRuntime();
  }
  const managed = env["NEXUS_OCR_PYTHON"] ? {} : (options.managedRuntime ?? readManagedPythonRuntime());
  const cwd = env["NEXUS_OCR_CWD"] || managed.cwd;
  return new ChildProcessOcrRuntime({
    command: env["NEXUS_OCR_PYTHON"] || managed.python || "python",
    ...(cwd ? { cwd } : {}),
    env,
    ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
  });
}

/** The client + job manager pair the `ocr.*` handlers consume. */
export interface OcrRuntime {
  readonly client: OcrRuntimeClient;
  readonly parser: OcrParseManager;
}

export function createOcrRuntimeBundle(
  env: NodeJS.ProcessEnv = process.env,
  options: OcrRuntimeFactoryOptions = {},
): OcrRuntime {
  const client = createOcrRuntime(env, options);
  return { client, parser: new OcrParseManager(client) };
}
