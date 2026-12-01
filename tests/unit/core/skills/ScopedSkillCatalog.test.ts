/**
 * v2.17.0 T045 (DF-249) -- path-scoped skills: parsing, selection, root
 * isolation, and per-inference re-selection inside real HeadlessAgentSession
 * turns (a scripted model issues real file-tool calls; the tools are real).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ScopedSkillCatalog,
  focusFromToolCall,
  parseScopedSkill,
} from "../../../../core/skills/ScopedSkillCatalog.js";
import { HeadlessAgentSession } from "../../../../modules/coding/runtime/HeadlessAgentSession.js";
import { createHeadlessTools } from "../../../../modules/coding/runtime/headlessTools.js";
import type { LLMChatRequest, LLMClient } from "../../../../modules/coding/llm/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
function skill(root: string, rel: string, name: string, scope: string, body: string): void {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test\n${scope}\n---\n${body}\n`);
}

describe("parseScopedSkill", () => {
  it("reads the flat and the nested pathScope forms", () => {
    expect(parseScopedSkill("---\nname: a\npathScope.include: [src/**, lib/]\n---\nBody")?.scope).toEqual({ include: ["src/**", "lib/"] });
    expect(parseScopedSkill("---\nname: b\npathScope:\n  include: [docs/**]\n  exclude: [docs/draft/**]\n---\nBody")?.scope).toEqual({
      include: ["docs/**"],
      exclude: ["docs/draft/**"],
    });
  });

  it("ignores a skill without a path scope", () => {
    expect(parseScopedSkill("---\nname: global\ndescription: x\n---\nBody")).toBeNull();
  });
});

describe("ScopedSkillCatalog", () => {
  it("selects by focus, keeps roots in separate namespaces, and skips links", () => {
    const hub = tmp("scoped-hub-");
    const user = tmp("scoped-user-");
    skill(hub, "dev/frontend", "frontend", "pathScope.include: [src/ui/**]", "HUB FRONTEND RULES");
    skill(hub, "dev/docs", "docs", "pathScope.include: [docs/**]", "HUB DOCS RULES");
    skill(user, "frontend", "frontend", "pathScope.include: [src/ui/**]", "USER FRONTEND RULES");
    try {
      fs.symlinkSync(path.join(hub, "dev"), path.join(user, "linked"), "dir");
    } catch {
      // Link creation may need a privilege; the namespace checks still run.
    }
    const catalog = new ScopedSkillCatalog([
      { source: "nexus-hub", dir: hub },
      { source: "user", dir: user },
    ]);
    const ui = catalog.select("src/ui/button.tsx");
    expect(ui.ids).toEqual(["nexus-hub/frontend", "user/frontend"]);
    expect(ui.text).toContain("HUB FRONTEND RULES");
    expect(ui.text).toContain("USER FRONTEND RULES");
    expect(ui.text).not.toContain("HUB DOCS RULES");
    expect(catalog.select("docs/guide.md").ids).toEqual(["nexus-hub/docs"]);
    expect(catalog.select(null).ids).toEqual([]);
    expect(catalog.list().filter((s) => s.source === "user").map((s) => s.id)).toEqual(["user/frontend"]);
  });

  it("reload swaps the snapshot: a changed body is selected after reload", () => {
    const hub = tmp("scoped-reload-");
    skill(hub, "x", "lint", "pathScope.include: [src/**]", "VERSION ONE");
    const catalog = new ScopedSkillCatalog([{ source: "nexus-hub", dir: hub }]);
    expect(catalog.select("src/a.ts").text).toContain("VERSION ONE");
    skill(hub, "x", "lint", "pathScope.include: [src/**]", "VERSION TWO");
    expect(catalog.select("src/a.ts").text).toContain("VERSION ONE");
    catalog.reload();
    expect(catalog.select("src/a.ts").text).toContain("VERSION TWO");
  });

  it("focusFromToolCall makes paths workspace-relative and ignores outside paths", () => {
    const ws = tmp("scoped-ws-");
    expect(focusFromToolCall(ws, { path: "src/a.ts" })).toBe("src/a.ts");
    expect(focusFromToolCall(ws, { path: path.join(ws, "docs", "b.md") })).toBe("docs/b.md");
    expect(focusFromToolCall(ws, { path: path.join(os.tmpdir(), "elsewhere.ts") })).toBeNull();
    expect(focusFromToolCall(ws, { command: "ls" })).toBeNull();
  });
});

describe("per-inference selection in a real headless session", () => {
  function setup() {
    const ws = tmp("scoped-run-");
    fs.mkdirSync(path.join(ws, "src", "ui"), { recursive: true });
    fs.mkdirSync(path.join(ws, "docs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "ui", "a.tsx"), "export const a = 1;\n");
    fs.writeFileSync(path.join(ws, "docs", "b.md"), "# b\n");
    const hub = tmp("scoped-run-hub-");
    skill(hub, "frontend", "frontend", "pathScope.include: [src/ui/**]", "FRONTEND SKILL BODY");
    skill(hub, "docs", "docs", "pathScope.include: [docs/**]", "DOCS SKILL BODY");
    const catalog = new ScopedSkillCatalog([{ source: "nexus-hub", dir: hub }]);
    return { ws, catalog };
  }

  /** A model that reads A, then B, then answers; it records each request's system message. */
  function scripted(paths: string[], seen: string[]): LLMClient {
    let turn = 0;
    return {
      checkHealth: async () => true,
      listModels: async () => [],
      async *streamChat(request: LLMChatRequest) {
        seen.push(String(request.messages[0]?.content ?? ""));
        const next = paths[turn++];
        yield {
          done: true,
          done_reason: "stop",
          message: {
            role: "assistant",
            content: next ? "" : "Done.",
            ...(next ? { tool_calls: [{ id: `c${turn}`, function: { name: "read_file", arguments: { path: next } } }] } : {}),
          },
        };
      },
    } as LLMClient;
  }

  it("activates and deactivates skills as the focus moves from A to B", async () => {
    const { ws, catalog } = setup();
    const seen: string[] = [];
    const tools = createHeadlessTools({}).filter((t) => t.name === "read_file");
    const result = await new HeadlessAgentSession(scripted(["src/ui/a.tsx", "docs/b.md"], seen), tools).run({
      task: "Read the files.",
      workdir: ws,
      model: "test-model",
      llmOptions: { num_ctx: 16384 },
      scopedSkills: (focus) => catalog.select(focus),
    });
    expect(result.finishReason).toBe("done");
    expect(seen).toHaveLength(3);
    // Turn 1: workspace root, nothing active.
    expect(seen[0]).not.toContain("SKILL BODY");
    // Turn 2: after reading A, only the frontend skill.
    expect(seen[1]).toContain("FRONTEND SKILL BODY");
    expect(seen[1]).not.toContain("DOCS SKILL BODY");
    // Turn 3: after reading B, frontend deactivated, docs active.
    expect(seen[2]).toContain("DOCS SKILL BODY");
    expect(seen[2]).not.toContain("FRONTEND SKILL BODY");
  });

  it("concurrent runs with different focus do not share the active set", async () => {
    const { ws, catalog } = setup();
    const tools = createHeadlessTools({}).filter((t) => t.name === "read_file");
    const seenA: string[] = [];
    const seenB: string[] = [];
    const run = (paths: string[], seen: string[]) =>
      new HeadlessAgentSession(scripted(paths, seen), tools).run({
        task: "Read.",
        workdir: ws,
        model: "test-model",
        llmOptions: { num_ctx: 16384 },
        scopedSkills: (focus) => catalog.select(focus),
      });
    await Promise.all([run(["src/ui/a.tsx"], seenA), run(["docs/b.md"], seenB)]);
    expect(seenA[1]).toContain("FRONTEND SKILL BODY");
    expect(seenA[1]).not.toContain("DOCS SKILL BODY");
    expect(seenB[1]).toContain("DOCS SKILL BODY");
    expect(seenB[1]).not.toContain("FRONTEND SKILL BODY");
  });
});
