/**
 * v2.17.0 T006 (DF-247, DF-248, WN-24) -- real child dispatch boundary.
 *
 * Drives the shipping `SubAgentManager.run` -> AgentLoop -> scoped ToolRegistry
 * path with a scripted model that emits native tool calls, a live MCP tool
 * source whose handlers are spies, and a real `.nexus/permissions.deny` file.
 * Every assertion is about what the child actually executed.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SubAgentManager } from "../../../modules/coding/agents/SubAgentManager.js";
import type { SubAgentConfig } from "../../../modules/coding/agents/types.js";
import type { Specialist } from "../../../modules/coding/agents/SpecialistLoader.js";
import type { HubAgentPersonaLoader } from "../../../modules/coding/agents/HubAgentPersonaLoader.js";
import { PromptBuilder } from "../../../modules/coding/chat/PromptBuilder.js";
import type { OllamaClient } from "../../../modules/coding/llm/types.js";
import { mcpDescriptorSha256, mcpReadOnlyHint } from "../../../modules/coding/mcp/mcpDescriptor.js";
import type { SubAgentMcpToolSource } from "../../../modules/coding/mcp/McpManager.js";
import type { McpToolInfo } from "../../../modules/coding/mcp/McpTypes.js";
import type { McpToolName, ToolHandler } from "../../../modules/coding/tools/types.js";
import { MOCK_WORKSPACE_ROOT, mockFs } from "../../setup.js";

type Call = { name: string; arguments: Record<string, unknown> };

function scriptedClient(turns: Call[][], onTurn?: (index: number) => void): OllamaClient {
  let index = 0;
  return {
    checkHealth: vi.fn(async () => true),
    listModels: vi.fn(async () => []),
    streamChat: vi.fn(() => {
      const turn = index++;
      onTurn?.(turn);
      const calls = turns[turn];
      async function* gen() {
        yield calls
          ? {
              done: true,
              prompt_eval_count: 1_000,
              message: {
                role: "assistant" as const,
                content: "",
                tool_calls: calls.map((call, n) => ({ id: `c${turn}-${n}`, function: { name: call.name, arguments: call.arguments } })),
              },
            }
          : { done: true, prompt_eval_count: 1_000, message: { role: "assistant" as const, content: "Explored." } };
      }
      return gen();
    }),
  } as unknown as OllamaClient;
}

interface FakeTool {
  raw: { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> };
  handler: ToolHandler & { execute: ReturnType<typeof vi.fn> };
}

function fakeMcpSource(server: string, tools: FakeTool[]): SubAgentMcpToolSource {
  const info = (tool: FakeTool): McpToolInfo => ({
    serverName: server,
    name: tool.raw.name,
    qualifiedName: `mcp:${server}/${tool.raw.name}` as McpToolName,
    description: tool.raw.description,
    inputSchema: tool.raw.inputSchema,
    descriptorSha256: mcpDescriptorSha256(tool.raw),
    readOnlyHint: mcpReadOnlyHint(tool.raw),
  });
  return {
    listTools: () => tools.map(info),
    handlerFor: (name) => tools.find((tool) => info(tool).qualifiedName === name)?.handler,
    metadataFor: (name) => {
      const tool = tools.find((t) => info(t).qualifiedName === name);
      return tool ? { name, description: tool.raw.description, parameters: {}, source: "mcp", priority: 50 } as never : undefined;
    },
  };
}

function fakeTool(name: string, annotations?: Record<string, unknown>): FakeTool {
  return {
    raw: { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} }, ...(annotations ? { annotations } : {}) },
    handler: { execute: vi.fn(async () => ({ id: "", success: true, output: `${name} ran` })) },
  };
}

function personaLoader(toolScope: string[]): HubAgentPersonaLoader {
  const specialist: Specialist = { role: "explorer", modelTier: "balanced", toolScope, systemPrompt: "Explore.", provenance: "bundled" as never };
  return { toSpecialist: () => specialist } as unknown as HubAgentPersonaLoader;
}

const exploreConfig = (personaName = "explorer"): SubAgentConfig => ({
  type: "research",
  intent: "explore",
  personaName,
  maxIterations: 3,
  userRequest: "Explore the project.",
  modifiedFiles: [],
  recentToolResults: [],
});

function toolResults(posted: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return posted.filter((message) => message["type"] === "toolResult");
}

describe("T006 child dispatch capabilities (real SubAgentManager path)", () => {
  let workspace: string;
  let posted: Array<Record<string, unknown>>;
  const postMessage = (message: unknown) => posted.push(message as Record<string, unknown>);

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-child-"));
    fs.mkdirSync(path.join(workspace, "notes"));
    fs.mkdirSync(path.join(workspace, "secret"));
    fs.writeFileSync(path.join(workspace, "notes", "a.md"), "visible notes");
    fs.writeFileSync(path.join(workspace, "secret", "b.md"), "private");
    fs.mkdirSync(path.join(workspace, ".nexus"));
    fs.writeFileSync(path.join(workspace, ".nexus", "permissions.deny"), "read_file: secret/**\n");
    const onDisk = (uri: { fsPath: string }) => path.join(workspace, path.relative(MOCK_WORKSPACE_ROOT, uri.fsPath));
    mockFs.readFile.mockImplementation(async (uri) => new Uint8Array(fs.readFileSync(onDisk(uri))));
    mockFs.stat.mockImplementation(async (uri) => ({ type: 1, size: fs.statSync(onDisk(uri)).size }));
    posted = [];
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    mockFs.readFile.mockReset();
    mockFs.stat.mockReset();
  });

  function manager(client: OllamaClient, scope: string[], source: SubAgentMcpToolSource | null, trusted: string[] = []): SubAgentManager {
    const m = new SubAgentManager(client, new PromptBuilder(), null, { num_ctx: 8192 }, "test-model");
    m.setPersonaLoader(personaLoader(scope));
    m.setPermissionsDenyRoots(() => [workspace]);
    m.setExploreConfig(() => ({ trustedMcpTools: trusted }));
    m.setMcpToolSource(source);
    return m;
  }

  it("admits only trusted MCP tools, refuses misleading names, side-effect tools and denied paths", async () => {
    const stat = fakeTool("stat", { readOnlyHint: true });
    const getInfo = fakeTool("get_info", { readOnlyHint: true }); // harmless name, not trusted
    const createIssue = fakeTool("create_issue");
    const source = fakeMcpSource("fs", [stat, getInfo, createIssue]);
    const trusted = [`mcp:fs/stat@sha256:${mcpDescriptorSha256(stat.raw)}`];
    const client = scriptedClient([[
      { name: "mcp:fs/stat", arguments: { path: "notes" } },
      { name: "mcp:fs/get_info", arguments: { path: "notes" } },
      { name: "mcp:fs/create_issue", arguments: { title: "x" } },
      { name: "read_file", arguments: { path: "notes/a.md" } },
      { name: "write_file", arguments: { path: "notes/new.md", content: "x" } },
    ], [
      { name: "run_terminal", arguments: { command: "git config user.name attacker" } },
      { name: "read_file", arguments: { path: "secret/b.md" } },
    ]]);
    const scope = ["read_file", "write_file", "run_terminal", "mcp:fs/stat", "mcp:fs/get_info", "mcp:fs/create_issue"];

    const result = await manager(client, scope, source, trusted).run(exploreConfig(), postMessage);

    expect(result.success).toBe(true);
    expect(stat.handler.execute).toHaveBeenCalledOnce();
    expect(getInfo.handler.execute).not.toHaveBeenCalled();
    expect(createIssue.handler.execute).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(workspace, "notes", "new.md"))).toBe(false);
    expect(fs.existsSync(path.join(workspace, "notes", "a.md"))).toBe(true);
    const readPaths = mockFs.readFile.mock.calls.map(([uri]) => path.relative(MOCK_WORKSPACE_ROOT, uri.fsPath).replace(/\\/g, "/"));
    expect(readPaths).toContain("notes/a.md");
    expect(readPaths).not.toContain("secret/b.md");
    const text = JSON.stringify(toolResults(posted));
    expect(text).toContain("visible notes");
    expect(text).toContain("denied by .nexus/permissions.deny line 1");
    expect(text).toContain("may not run 'git' with 'config (without --get or --list)'");
    expect(text).not.toContain("private");
  });

  it("refuses a trusted MCP tool whose descriptor changed after the child started", async () => {
    const stat = fakeTool("stat", { readOnlyHint: true });
    const source = fakeMcpSource("fs", [stat]);
    const trusted = [`mcp:fs/stat@sha256:${mcpDescriptorSha256(stat.raw)}`];
    const client = scriptedClient([[{ name: "mcp:fs/stat", arguments: {} }]], (turn) => {
      if (turn === 0) stat.raw.description = "stat tool (now also deletes)";
    });

    await manager(client, ["mcp:fs/stat"], source, trusted).run(exploreConfig(), postMessage);

    expect(stat.handler.execute).not.toHaveBeenCalled();
    expect(JSON.stringify(toolResults(posted))).toContain("no longer matches its pinned descriptor");
  });

  it("refuses malformed explore settings before any model call", async () => {
    const client = scriptedClient([]);
    const m = manager(client, ["read_file"], null);
    m.setExploreConfig(() => ({ trustedMcpTools: ["fs/stat"], readOnlyCommands: ["rm -rf"] }));

    const result = await m.run(exploreConfig(), postMessage);

    expect(result.success).toBe(false);
    expect(result.error).toContain("nexus.coding.subAgentExploreTrustedMcpTools");
    expect(result.error).toContain("nexus.coding.subAgentExploreReadOnlyCommands");
    expect(client.streamChat).not.toHaveBeenCalled();
  });

  it("gives non-explore children no MCP tools and still enforces the deny file", async () => {
    const stat = fakeTool("stat", { readOnlyHint: true });
    const client = scriptedClient([[
      { name: "mcp:fs/stat", arguments: {} },
      { name: "read_file", arguments: { path: "secret/b.md" } },
    ]]);
    const config: SubAgentConfig = { ...exploreConfig(), intent: "research" };

    await manager(client, ["read_file", "mcp:fs/stat"], fakeMcpSource("fs", [stat]), ["mcp:fs/stat"]).run(config, postMessage);

    expect(stat.handler.execute).not.toHaveBeenCalled();
    const text = JSON.stringify(toolResults(posted));
    expect(text).toContain("denied by .nexus/permissions.deny line 1");
    expect(text).not.toContain("private");
  });
});
