/**
 * v2.17.0 T051 (DF-36) -- the sidecar runner routes a short command only when
 * `nexus.coding.commandRouter.enabled` reads true for that run; the routed
 * command takes the guarded run_terminal path and no model call is made.
 */
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMChatRequest, LLMClient } from "../../modules/coding/llm/types";
import { createHeadlessTools } from "../../modules/coding/runtime/headlessTools";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import { requireModel } from "../sidecar/src/coding/models";

const profile = vi.hoisted(() => ({ root: "" }));
vi.mock("../../core/storage/paths", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../core/storage/paths")>(),
  nexusHome: () => profile.root,
}));

let workspace: string;
beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-router-"));
  profile.root = path.join(workspace, "profile");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workspace, { recursive: true, force: true });
});

function countingLlm(requests: LLMChatRequest[]): LLMClient {
  return {
    async checkHealth() { return true; },
    async listModels() { return []; },
    async *streamChat(request: LLMChatRequest) {
      requests.push(request);
      yield { message: { role: "assistant", content: "Model answer." }, done: true };
    },
  } as LLMClient;
}

async function runWith(enabled: boolean): Promise<{ requests: LLMChatRequest[]; commands: string[] }> {
  const requests: LLMChatRequest[] = [];
  const commands: string[] = [];
  const tools = createHeadlessTools({
    exec: async (command: string) => { commands.push(command); return { stdout: "ok", stderr: "", code: 0 }; },
    guards: { confirm: async () => true },
  } as never);
  const runner = createHeadlessAgentRunner({ llm: countingLlm(requests), tools, commandRouterEnabled: () => enabled });
  await runner({ sessionId: "router", message: "run the tests", model: requireModel("gemma4:e4b"), workspacePath: workspace, llmOptions: { num_ctx: 32_768 } });
  return { requests, commands };
}

describe("sidecar command router setting", () => {
  it("on: the command runs through run_terminal and no model call is made", async () => {
    const { requests, commands } = await runWith(true);
    expect(commands).toEqual(["npm test"]);
    expect(requests).toHaveLength(0);
  });

  it("off (the default): the message goes to the model unchanged", async () => {
    const { requests, commands } = await runWith(false);
    expect(requests.length).toBeGreaterThan(0);
    expect(commands).toEqual([]);
  });
});
