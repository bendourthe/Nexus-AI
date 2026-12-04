/**
 * v2.17.0 T063 (DF-98) -- the coding request budget names what fills it.
 *
 * A real HeadlessAgentSession accounts a real request; the per-category
 * estimates must grow with each input and never exceed the estimated input.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import type { RequestBudgetV1 } from "../../../modules/coding/runtime/outputBudget.js";

const MODEL = "gemma4:e4b";
const llm: LLMClient = {
  async checkHealth() { return true; },
  async listModels() { return []; },
  async *streamChat(_request: LLMChatRequest) {
    yield { message: { role: "assistant", content: "done" }, done: true, prompt_eval_count: 10, eval_count: 1 };
  },
} as LLMClient;

let ws: string;
beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "budget-cat-")); });
afterEach(() => { fs.rmSync(ws, { recursive: true, force: true }); });

async function budgetFor(extra: Record<string, unknown>): Promise<RequestBudgetV1> {
  let budget: RequestBudgetV1 | undefined;
  await new HeadlessAgentSession(llm, []).run({
    task: "Summarize the repository layout.",
    workdir: ws,
    model: MODEL,
    llmOptions: { num_ctx: 32_768 },
    onEvent: (event) => {
      if (event.kind === "requestBudget") budget = event.budget as RequestBudgetV1;
    },
    ...extra,
  });
  if (!budget) throw new Error("no requestBudget event");
  return budget;
}

describe("request budget categories (T063)", () => {
  it("estimates each named input and leaves the rest to the task", async () => {
    const plain = await budgetFor({});
    const policy = "Always answer in plain English. ".repeat(40);
    const skill = "Skill: review diffs carefully and list risks. ".repeat(30);
    const memory = "The user prefers short answers. ".repeat(20);
    const priorMessages = [
      { role: "user", content: "Earlier question about the build. ".repeat(10) },
      { role: "assistant", content: "Earlier answer about the build. ".repeat(10) },
    ];
    const full = await budgetFor({ systemInstructions: policy, skillBody: skill, memoryContext: memory, priorMessages });

    const parts = full.categoryTokens!;
    expect(parts.policy).toBeGreaterThan(plain.categoryTokens!.policy);
    expect(parts.skill).toBeGreaterThan(0);
    expect(parts.memory).toBeGreaterThan(0);
    expect(parts.history).toBeGreaterThan(0);
    expect(parts.task).toBeGreaterThanOrEqual(0);
    const named = parts.policy + parts.skill + parts.memory + parts.history + parts.tools + parts.task;
    expect(named).toBeGreaterThanOrEqual(full.estimatedInputTokens);
    expect(parts.policy + parts.skill + parts.memory + parts.history).toBeLessThanOrEqual(full.estimatedInputTokens);
    expect(full.totalReservedTokens).toBe(full.estimatedInputTokens + full.reservedOutputTokens + full.framingReserveTokens);
    expect(full.estimatedInputTokens).toBeGreaterThan(plain.estimatedInputTokens);
  });
});
