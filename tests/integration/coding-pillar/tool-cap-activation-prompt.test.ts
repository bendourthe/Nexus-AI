/**
 * v2.17.0 T051 (DF-241) -- activation-to-prompt with the actual tool catalog.
 * The extension's real built-in catalog exceeds the 20-tool cap; the cap
 * order is unchanged (specialty, then codegraph), core tools stay, every trim
 * keeps a per-tool reason, and the prompt carries one line naming each trimmed
 * tool. The headless channel declares every tool it is given (no cap).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { PromptBuilder } from "../../../modules/coding/chat/PromptBuilder.js";
import { TOOL_CATALOG, toDynamicMetadata } from "../../../modules/coding/tools/ToolCatalog.js";
import { MAX_TOOL_COUNT, computeToolActivation, formatToolCapNotice } from "../../../modules/coding/tools/ToolActivationRules.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import { HEADLESS_TOOL_CAP, createHeadlessTools } from "../../../modules/coding/runtime/headlessTools.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";

const CORE = ["read_file", "write_file", "edit_file", "create_file", "delete_file", "list_directory", "grep_codebase", "run_terminal"];

describe("extension catalog under the tool cap", () => {
  const all = TOOL_CATALOG.map(toDynamicMetadata);
  const activation = computeToolActivation(all, {
    ollamaReachable: true, networkAvailable: true, readOnlySession: false, totalToolCount: all.length,
  });

  it("trims exactly the overflow in the existing order and keeps core tools", () => {
    expect(MAX_TOOL_COUNT).toBe(20);
    expect(all.length).toBeGreaterThan(MAX_TOOL_COUNT);
    expect(activation.trimmedTools).toHaveLength(all.length - MAX_TOOL_COUNT);
    const specialty = activation.trimmedTools.filter((n) => ["parse_document", "watch_path", "hash_file"].includes(String(n)));
    const firstCodegraph = activation.trimmedTools.findIndex((n) => String(n).startsWith("codegraph_"));
    expect(activation.trimmedTools.slice(0, specialty.length)).toEqual(specialty);
    if (firstCodegraph >= 0) expect(firstCodegraph).toBe(specialty.length);
    for (const core of CORE) expect(activation.disabledTools.has(core as never)).toBe(false);
  });

  it("keeps a per-tool reason for every trimmed tool", () => {
    for (const name of activation.trimmedTools) {
      expect(activation.reasons.get(name)).toMatch(new RegExp(`Exceeds ${MAX_TOOL_COUNT}-tool limit`));
    }
  });

  it("renders one prompt line naming every trimmed tool", () => {
    const notice = formatToolCapNotice(activation);
    expect(notice).toBeDefined();
    expect(notice!.includes("\n")).toBe(false);
    for (const name of activation.trimmedTools) expect(notice).toContain(String(name));
    if (activation.trimmedCodegraph) expect(notice).toContain("grep_codebase");
    const enabled = all.filter((t) => !activation.disabledTools.has(t.name));
    const prompt = new PromptBuilder().build({
      modelName: "gemma4:e4b", maxTokens: 32_768, planModeActive: false, thinkingMode: false,
      enabledTools: enabled, toolCapNotice: notice,
    } as never);
    const text = JSON.stringify(prompt);
    expect(text).toContain(String(activation.trimmedTools[0]));
    expect(text).toContain("Tool limit (20)");
  });

  it("emits no notice when nothing was trimmed", () => {
    const small = all.filter((t) => CORE.includes(String(t.name)));
    const result = computeToolActivation(small, { ollamaReachable: true, networkAvailable: true, readOnlySession: false, totalToolCount: small.length });
    expect(result.trimmedTools).toEqual([]);
    expect(formatToolCapNotice(result)).toBeUndefined();
  });
});

describe("headless channel tool accounting", () => {
  it("declares every headless tool to the model (no cap)", async () => {
    expect(HEADLESS_TOOL_CAP).toBeNull();
    const tools = createHeadlessTools({ guards: { confirm: async () => true } } as never);
    let system = "";
    const llm = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat(request: LLMChatRequest) {
        system = String(request.messages[0]?.content ?? "") + JSON.stringify(request.tools ?? []);
        yield { message: { role: "assistant", content: "done" }, done: true };
      },
    } as LLMClient;
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "headless-cap-"));
    try {
      await new HeadlessAgentSession(llm, tools).run({ task: "t", workdir: ws, model: "gemma4:e4b", llmOptions: { num_ctx: 32_768 } });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
    for (const tool of tools) expect(system).toContain(tool.name);
  });
});
