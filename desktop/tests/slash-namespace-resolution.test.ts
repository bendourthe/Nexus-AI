/**
 * v2.17.0 T049 (DF-197, DF-198, DF-220) -- one resolution contract for slash
 * dispatch in the desktop sidecar, the preference read per run, and the
 * selected skill attributed on the run's tool-call headers only.
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMChatRequest, LLMClient } from "../../modules/coding/llm/types";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import { requireModel } from "../sidecar/src/coding/models";
import { filterSlashCommandsWithHub } from "../src/modules/coding/slashCommands";

const profile = vi.hoisted(() => ({ root: "" }));
vi.mock("../../core/storage/paths", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../core/storage/paths")>(),
  nexusHome: () => profile.root,
}));

const USER_BODY = "USER-REVIEW-BODY-91c2";
const HUB_BODY = "HUB-REVIEW-BODY-4d7e";
let workspace: string;
let catalogDir: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-slash-ns-"));
  profile.root = path.join(workspace, "profile");
  catalogDir = path.join(workspace, "catalog");
  await fs.mkdir(path.join(catalogDir, "commands"), { recursive: true });
  await fs.writeFile(path.join(catalogDir, "commands", "review.md"), `---\ndescription: Hub review\n---\n${HUB_BODY}\n`);
  const userDir = path.join(profile.root, "skills", "user", "review");
  await fs.mkdir(userDir, { recursive: true });
  await fs.writeFile(path.join(userDir, "SKILL.md"), `---\nname: review\ndescription: My review\n---\n${USER_BODY}\n`);
  await fs.writeFile(path.join(workspace, "a.txt"), "hello");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workspace, { recursive: true, force: true });
});

/** Reads a.txt on the first turn, then answers; records each request. */
function scriptedLlm(requests: LLMChatRequest[]): LLMClient {
  return {
    async inspectContextWindow(model) {
      return { model, loadedContextTokens: 8_192, maximumContextTokens: 131_072, configuredContextTokens: null };
    },
    async checkHealth() { return true; },
    async listModels() { return []; },
    async *streamChat(request) {
      requests.push(request);
      const first = !request.messages.some((m) => m.role === "tool" || String(m.content).includes("<|tool_result>"));
      yield {
        message: {
          role: "assistant",
          content: first ? "" : "Done.",
          ...(first ? { tool_calls: [{ id: `c-${requests.length}`, function: { name: "read_file", arguments: { path: "a.txt" } } }] } : {}),
        },
        done: true,
        prompt_eval_count: 1_000,
      };
    },
  };
}

async function run(message: string, preferUpstream: { value: boolean }, sessionId = "slash-ns") {
  const requests: LLMChatRequest[] = [];
  const events: Array<{ kind: string; skill?: { id: string; namespace: string } }> = [];
  const runner = createHeadlessAgentRunner({ llm: scriptedLlm(requests), catalogDir, preferUpstream: () => preferUpstream.value, confirm: async () => true });
  await runner({ sessionId, message, model: requireModel("gemma4:e4b"), workspacePath: workspace, onEvent: (e: { kind: string }) => events.push(e as never) } as never);
  const system = requests[0]?.messages.find((m) => m.role === "system")?.content ?? "";
  const headers = events.filter((e) => e.kind === "toolCallHeader");
  return { system: String(system), headers };
}

describe("slash resolution in the desktop dispatcher", () => {
  it("a bare same-name command follows the setting, re-read on each run", async () => {
    const pref = { value: false };
    expect((await run("/review now", pref)).system).toContain(USER_BODY);
    pref.value = true;
    const upstream = await run("/review now", pref);
    expect(upstream.system).toContain(HUB_BODY);
    expect(upstream.system).not.toContain(USER_BODY);
  });

  it("an explicit namespace wins over the setting", async () => {
    expect((await run("/nexus-hub/review now", { value: false })).system).toContain(HUB_BODY);
    expect((await run("/user/review now", { value: true })).system).toContain(USER_BODY);
  });

  it("tool calls of a skill run carry its attribution; the next plain run carries none", async () => {
    const skillRun = await run("/review now", { value: false });
    expect(skillRun.headers.length).toBeGreaterThan(0);
    expect(skillRun.headers.every((h) => h.skill?.id === "user/review" && h.skill.namespace === "user")).toBe(true);
    const plain = await run("just read a.txt", { value: false });
    expect(plain.headers.length).toBeGreaterThan(0);
    expect(plain.headers.every((h) => h.skill === undefined)).toBe(true);
  });

  it("concurrent runs keep their own selection", async () => {
    const [a, b] = await Promise.all([
      run("/user/review now", { value: false }, "s-a"),
      run("/nexus-hub/review now", { value: false }, "s-b"),
    ]);
    expect(a.headers.every((h) => h.skill?.id === "user/review")).toBe(true);
    expect(b.headers.every((h) => h.skill?.id === "nexus-hub/review")).toBe(true);
  });
});

describe("composer autocomplete", () => {
  const commands = [
    { name: "review", description: "Hub review", source: "nexus-hub" as const },
    { name: "review", description: "My review", source: "user" as const },
    { name: "deploy", description: "Hub only", source: "nexus-hub" as const },
  ];

  it("lists both variants with explicit templates, ordered by the setting", () => {
    const userFirst = filterSlashCommandsWithHub("/rev", commands, false).filter((c) => c.name === "review");
    expect(userFirst.map((c) => c.template)).toEqual(["/user/review ", "/nexus-hub/review "]);
    const hubFirst = filterSlashCommandsWithHub("/rev", commands, true).filter((c) => c.name === "review");
    expect(hubFirst.map((c) => c.template)).toEqual(["/nexus-hub/review ", "/user/review "]);
  });

  it("a unique Hub command keeps its short template", () => {
    expect(filterSlashCommandsWithHub("/dep", commands, false).find((c) => c.name === "deploy")?.template).toBe("/deploy ");
  });
});
