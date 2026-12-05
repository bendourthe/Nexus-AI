import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as path from "node:path";
import { ModelStorage } from "../../../../core/registry/ModelStorage.js";
import type { ModelSpec } from "../../../../core/registry/catalog.js";
import type { ImportedModelRegistrar } from "../../../../core/tuning/orchestrator.js";
import { nexusHome } from "../../../../core/storage/paths.js";
import { readRuntimeConfig, runtimeConfigPath } from "../runtimeConfig.js";

export function trainedModelRegistrar(models: () => Promise<readonly ModelSpec[]>, homeDirFn?: () => string): ImportedModelRegistrar {
  return async (job, trained, modelId, evalDelta, signal) => {
    signal.throwIfAborted();
    if (!trained.exportPath || !/^nexus-ft-[0-9a-f-]{36}$/.test(modelId)) throw new Error("tuning-registration-invalid");
    const parent = (await models()).find((model) => model.id === job.baseModelId && model.type === "llm");
    if (!parent) throw new Error("tuning-registration-parent-missing");
    const hash = createHash("sha256");
    const source = createReadStream(trained.exportPath, { signal });
    let sizeBytes = 0;
    for await (const chunk of source) { hash.update(chunk as Buffer); sizeBytes += (chunk as Buffer).length; }
    signal.throwIfAborted();
    const root = homeDirFn ? path.join(nexusHome(homeDirFn), "models") : process.env.NEXUS_MODELS_ROOT ?? readRuntimeConfig(runtimeConfigPath())?.modelsRoot ?? path.join(nexusHome(), "models");
    const storage = new ModelStorage(root);
    await storage.ensureLayout();
    try {
      await storage.linkManifest("local-trained", modelId, "latest", {
      schemaVersion: 1, id: modelId, family: "local-trained", name: modelId, tag: "latest", type: "llm", runtime: "ollama",
      displayName: `${parent.displayName} (trained locally)`, license: parent.license, sizeBytes,
      blobs: [{ role: "weights", sha256: hash.digest("hex"), sizeBytes }], source: { protocol: "ollama", url: `ollama://${modelId}` },
      tags: ["local-trained", `base:${job.baseModelId}`, `dataset:${job.datasetId}`, `job:${job.id}`, `eval-delta:${evalDelta}`],
      createdAt: new Date().toISOString(),
      });
      signal.throwIfAborted();
    } catch (error) {
      await storage.unlinkManifest("local-trained", modelId, "latest");
      throw error;
    }
  };
}
