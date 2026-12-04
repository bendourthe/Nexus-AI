import type { OllamaChatLike } from "../../../../core/memory/ContradictionResolver.js";
import { foldModelId } from "../../../../core/registry/modelAliases.js";
import { allocateRequestBudget, responseIntegrityError } from "../../../../modules/coding/runtime/outputBudget.js";
import { resolveHeadlessOllamaUrl, createHeadlessOllamaClient } from "../../../../modules/coding/llm/headlessOllamaClient.js";
import type { LLMClient, LLMStreamChunk } from "../../../../modules/coding/llm/types.js";
import { loadSnapshot } from "../models/selectionSnapshot.js";
import { requireModel } from "../coding/models.js";

/** Bounded plain-text adjudication over the existing vendor-neutral local port. */
export function createMemoryAdjudicator(options: {
  readonly model: string;
  readonly llm: LLMClient;
  readonly signal?: AbortSignal;
  readonly enabled: () => boolean;
  readonly maxCalls?: number;
  readonly purpose?: "compression";
}): OllamaChatLike {
  let calls = 0;
  const ceiling = options.purpose === "compression" ? 32 : 8;
  const maxCalls = options.maxCalls ?? ceiling;
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > ceiling) throw new Error("Memory adjudication call budget is invalid");
  return {
    model: options.model,
    get invocationCount() { return calls; },
    async chat(prompt) {
      if (!options.enabled() || options.signal?.aborted) throw new Error("Memory consolidation is disabled or cancelled");
      if (calls >= maxCalls) throw new Error("Memory adjudication call budget exhausted");
      if (prompt.length > 32_768) throw new Error("Memory adjudication exceeds its input bound; shorten the candidate records");
      if (!options.llm.inspectContextWindow) throw new Error("Local model context metadata is unavailable for memory adjudication");
      const context = await options.llm.inspectContextWindow(options.model, options.signal);
      if (foldModelId(context.model) !== foldModelId(options.model) || !Number.isSafeInteger(context.maximumContextTokens) || context.maximumContextTokens < 1 ||
        [context.loadedContextTokens, context.configuredContextTokens].some(value => value !== null && (!Number.isSafeInteger(value) || value < 1 || value > context.maximumContextTokens))) {
        throw new Error("Local memory-adjudication context metadata is invalid");
      }
      const contextTokens = context.loadedContextTokens ?? context.configuredContextTokens ?? Math.min(4_096, context.maximumContextTokens);
      const allocation = allocateRequestBudget({ request: { model: options.model, messages: [{ role: "user", content: prompt }], stream: true,
        options: { num_predict: 512, num_ctx: contextTokens, temperature: 0 } }, contextTokens, outputTokens: 512,
        contextSource: context.loadedContextTokens !== null ? "loaded" : context.configuredContextTokens !== null ? "model-configured" : "cold-request",
        serialize: options.llm.serializeRequest?.bind(options.llm) });
      if (!allocation.budget.fits) throw new Error("The complete memory adjudication does not fit the local model context; no inference was started");
      const controller = new AbortController();
      const abort = () => controller.abort();
      options.signal?.addEventListener("abort", abort, { once: true });
      let text = "", final: LLMStreamChunk | undefined;
      const check = () => {
        if (options.signal?.aborted || !options.enabled()) controller.abort();
        if (controller.signal.aborted) throw new Error("Memory consolidation is disabled or cancelled");
      };
      try {
        check(); calls++;
        for await (const chunk of options.llm.streamChat(allocation.request, controller.signal)) {
          check();
          if (final) throw new Error("Memory adjudication returned data after terminal metadata");
          if (chunk.model && foldModelId(chunk.model) !== foldModelId(options.model)) throw new Error("Memory adjudication replied from a different model");
          if (chunk.message.tool_calls?.length) throw new Error("Memory adjudication cannot execute tools");
          text += chunk.message.content;
          if (text.length > 4096) throw new Error("Memory adjudication exceeded its bounded reply");
          if (chunk.done) final = chunk;
        }
        check();
        if (!final || final.done_reason !== "stop") throw new Error("Memory adjudication was incomplete; no resolution was accepted");
        const integrity = responseIntegrityError(allocation, final);
        if (integrity) throw new Error(integrity);
        return text;
      } finally {
        controller.abort(); options.signal?.removeEventListener("abort", abort);
      }
    },
  };
}

/** Uses existing install ownership, without adding a model or a default. */
export async function createOwnedMemoryAdjudicator(options: {
  readonly modelId?: string;
  readonly purpose?: "compression";
  readonly signal?: AbortSignal;
  readonly enabled: () => boolean;
}): Promise<OllamaChatLike> {
  if (!options.enabled() || options.signal?.aborted) throw new Error("Memory consolidation is disabled or cancelled");
  const selection = await loadSnapshot();
  const selected = options.modelId ?? selection?.recommendedByTask.agentic ?? selection?.recommendedByTask.chat;
  if (!selection || !selected || ![...selection.orderedIds, ...selection.downloadedSinceInstall].some(id => foldModelId(id) === foldModelId(selected))) throw new Error("Choose an owned local Agentic or Chat model before enabling memory consolidation");
  if (options.purpose === "compression" && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(resolveHeadlessOllamaUrl()).hostname)) throw new Error("File compression requires the existing loopback local model endpoint");
  const model = requireModel(selected), llm = createHeadlessOllamaClient();
  const installed = await llm.listModels();
  if (!installed.some(candidate => foldModelId(candidate.name) === foldModelId(model.id))) throw new Error("The selected memory-consolidation model is not installed; repair its existing installation");
  return createMemoryAdjudicator({ ...options, model: model.id, llm });
}
