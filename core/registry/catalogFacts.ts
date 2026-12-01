export interface CatalogTaskFacts {
  readonly type?: unknown;
  readonly task?: unknown;
  readonly agentic?: unknown;
}

export type ModelTaskTab = "embeddings" | "document" | "chat" | "agentic" | "image" | "video" | "audio";

function taskTab(value: unknown): ModelTaskTab | null {
  if (value === "embed") return "embeddings";
  if (value === "chat" || value === "agentic" || value === "image" || value === "video" || value === "audio" || value === "document") return value;
  return null;
}

/** Catalog types and installer tab keys are accepted as explicit aliases. */
export function modelTaskTabs(model: CatalogTaskFacts): readonly ModelTaskTab[] {
  const primary = taskTab(model.task) ?? (model.type === "llm" ? "chat" : taskTab(model.type));
  if (!primary) return [];
  return primary === "chat" && model.agentic === true ? ["chat", "agentic"] : [primary];
}

/** Invalid capability values never become a positive Agentic assertion. */
export function agenticPillValue(model: CatalogTaskFacts): boolean | null {
  const tabs = modelTaskTabs(model);
  const text = tabs.includes("chat") || tabs.includes("agentic");
  if (!text || (model.agentic !== undefined && model.agentic !== null && typeof model.agentic !== "boolean")) return null;
  return model.agentic === true;
}
