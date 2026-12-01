// @vitest-environment node
/**
 * v2.17.0 T051 (DF-84) -- the coding agent's generate_image tool composes
 * runCrossModelRequest with the run's coding model: the coding model is held
 * (keep-alive) and released, a missing or unfit image model is refused before
 * any job, progress reaches the tool card, and the tool takes the normal
 * CONFIRM guard. Only the image job and GPU readings are fakes.
 */
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMChatRequest, LLMClient } from "../../modules/coding/llm/types";
import type { CrossModelPorts } from "../../core/scheduler/CrossModelRequest";
import { ModelPinRegistry } from "../../core/registry/ModelPinRegistry";
import { InMemorySettingsStore } from "../../core/storage/SettingsStore";
import { CROSS_MODEL_IMAGE_MODEL_ID, createCrossModelImageTool } from "../sidecar/src/coding/crossModelImageTool";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import { requireModel } from "../sidecar/src/coding/models";
import { applyEvents } from "../src/modules/coding/toolCallCard";
import type { CodingSessionEventT } from "../sidecar/src/protocol";

const profile = vi.hoisted(() => ({ root: "" }));
vi.mock("../../core/storage/paths", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../core/storage/paths")>(),
  nexusHome: () => profile.root,
}));

const CODING = "gemma4:e4b";
const CALL = '<|tool_call>call:generate_image{prompt:<|"|>a login form mockup<|"|>}<tool_call|>';
let workspace: string;
beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-xmodel-"));
  profile.root = path.join(workspace, "profile");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workspace, { recursive: true, force: true });
});

function ports(pins: ModelPinRegistry, overrides: Partial<Omit<CrossModelPorts, "onProgress">> = {}): Omit<CrossModelPorts, "onProgress"> {
  return {
    readResidency: async () => ({ resident: [{ modelId: CODING, vramGB: 6 }], freeVramGB: 9, activeJob: null }),
    isInstalled: async (id) => id === CROSS_MODEL_IMAGE_MODEL_ID,
    vramFor: async () => 5,
    runJob: (job) => job.run(),
    keepAlive: pins,
    ...overrides,
  };
}

describe("generate_image tool", () => {
  it("holds the coding model during the job, reports progress, and releases the hold", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    let heldDuringJob = false;
    const tool = createCrossModelImageTool({
      agenticModelId: CODING,
      ports: ports(pins),
      generate: async ({ onProgress }) => {
        heldDuringJob = pins.isHeldForPanel(CODING) && pins.keepAliveFor(CODING) === -1;
        onProgress("Step 7 of 14");
        return { outputPath: "/library/image-1.png" };
      },
    });
    const lines: string[] = [];
    const result = await tool.execute({ prompt: "a login form" }, { workdir: workspace, onProgress: (t) => lines.push(t) });
    expect(result).toEqual({ success: true, output: `Image generated with ${CROSS_MODEL_IMAGE_MODEL_ID}: /library/image-1.png` });
    expect(heldDuringJob).toBe(true);
    expect(pins.isHeldForPanel(CODING)).toBe(false);
    expect(lines).toEqual([`Generating with ${CROSS_MODEL_IMAGE_MODEL_ID}`, "Step 7 of 14", `${CROSS_MODEL_IMAGE_MODEL_ID} finished`, `Restoring ${CODING}`]);
  });

  it("refuses before any job when the image model is not installed", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    const generate = vi.fn();
    const tool = createCrossModelImageTool({ agenticModelId: CODING, ports: ports(pins, { isInstalled: async () => false }), generate });
    const result = await tool.execute({ prompt: "x" }, { workdir: workspace });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/model-not-installed/);
    expect(generate).not.toHaveBeenCalled();
    expect(pins.isHeldForPanel(CODING)).toBe(false);
  });

  it("is deferred, not forced, when the GPU reading is unavailable", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    const generate = vi.fn();
    const tool = createCrossModelImageTool({
      agenticModelId: CODING,
      ports: ports(pins, { readResidency: async () => ({ resident: [{ modelId: CODING, vramGB: 6 }], freeVramGB: null, activeJob: null }) }),
      generate,
    });
    const result = await tool.execute({ prompt: "x" }, { workdir: workspace });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/cross-model-deferred/);
    expect(generate).not.toHaveBeenCalled();
  });

  it("releases the hold when the job fails", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    const tool = createCrossModelImageTool({
      agenticModelId: CODING,
      ports: ports(pins),
      generate: async () => { throw new Error("Image job failed: out of memory"); },
    });
    const result = await tool.execute({ prompt: "x" }, { workdir: workspace });
    expect(result.error).toMatch(/out of memory/);
    expect(pins.isHeldForPanel(CODING)).toBe(false);
  });

  it("validates the prompt", async () => {
    const tool = createCrossModelImageTool({ agenticModelId: CODING, ports: ports(new ModelPinRegistry()), generate: vi.fn() });
    expect((await tool.execute({ prompt: "  " }, { workdir: workspace })).error).toMatch(/Usage: generate_image/);
  });
});

describe("generate_image in a coding run", () => {
  it("asks confirmation, streams progress onto the tool card, and the model sees the result", async () => {
    const pins = new ModelPinRegistry({ settings: new InMemorySettingsStore() });
    const requests: LLMChatRequest[] = [];
    let turn = 0;
    const llm = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat(request: LLMChatRequest) {
        requests.push(request);
        turn += 1;
        yield { message: { role: "assistant", content: turn === 1 ? CALL : "The mockup is ready." }, done: true };
      },
    } as LLMClient;
    const confirm = vi.fn(async () => true);
    const events: CodingSessionEventT[] = [];
    const runner = createHeadlessAgentRunner({
      llm,
      tools: [],
      confirm,
      crossModelTools: (agenticModelId) => [createCrossModelImageTool({
        agenticModelId,
        ports: ports(pins),
        generate: async ({ onProgress }) => { onProgress("Step 14 of 14"); return { outputPath: "/library/mock.png" }; },
      })],
    });
    await runner({
      sessionId: "xmodel", message: "Make a login mockup.", model: requireModel(CODING), workspacePath: workspace,
      llmOptions: { num_ctx: 32_768 }, onEvent: (e) => events.push(e),
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    const rendered = applyEvents(events);
    const card = rendered.cards.find((c) => c.name === "generate_image");
    expect(card?.progress).toEqual([`Generating with ${CROSS_MODEL_IMAGE_MODEL_ID}`, "Step 14 of 14", `${CROSS_MODEL_IMAGE_MODEL_ID} finished`, `Restoring ${CODING}`]);
    expect(card?.result).toContain("/library/mock.png");
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("/library/mock.png");
    expect(rendered.text).toContain("The mockup is ready.");
  });
});
