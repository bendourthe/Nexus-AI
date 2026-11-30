// v2.17.0 T138 (DF-291): the agent is always "Nexus", whichever model runs it.
import { describe, expect, it } from "vitest";

import { NEXUS_IDENTITY, PromptBuilder } from "../../../modules/coding/chat/PromptBuilder.js";
import { TOOL_CATALOG } from "../../../modules/coding/tools/ToolCatalog.js";

describe("PromptBuilder identity", () => {
  it.each(["concise", "detailed", "beginner"] as const)("names the agent Nexus in the %s style, for any model", (promptStyle) => {
    for (const modelName of ["gemma4:12b", "qwen3:8b", "llama3.1:8b"]) {
      const prompt = new PromptBuilder().buildSync({
        modelName,
        maxTokens: 131_072,
        planModeActive: false,
        thinkingMode: false,
        enabledTools: [...TOOL_CATALOG],
        promptStyle,
      });
      expect(prompt.startsWith(NEXUS_IDENTITY)).toBe(true);
      // "Gemma Code" and "Nexus Code" appear only in the instruction never to use them.
      expect(prompt.replace(NEXUS_IDENTITY, "")).not.toMatch(/Gemma Code|Nexus Code|You are Gemma/);
    }
  });
});
