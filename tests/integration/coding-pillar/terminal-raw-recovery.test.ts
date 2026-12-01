/**
 * v2.17.0 T053 (DF-238, DF-246) -- a compressed terminal result names its raw
 * tee file, and the model recovers the detail it needs from it with
 * read_file, in the desktop (headless) channel and the VS Code extension.
 * The compressor, tee writer, footer and read_file paths are all real; only
 * the command's output is injected.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import { createHeadlessTools } from "../../../modules/coding/runtime/headlessTools.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import { CommandCompressor, resolveCommandTeePath } from "../../../core/observability/CommandCompressor.js";
import { ReadFileTool } from "../../../modules/coding/tools/handlers/filesystem.js";

const HOME_KEY = process.platform === "win32" ? "USERPROFILE" : "HOME";
let prev: string | undefined;
let home: string;
let ws: string;

beforeEach(() => {
  prev = process.env[HOME_KEY];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tee-home-")));
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tee-ws-")));
  process.env[HOME_KEY] = home;
});
afterEach(() => {
  if (prev === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = prev;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

const NEEDLE = "Expected 42 but received 41 at src/math.test.ts:2417";
function bigTestOutput(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 3000; i += 1) lines.push(i === 2500 ? `  FAIL ${NEEDLE}` : `  PASS test case number ${i}`);
  lines.push("Tests: 1 failed, 2999 passed, 3000 total");
  return lines.join("\n");
}

describe("raw output recovery (desktop channel)", () => {
  it("the model follows the footer to the tee file and finds the failure detail", async () => {
    const seen: string[] = [];
    let teePath = "";
    let turn = 0;
    const llm: LLMClient = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat(request: LLMChatRequest) {
        turn += 1;
        const last = String(request.messages[request.messages.length - 1]?.content ?? "");
        seen.push(last);
        if (turn === 1) {
          yield { message: { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "run_terminal", arguments: { command: "npm test" } } }] }, done: true };
          return;
        }
        if (turn === 2) {
          // The result reaches the model as JSON, so the quotes may be escaped.
          teePath = /read_file\(path=\\?"([^"\\]+)\\?"\)/.exec(last)?.[1] ?? "";
          yield { message: { role: "assistant", content: "", tool_calls: [{ id: "t2", function: { name: "read_file", arguments: { path: teePath, start_line: 2490 } } }] }, done: true };
          return;
        }
        yield { message: { role: "assistant", content: "Found it." }, done: true };
      },
    } as LLMClient;
    const tools = createHeadlessTools({
      exec: async () => ({ stdout: bigTestOutput(), stderr: "", code: 1 }),
      // The host approves the terminal call, as the desktop does after the user confirms.
      guards: { confirm: async () => true },
    } as never).filter((t) => t.name === "run_terminal" || t.name === "read_file");
    const result = await new HeadlessAgentSession(llm, tools).run({ task: "Run the tests.", workdir: ws, model: "m", llmOptions: { num_ctx: 32_768 } });
    expect(result.finishReason).toBe("done");
    // The compressed result hid the detail but named the tee file.
    expect(seen[1]).not.toContain(NEEDLE);
    expect(teePath.length, `tool result seen by the model: ${String(seen[1]).slice(-700)}`).toBeGreaterThan(0);
    expect(resolveCommandTeePath(teePath)).not.toBeNull();
    // Following it recovered the detail.
    expect(seen[2]).toContain(NEEDLE);
    expect(seen[2]).toMatch(/lines 2490-/);
  });
});

describe("raw output recovery (extension read_file)", () => {
  it("reads a tee file page and refuses other paths outside the workspace", async () => {
    const compressor = new CommandCompressor();
    const compressed = compressor.compress("npm test", bigTestOutput(), 1);
    expect(compressed.teePath).not.toBeNull();
    const tool = new ReadFileTool();
    const page = await tool.execute({ path: compressed.teePath!, start_line: 2495 });
    expect(page.success).toBe(true);
    expect(page.output).toContain(NEEDLE);
    const outside = path.join(home, "secret.log");
    fs.writeFileSync(outside, "not a tee file");
    const refused = await tool.execute({ path: outside });
    expect(refused.success).toBe(false);
  });

  it("refuses a link placed in the tee folder", () => {
    const dir = path.join(home, ".nexus", "logs", "commands");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(home, "elsewhere.log");
    fs.writeFileSync(target, "x");
    try {
      fs.symlinkSync(target, path.join(dir, "link.log"));
    } catch {
      return; // link creation needs a privilege on this host
    }
    expect(resolveCommandTeePath(path.join(dir, "link.log"))).toBeNull();
  });
});
