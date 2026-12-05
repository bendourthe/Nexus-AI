import { describe, expect, it } from "vitest";
import catalogJson from "../../core/registry/catalog.json";
import modelDefinitions from "../../core/registry/models.json";
import { ModelCatalog } from "../../core/registry/ModelCatalog.js";
import type { CatalogFile } from "../../core/registry/catalog.js";
import {
  MODEL_ALIAS_RECORDS,
  buildAliasTable,
  lookupAlias,
  toSidecarRuntime,
} from "../../core/registry/modelAliases.js";
import {
  parseAgentToolCalls,
  toolCallSyntax,
  toolFormatForModel,
} from "../../modules/coding/llm/parseAgentToolCalls.js";
import { SIDECAR_MODELS, lookupModel } from "../../desktop/sidecar/src/coding/models.js";
import { FRONTEND_MODELS } from "../../desktop/src/modules/coding/models.js";

// Intentional compatibility exceptions, not additional installer admissions.
const BINDING_ONLY = [
  "deepseek-coder:6.7b", "hermes3:70b", "hermes3:8b", "llama3.1:8b",
  "llama3.2:3b", "llama3.3:70b", "qwen2.5-coder:7b", "qwen2.5:7b",
].sort();
const CATALOG_ONLY = [
  "gemma-4-12b-it-gguf", "gemma4:26b", "gemma4:31b", "gemma4:e2b", "inkling-small",
].sort();
const catalog = catalogJson as CatalogFile;
const llms = catalog.models.filter(model => model.type === "llm");
const installedIds = new Set(catalog.models.map(model => model.id));

describe("cross-registry binding contract (T014)", () => {
  it("keeps unknown catalog families deliberately unbound instead of guessing a tool grammar", () => {
    const inkling = lookupAlias("inkling-small");
    expect(inkling?.coding).toBeNull();
    expect(inkling && toSidecarRuntime(inkling)?.codingAvailable).toBe(false);
    expect(toolFormatForModel("inkling-small")).toBe("none");
    expect(parseAgentToolCalls('{"name":"write_file","parameters":{"path":"bad.txt"}}', toolFormatForModel("inkling-small")).hasAny).toBe(false);
    const future = buildAliasTable({ models: [{ ...llms[0]!, id: "future-unbound", name: "future-unbound", family: "unqualified-family", source: { protocol: "ollama", url: "ollama://future-unbound:1" } }] }, []);
    expect(toSidecarRuntime(future.records[0]!)?.toolFormat).toBe("none");
  });

  it("accounts for both complete sets and every intentional exception", () => {
    const compatibility = MODEL_ALIAS_RECORDS.filter(record => record.coding && !installedIds.has(record.catalogId)).map(record => record.codingId).sort();
    const unbound = llms.filter(model => !lookupAlias(model.id)?.coding).map(model => model.id).sort();
    expect(compatibility).toEqual(BINDING_ONLY);
    expect(unbound).toEqual(CATALOG_ONLY);
    const intersection = llms.filter(model => lookupAlias(model.id)?.coding);
    expect(intersection).toHaveLength(llms.length - CATALOG_ONLY.length);
    expect(new Set(intersection.map(model => lookupAlias(model.id)?.codingId)).size).toBe(ModelCatalog.listLlm().length - BINDING_ONLY.length);
    expect(new Set(ModelCatalog.listLlm().map(model => model.id)).size).toBe(ModelCatalog.listLlm().length);
  });

  it("keeps all binding metadata in exact parity with models.json and both production projections", () => {
    expect(ModelCatalog.listLlm()).toEqual(modelDefinitions.llm);
    expect(SIDECAR_MODELS.map(model => model.id)).toEqual(ModelCatalog.listLlm().map(model => model.id));
    expect(FRONTEND_MODELS).toEqual(ModelCatalog.listLlm().map(({ id, displayName, family }) => ({ id, displayName, family })));
    for (const binding of ModelCatalog.listLlm()) {
      const resolved = lookupModel(binding.id);
      expect(resolved, binding.id).toMatchObject({ displayName: binding.displayName, family: binding.family, promptFormat: binding.promptFormat, toolFormat: binding.toolFormat, codingAvailable: true });
      expect(resolved?.reasoningOpensInPrompt, binding.id).toBe(binding.reasoningOpensInPrompt);
    }
  });

  it.each(llms)("resolves every alias and actual parser for $id", model => {
    const record = lookupAlias(model.id);
    expect(record, model.id).toBeDefined();
    expect(record?.catalogId).toBe(model.id);
    const runtime = record && toSidecarRuntime(record);
    expect(runtime, model.id).toBeDefined();
    const sidecar = lookupModel(model.id);
    expect(sidecar?.id).toBe(record?.runtimeId);
    expect(sidecar?.toolFormat).toBe(runtime?.toolFormat);
    expect(sidecar?.codingAvailable).toBe(Boolean(record?.coding));
    for (const alias of record!.aliases) {
      // Shared runtime tags select their first catalog sibling by design.
      expect(lookupAlias(alias)?.runtimeId, alias).toBe(record!.runtimeId);
      expect(toolFormatForModel(alias), alias).toBe(runtime!.toolFormat);
    }
    const codec = toolFormatForModel(model.id);
    const parsed = parseAgentToolCalls(toolCallSyntax(codec).example, codec);
    expect(parsed.hasAny).toBe(codec !== "none");
    if (codec !== "none") {
      expect(parsed.results).toHaveLength(1);
      const call = parsed.results[0];
      expect(call?.ok).toBe(true);
      if (call?.ok) expect(call.call).toMatchObject({ tool: "read_file", parameters: { path: "src/index.ts" } });
    }
    if (model.agentic === false || model.family === "inkling") expect(codec).toBe("none");
    if (record?.coding) expect(codec).toBe(record.coding.toolFormat);
  });

  it("never exposes a non-LLM entry as a coding runtime", () => {
    for (const model of catalog.models.filter(model => model.type !== "llm")) {
      const record = lookupAlias(model.id);
      expect(record).toBeDefined();
      expect(record && toSidecarRuntime(record), model.id).toBeUndefined();
      expect(lookupModel(model.id), model.id).toBeUndefined();
    }
  });
});
