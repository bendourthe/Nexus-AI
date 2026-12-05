/**
 * v2.1 DF-17 -- production GGUF import via `ollama create`.
 *
 * Tests inject a fake OllamaImportPort. Vitest never spawns ollama.
 */

import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, unlinkSync, rmdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { OllamaImportPort } from "../../../../core/tuning/orchestrator.js";
import { assertTuningGguf } from "../../../../core/tuning/gguf.js";

/** 60 s plus 1 s per 25 MB of GGUF. */
export function importTimeoutMs(bytes: number): number {
  return 60000 + Math.floor(Math.max(0, bytes) / 25_000_000) * 1000;
}

export function createOllamaCreatePort(
  spawnFn: typeof spawn = spawn,
  fetchFn: typeof fetch = fetch,
): OllamaImportPort {
  return {
    async removeImported(name) {
      if (!/^nexus-ft-[0-9a-f-]{36}$/.test(name)) throw new Error("tuning-cleanup-model-not-owned");
      const result = await fetchFn("http://127.0.0.1:11434/api/delete", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(10000) });
      if (!result.ok && result.status !== 404) throw new Error(`tuning-cleanup-http-${result.status}`);
    },
    async importGguf(ggufPath: string, name: string, signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted();
      assertTuningGguf(ggufPath);
      if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(name)) throw new Error("tuning-import-name-invalid");
      const dir = mkdtempSync(path.join(tmpdir(), "nexus-ollama-import-"));
      const modelfile = path.join(dir, "Modelfile");
      try {
        writeFileSync(modelfile, `FROM ${JSON.stringify(path.resolve(ggufPath))}\n`, "utf8");
        await new Promise<void>((resolve, reject) => {
        const child = spawnFn("ollama", ["create", name, "-f", modelfile], {
          stdio: "ignore",
          windowsHide: true,
          env: { ...process.env, OLLAMA_HOST: "127.0.0.1:11434" },
        });
        let failure: Error | undefined;
        const stop = (message: string) => { failure = new Error(message); child.kill(); };
        const abort = () => stop("cancelled");
        // `ollama create` hashes and copies the whole GGUF, so the limit grows
        // with its size (an f16 2.6B export is about 5.4 GB).
        const timer = setTimeout(() => stop("tuning-import-timeout"), importTimeoutMs(statSync(ggufPath).size));
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        child.once("error", (error) => { cleanup(); reject(error); });
        child.once("close", (code) => {
          cleanup();
          if (failure) { reject(failure); return; }
          if (code === 0) resolve();
          else reject(new Error(`ollama create exited ${code ?? "null"}`));
        });
      });
      } finally {
        unlinkSync(modelfile);
        rmdirSync(dir);
      }
    },
  };
}
