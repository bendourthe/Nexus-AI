// v2.17.0 T118 (owner decision): desktop agent runs use the VS Code extension's hardware-tier step budget.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createTierStepBudget } from "../sidecar/src/coding/agentStepBudget";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import type { LLMClient } from "../../modules/coding/llm/types";

const gpu = (totalVramMb: number) => async () => ({ primaryGpu: { name: "fixture", vendor: "nvidia", totalVramMb } }) as never;

describe("createTierStepBudget", () => {
  it.each([[8_192, 10], [16_384, 20], [24_576, 30]])("maps %i MB of VRAM to %i steps", async (vram, steps) => {
    expect(await createTierStepBudget(gpu(vram))()).toBe(steps);
  });

  it("uses the tier 2 default when detection fails and probes only once", async () => {
    const detect = vi.fn(async () => { throw new Error("no nvidia-smi"); });
    const budget = createTierStepBudget(detect);
    expect(await budget()).toBe(20);
    expect(await budget()).toBe(20);
    expect(detect).toHaveBeenCalledTimes(1);
  });
});

describe("desktop runner step budget", () => {
  it("lets a run continue past the old fixed 12 steps up to the tier budget", async () => {
    // Distinct folders, so the repeated-call guard never stops the run before the step budget does.
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-steps-"));
    for (let i = 0; i < 25; i += 1) await mkdir(path.join(root, `d${i}`));
    let calls = 0;
    const llm: LLMClient = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat() {
        const dir = `d${calls}`;
        calls += 1;
        yield { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "list_directory", arguments: { path: dir } } }] }, done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 5 };
      },
    };
    const runner = createHeadlessAgentRunner({ llm, maxIterations: () => 20, inboundScreening: { classifier: undefined } as never });
    const events = await runner({ sessionId: "s", message: "loop", workspacePath: root, model: { id: "fixture" }, llmOptions: { num_ctx: 8_192 } } as never);
    await rm(root, { recursive: true, force: true });
    expect(calls).toBe(20);
    expect(events.at(-1)).toMatchObject({ kind: "done", finishReason: "max-iterations" });
  });
});
