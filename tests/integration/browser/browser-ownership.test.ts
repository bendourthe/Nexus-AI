/**
 * v2.17.0 T007 (DF-113 browser ownership) -- each browser session belongs to
 * one project and one run. Uses the shipping headless browser tools, the real
 * HeadlessAgentSession teardown and the real VS Code registry builder; under
 * Vitest the default driver is the deterministic in-memory browser, so no
 * Chromium is launched.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createHeadlessBrowserTools } from "../../../modules/coding/browser/headless.js";
import {
  acquireBrowserSession,
  openBrowserOwners,
  resetSharedBrowserSessionForTests,
} from "../../../modules/coding/browser/session.js";
import type { LLMClient } from "../../../modules/coding/llm/types.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { HeadlessTool, HeadlessToolContext } from "../../../modules/coding/runtime/headlessTools.js";
import { ConfirmationGate } from "../../../modules/coding/tools/ConfirmationGate.js";
import { buildToolRegistry } from "../../../modules/coding/tools/ToolRegistryBuilder.js";

function page(dir: string, name: string, title: string): string {
  const file = path.join(dir, `${name}.html`);
  fs.writeFileSync(file, `<html><head><title>${title}</title></head><body><h1>${title}</h1><input id="q" aria-label="query"></body></html>`);
  return pathToFileURL(file).href;
}

function toolMap(tools: HeadlessTool[]): Record<string, HeadlessTool> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

describe("browser session ownership (T007)", () => {
  let projectA: string;
  let projectB: string;
  let urlA: string;
  let urlB: string;

  beforeEach(async () => {
    await resetSharedBrowserSessionForTests();
    projectA = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-browser-a-"));
    projectB = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-browser-b-"));
    urlA = page(projectA, "a", "Project A page");
    urlB = page(projectB, "b", "Project B page");
  });

  afterEach(async () => {
    await resetSharedBrowserSessionForTests();
    fs.rmSync(projectA, { recursive: true, force: true });
    fs.rmSync(projectB, { recursive: true, force: true });
  });

  it("keeps two projects' sessions, profiles, typing and close separate", async () => {
    const tools = toolMap(createHeadlessBrowserTools());
    const ctxA: HeadlessToolContext = { workdir: projectA, runId: "run-a" };
    const ctxB: HeadlessToolContext = { workdir: projectB, runId: "run-b" };

    expect((await tools["browser_navigate"]!.execute({ url: urlA }, ctxA)).success).toBe(true);
    expect((await tools["browser_navigate"]!.execute({ url: urlB }, ctxB)).success).toBe(true);

    const snapA = await tools["browser_aria_snapshot"]!.execute({}, ctxA);
    const snapB = await tools["browser_aria_snapshot"]!.execute({}, ctxB);
    expect(snapA.output).toContain("Project A page");
    expect(snapA.output).not.toContain("Project B page");
    expect(snapB.output).toContain("Project B page");

    await tools["browser_type"]!.execute({ selector: "#q", text: "typed-in-b" }, ctxB);
    expect((await tools["browser_aria_snapshot"]!.execute({}, ctxA)).output).not.toContain("typed-in-b");

    const profileA = acquireBrowserSession({ projectId: path.resolve(projectA), runId: "run-a" }).userDataDir;
    const profileB = acquireBrowserSession({ projectId: path.resolve(projectB), runId: "run-b" }).userDataDir;
    expect(profileA).not.toBe(profileB);

    expect((await tools["browser_close"]!.execute({}, ctxB)).success).toBe(true);
    const afterClose = await tools["browser_aria_snapshot"]!.execute({}, ctxA);
    expect(afterClose.success).toBe(true);
    expect(afterClose.output).toContain("Project A page");
    expect(openBrowserOwners().map((o) => o.runId)).toEqual(["run-a"]);
  });

  it("a browser-free run leaves another run's browser open; a browser run closes only its own", async () => {
    const tools = toolMap(createHeadlessBrowserTools());
    await tools["browser_navigate"]!.execute({ url: urlA }, { workdir: projectA, runId: "other-run" });

    const scripted = (calls: Array<{ name: string; arguments: Record<string, unknown> }>): LLMClient => {
      let turn = 0;
      return {
        checkHealth: async () => true,
        listModels: async () => [],
        async *streamChat() {
          const first = turn++ === 0 && calls.length > 0;
          yield {
            done: true,
            done_reason: "stop",
            message: {
              role: "assistant",
              content: first ? "" : "Done.",
              ...(first ? { tool_calls: calls.map((c, i) => ({ id: `c${i}`, function: { name: c.name, arguments: c.arguments } })) } : {}),
            },
          };
        },
      };
    };
    const run = (client: LLMClient) =>
      new HeadlessAgentSession(client, Object.values(tools)).run({
        task: "Check the page.",
        workdir: projectA,
        model: "test-model",
        llmOptions: { num_ctx: 8192 },
      });

    const browserFree = await run(scripted([]));
    expect(browserFree.finishReason).toBe("done");
    expect(openBrowserOwners().map((o) => o.runId)).toEqual(["other-run"]);

    const browserRun = await run(scripted([{ name: "browser_navigate", arguments: { url: urlA } }]));
    expect(browserRun.finishReason).toBe("done");
    // Its own session is gone; the other run's session is untouched.
    expect(openBrowserOwners().map((o) => o.runId)).toEqual(["other-run"]);
    const stillOpen = await tools["browser_aria_snapshot"]!.execute({}, { workdir: projectA, runId: "other-run" });
    expect(stillOpen.output).toContain("Project A page");
  });

  it("never uses a blank workspace id as an owner and refuses a blank owner", async () => {
    const tools = toolMap(createHeadlessBrowserTools());
    const result = await tools["browser_navigate"]!.execute({ url: urlA }, { workdir: "", workspaceId: "  " });
    // An empty workdir resolves to the process cwd; a blank workspace id is ignored, never used as an owner.
    expect(result.success).toBe(true);
    expect(() => acquireBrowserSession({ projectId: " ", runId: "r" })).toThrow(/no project and run owner/);
    expect(() => acquireBrowserSession(undefined)).toThrow(/no project and run owner/);
  });

  it("VS Code registries own separate sessions and close only their own", async () => {
    const build = (project: string) =>
      buildToolRegistry({
        gate: new ConfirmationGate({ requireConfirmation: false } as never),
        editMode: "auto",
        secretPathDenyExtra: [],
        toolOutputCache: null,
        webResponseCache: null,
        browserProjectId: () => project,
      });
    const registryA = build(projectA);
    const registryB = build(projectB);
    expect(registryA.browserRunId).not.toBe(registryB.browserRunId);

    const navA = await registryA.resolveLazy("browser_navigate");
    const navB = await registryB.resolveLazy("browser_navigate");
    const snapA = await registryA.resolveLazy("browser_aria_snapshot");
    const closeB = await registryB.resolveLazy("browser_close");
    await navA!.execute({ url: urlA });
    await navB!.execute({ url: urlB });
    await closeB!.execute({});

    const result = await snapA!.execute({});
    expect(result.success).toBe(true);
    expect(result.output).toContain("Project A page");
    expect(openBrowserOwners()).toEqual([{ projectId: projectA, runId: registryA.browserRunId }]);
  });
});
