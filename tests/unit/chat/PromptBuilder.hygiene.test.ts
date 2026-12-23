import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PromptBuilder } from "../../../modules/coding/chat/PromptBuilder.js";
import { TOOL_CATALOG } from "../../../modules/coding/tools/ToolCatalog.js";
import type { PromptContext } from "../../../modules/coding/chat/PromptBuilder.types.js";

it("puts one short session hygiene section after the tool catalog only for the main agent", () => {
  const expected = readFileSync(new URL("../../snapshots/session-hygiene.txt", import.meta.url), "utf8")
    .replaceAll("\r\n", "\n").trim();
  const context: PromptContext = {
    modelName: "gemma4:e4b", maxTokens: 131072, planModeActive: false,
    thinkingMode: false, enabledTools: [...TOOL_CATALOG], promptStyle: "concise",
  };
  const builder = new PromptBuilder();
  const prompt = builder.buildSync(context);
  const start = prompt.indexOf("## Session hygiene");
  expect(prompt.indexOf("read_file")).toBeGreaterThanOrEqual(0);
  expect(start).toBeGreaterThan(prompt.indexOf("read_file"));
  expect(prompt.match(/## Session hygiene/g)).toHaveLength(1);
  expect(prompt.slice(start).split(/\n\n(?=\S)/).slice(0, 2).join("\n\n").trim()).toEqual(expected);
  expect(expected.split(/\s+/).length).toBeLessThanOrEqual(100);
  expect(builder.buildSync({ ...context, isSubAgent: true })).not.toContain("## Session hygiene");
});
