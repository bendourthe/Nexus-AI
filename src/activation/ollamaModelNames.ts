/**
 * v2.17.0 T118: the model names the configured Ollama runtime serves, read through the
 * vendor-neutral LLM port, so the owned agentic picker can see Ollama-served models.
 */

import { createHeadlessOllamaClient } from "../../modules/coding/llm/headlessOllamaClient.js";
import { getSettings } from "../../modules/coding/config/settings.js";

export async function ollamaModelNames(): Promise<readonly string[]> {
  const client = createHeadlessOllamaClient({ baseUrl: getSettings().ollamaUrl });
  return (await client.listModels()).map((model) => model.name);
}
