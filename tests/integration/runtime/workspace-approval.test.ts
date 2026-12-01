/**
 * v2.17.0 T099 -- evaluation runs approve only inside their throwaway workdir.
 *
 * Since v2.17.0 a headless host without an approval callback refuses every
 * CONFIRM-or-above tool. `nexus golden run --mode live` and optimizer rollouts
 * build a `HeadlessAgentDriver` with the default tools and no callback, so for
 * a while every editing golden task failed. These tests drive real runs
 * through `runGoldenTask` with the default tool set (no injected `confirm`),
 * which is the path the CLI takes.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { GoldenSuccessCriterion } from "../../../modules/coding/evaluation/goldenCriteria.js";
import { runGoldenTask } from "../../../modules/coding/evaluation/GoldenTaskRunner.js";
import type { GoldenTaskSpec } from "../../../modules/coding/evaluation/goldenTaskLoader.js";
import type { LLMClient } from "../../../modules/coding/llm/types.js";
import { HeadlessAgentDriver } from "../../../modules/coding/runtime/HeadlessAgentDriver.js";
import { createHeadlessTools } from "../../../modules/coding/runtime/headlessTools.js";
import { createWorkspaceApproval } from "../../../modules/coding/runtime/workspaceApproval.js";

const TASK_ID = "approval-task";
let snapshotRoot: string;
let outside: string;

beforeEach(async () => {
  snapshotRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-approval-snap-"));
  outside = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-approval-outside-"));
  await fsp.mkdir(path.join(snapshotRoot, TASK_ID), { recursive: true });
});
afterEach(async () => {
  await fsp.rm(snapshotRoot, { recursive: true, force: true });
  await fsp.rm(outside, { recursive: true, force: true });
});

function spec(criteria: GoldenSuccessCriterion[]): GoldenTaskSpec {
  return {
    id: TASK_ID,
    name: "Approval task",
    category: "codegen",
    description: "Create answer.ts exporting the answer 42.",
    initialState: `snapshots/${TASK_ID}`,
    expectedFilesChanged: ["answer.ts"],
    successCriteria: criteria,
    maxIterations: 4,
    timeoutSeconds: 30,
    modelTier: "balanced",
    tags: ["codegen"],
  };
}

function toolCall(name: string, args: Record<string, string>): string {
  const body = Object.entries(args).map(([k, v]) => `${k}:<|"|>${v}<|"|>`).join("");
  return `<|tool_call>call:${name}{${body}}<tool_call|>`;
}

function scriptedLlm(responses: string[]): LLMClient {
  let i = 0;
  return {
    async checkHealth() { return true; },
    async listModels() { return []; },
    async inspectContextWindow(model) {
      return { model, loadedContextTokens: 8_192, maximumContextTokens: 32_768, configuredContextTokens: null };
    },
    async *streamChat() {
      const text = responses[i++] ?? "Done.";
      yield { message: { role: "assistant", content: text }, done: true, prompt_eval_count: 1_000 };
    },
  };
}

const ANSWER: GoldenSuccessCriterion[] = [{ type: "file_contains", target: "answer.ts", pattern: "answer = 42" }];

describe("HeadlessAgentDriver workspace approval", () => {
  it("approves a file edit inside the run's workdir with the default tools", async () => {
    const llm = scriptedLlm([toolCall("create_file", { path: "answer.ts", content: "export const answer = 42;" }), "Done."]);
    const driver = new HeadlessAgentDriver({ llm, model: "test-model", workspaceApproval: { terminal: true } });
    const result = await runGoldenTask(spec(ANSWER), { mode: "live", driver, snapshotRoot, initGit: false });
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("refuses the same edit when the driver has no approval (fail-closed default)", async () => {
    const llm = scriptedLlm([toolCall("create_file", { path: "answer.ts", content: "export const answer = 42;" }), "Done."]);
    const driver = new HeadlessAgentDriver({ llm, model: "test-model" });
    const result = await runGoldenTask(spec(ANSWER), { mode: "live", driver, snapshotRoot, initGit: false });
    expect(result.passed).toBe(false);
  });

  it("refuses file writes that escape the workdir", async () => {
    const escape = path.join(outside, "escape.ts");
    const llm = scriptedLlm([
      toolCall("create_file", { path: escape, content: "x" }),
      toolCall("create_file", { path: "../escape-relative.ts", content: "x" }),
      "Done.",
    ]);
    const driver = new HeadlessAgentDriver({ llm, model: "test-model", workspaceApproval: { terminal: true } });
    await runGoldenTask(spec(ANSWER), { mode: "live", driver, snapshotRoot, initGit: false });
    expect(fs.existsSync(escape)).toBe(false);
    expect(fs.readdirSync(path.dirname(snapshotRoot)).some((name) => name === "escape-relative.ts")).toBe(false);
  });

  it("runs a terminal command in the workdir and refuses one aimed outside it", async () => {
    const llm = scriptedLlm([
      toolCall("run_terminal", { command: `node -e "require('fs').writeFileSync('answer.ts','export const answer = 42;')"` }),
      toolCall("run_terminal", { command: `node -e "require('fs').writeFileSync('outside.txt','x')"`, cwd: outside }),
      "Done.",
    ]);
    const driver = new HeadlessAgentDriver({ llm, model: "test-model", workspaceApproval: { terminal: true } });
    const result = await runGoldenTask(spec(ANSWER), { mode: "live", driver, snapshotRoot, initGit: false });
    expect(result.passed).toBe(true);
    expect(fs.existsSync(path.join(outside, "outside.txt"))).toBe(false);
  });

  it("rejects combining the approver with custom tools", () => {
    expect(() => new HeadlessAgentDriver({
      llm: scriptedLlm([]),
      model: "test-model",
      tools: createHeadlessTools(),
      workspaceApproval: { terminal: true },
    })).toThrow(/cannot be combined/);
  });
});

describe("createWorkspaceApproval", () => {
  it("approves nothing outside a run, nothing for other tools, and terminal only when allowed", async () => {
    const workdir = path.join(snapshotRoot, TASK_ID);
    const fileOnly = createWorkspaceApproval();
    const withTerminal = createWorkspaceApproval({ terminal: true });
    expect(await fileOnly.confirm("write_file", "", "", { path: "a.ts" })).toBe(false);
    await fileOnly.during(workdir, async () => {
      expect(await fileOnly.confirm("write_file", "", "", { path: "a.ts" })).toBe(true);
      expect(await fileOnly.confirm("write_file", "", "", { path: "../a.ts" })).toBe(false);
      expect(await fileOnly.confirm("run_terminal", "", "", { command: "echo hi" })).toBe(false);
      expect(await fileOnly.confirm("fetch_page", "", "", { url: "https://example.com" })).toBe(false);
    });
    await withTerminal.during(workdir, async () => {
      expect(await withTerminal.confirm("run_terminal", "", "", { command: "echo hi" })).toBe(true);
      expect(await withTerminal.confirm("run_terminal", "", "", { command: "echo hi", cwd: "." })).toBe(true);
      expect(await withTerminal.confirm("run_terminal", "", "", { command: "echo hi", cwd: outside })).toBe(false);
      expect(await withTerminal.confirm("web_search", "", "", { query: "x" })).toBe(false);
    });
    expect(await withTerminal.confirm("run_terminal", "", "", { command: "echo hi" })).toBe(false);
  });
});
