import { describe, it, expect, beforeEach } from "vitest";
import { AgentLoop, type PathScopedSkillSource } from "../../../modules/coding/tools/AgentLoop.js";
import {
  InProcessHookBus,
  type LifecycleEvent,
} from "../../../core/lifecycle/HookBus.js";
import type { ConversationManager } from "../../../modules/coding/chat/ConversationManager.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import {
  collectMessages,
  makeConversationManager as makeManager,
  makeMultiResponseOllamaClient as makeMultiClient,
  makeOllamaClient as makeClient,
  makeToolRegistry as makeRegistry,
} from "../../helpers/factories.js";

/**
 * v1.1.0 Phase 4.3 -- AgentLoop lifecycle-event integration tests.
 *
 * Confirms that the loop emits the expected lifecycle stream around a
 * synthetic session. The exact event count varies with the test
 * scenario, but the bracketing rules are invariant: every run is
 * book-ended by `session.start` and `session.stop`; every tool call
 * is bracketed by `tool.pre` and `tool.post`.
 */

const toolCallText =
  '<|tool_call>call:read_file{path:<|"|>src/extension.ts<|"|>}<tool_call|>';

describe("AgentLoop -- HookBus integration (Phase 4.3)", () => {
  let manager: ConversationManager;
  let registry: ToolRegistry;

  beforeEach(() => {
    manager = makeManager();
    registry = makeRegistry();
  });

  it("emits session.start then session.stop around a no-tool turn", async () => {
    const client = makeClient("Here is my answer.");
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));

    const loop = new AgentLoop(
      client,
      manager,
      registry,
      "gemma3:27b",
      undefined,
      undefined,
      undefined,
      undefined,
      { sessionId: "sess-test-1", hookBus },
    );
    const { postMessage } = collectMessages();
    await loop.run(postMessage);

    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe("lifecycle.session.start");
    // v1.4.0 Phase 8 (gap 5.4.P3.T): session.reflection now fires once at the
    // very end, immediately after session.stop. The run is still bracketed by
    // start ... stop; reflection is the trailing session-end signal.
    expect(kinds).toContain("lifecycle.session.stop");
    expect(kinds[kinds.length - 1]).toBe("lifecycle.session.reflection");

    const start = events[0] as Extract<
      LifecycleEvent,
      { kind: "lifecycle.session.start" }
    >;
    expect(start.sessionId).toBe("sess-test-1");
    expect(start.modelId).toBe("gemma3:27b");
    const stop = events.find(
      (e) => e.kind === "lifecycle.session.stop",
    ) as Extract<LifecycleEvent, { kind: "lifecycle.session.stop" }>;
    expect(stop.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("brackets a tool call with tool.pre and tool.post", async () => {
    const client = makeMultiClient([toolCallText, "Done."]);
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));

    const loop = new AgentLoop(
      client,
      manager,
      registry,
      "gemma3:27b",
      undefined,
      undefined,
      undefined,
      undefined,
      { sessionId: "sess-test-2", hookBus },
    );
    const { postMessage } = collectMessages();
    await loop.run(postMessage);

    const kinds = events.map((e) => e.kind);
    const preIdx = kinds.indexOf("lifecycle.tool.pre");
    const postIdx = kinds.indexOf("lifecycle.tool.post");
    expect(preIdx).toBeGreaterThan(-1);
    expect(postIdx).toBeGreaterThan(preIdx);

    const pre = events[preIdx] as Extract<
      LifecycleEvent,
      { kind: "lifecycle.tool.pre" }
    >;
    expect(pre.sessionId).toBe("sess-test-2");
    expect(typeof pre.toolName).toBe("string");
    expect(pre.toolName.length).toBeGreaterThan(0);

    const post = events[postIdx] as Extract<
      LifecycleEvent,
      { kind: "lifecycle.tool.post" }
    >;
    expect(post.ok).toBeDefined();
    expect(post.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("does not emit when no hookBus is provided (legacy behavior)", async () => {
    const client = makeClient("Here is my answer.");
    const loop = new AgentLoop(
      client,
      manager,
      registry,
      "gemma3:27b",
      undefined,
      undefined,
      undefined,
      undefined,
      { sessionId: "sess-no-bus" },
    );
    const { postMessage } = collectMessages();
    // Should complete without throwing -- the hookBus path is gated.
    await expect(loop.run(postMessage)).resolves.not.toThrow();
  });
});

describe("AgentLoop -- session.reflection + path-scoped skills (Phase 8)", () => {
  let manager: ConversationManager;
  let registry: ToolRegistry;

  beforeEach(() => {
    manager = makeManager();
    registry = makeRegistry();
  });

  it("emits lifecycle.session.reflection at session end with transcript + filesWritten (gap 5.4.P3.T)", async () => {
    const client = makeClient("Here is my answer.");
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));

    const loop = new AgentLoop(
      client, manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      { sessionId: "sess-reflect", hookBus },
    );
    const { postMessage } = collectMessages();
    await loop.run(postMessage);

    const reflection = events.find((e) => e.kind === "lifecycle.session.reflection") as Extract<
      LifecycleEvent,
      { kind: "lifecycle.session.reflection" }
    >;
    expect(reflection).toBeDefined();
    expect(reflection.sessionId).toBe("sess-reflect");
    expect(typeof reflection.transcript).toBe("string");
    expect(Array.isArray(reflection.filesWritten)).toBe(true);
    expect(reflection.modelId).toBe("gemma3:27b");
    // The reflection fires after the stop event (session-end handler).
    const kinds = events.map((e) => e.kind);
    expect(kinds.lastIndexOf("lifecycle.session.reflection")).toBeGreaterThan(
      kinds.lastIndexOf("lifecycle.session.stop"),
    );
  });

  it("reevaluateSkillsForPath emits skill.entry for newly-active path-scoped skills (gap 5.2.P3.Q)", async () => {
    const client = makeClient("answer");
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));
    const catalog: PathScopedSkillSource = {
      reevaluatePathScope: (p) =>
        p === "src/api/server.ts"
          ? [{ id: "api-skill", provenance: { source: "user" } }]
          : [],
    };

    const loop = new AgentLoop(
      client, manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      { sessionId: "sess-scope", hookBus, skillCatalog: catalog },
    );

    const ids = loop.reevaluateSkillsForPath("src/api/server.ts");
    expect(ids).toEqual(["api-skill"]);
    expect(loop.getActivePathScopedSkillIds()).toEqual(["api-skill"]);

    const entry = events.find((e) => e.kind === "lifecycle.skill.entry") as Extract<
      LifecycleEvent,
      { kind: "lifecycle.skill.entry" }
    >;
    expect(entry).toBeDefined();
    expect(entry.skillId).toBe("api-skill");
    expect(entry.namespace).toBe("user");

    // Switching focus to an out-of-scope path clears the active set; the
    // previously-active skill is not re-emitted on the next match.
    expect(loop.reevaluateSkillsForPath("docs/readme.md")).toEqual([]);
  });

  it("reevaluates path-scoped skills at run start via activeEditPathProvider (gap 5.2.P3.Q)", async () => {
    const client = makeClient("answer");
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));
    const catalog: PathScopedSkillSource = {
      reevaluatePathScope: () => [{ id: "focus-skill", provenance: { source: "user" } }],
    };

    const loop = new AgentLoop(
      client, manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      {
        sessionId: "sess-provider",
        hookBus,
        skillCatalog: catalog,
        activeEditPathProvider: () => "src/index.ts",
      },
    );
    const { postMessage } = collectMessages();
    await loop.run(postMessage);

    expect(loop.getActivePathScopedSkillIds()).toEqual(["focus-skill"]);
    const entry = events.find(
      (e) => e.kind === "lifecycle.skill.entry" && e.skillId === "focus-skill",
    );
    expect(entry).toBeDefined();
  });

  // v2.17.0 T045 (DF-249): the active skills' bodies reach every request for
  // the focus at that moment, and leave it when the focus moves away.
  it("places path-scoped skill bodies in each request for the current focus", async () => {
    const client = makeMultiClient([toolCallText, "answer"]);
    let focus = "src/ui/a.tsx";
    const catalog: PathScopedSkillSource = {
      reevaluatePathScope: (p) => (p?.startsWith("src/ui/") ? [{ id: "nexus-hub/frontend", provenance: { source: "nexus-hub" } }] : []),
      scopedText: (p) => (p?.startsWith("src/ui/") ? "# Path-scoped skills\nFRONTEND BODY" : ""),
    };
    const loop = new AgentLoop(
      client, manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      { sessionId: "sess-body", skillCatalog: catalog, activeEditPathProvider: () => focus },
    );
    const calls = (client.streamChat as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const { postMessage } = collectMessages();
    // Move the focus away after the first request is sent.
    const original = client.streamChat;
    let n = 0;
    (client as { streamChat: unknown }).streamChat = (...args: unknown[]) => {
      n += 1;
      if (n === 1) focus = "docs/readme.md";
      return (original as (...a: unknown[]) => unknown)(...args);
    };
    await loop.run(postMessage);
    const systemOf = (i: number): string => {
      const req = calls[i]?.[0] as { messages: { role: string; content: string }[] };
      return req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    };
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(systemOf(0)).toContain("FRONTEND BODY");
    expect(systemOf(1)).not.toContain("FRONTEND BODY");
    // Nothing was written into the stored conversation.
    expect(manager.getHistory().some((m) => m.content.includes("FRONTEND BODY"))).toBe(false);
  });

  // v2.17.0 T044 (DF-210): the full per-run sequence with the live session id.
  it("emits start, user.prompt, end, stop and reflection with the current conversation id", async () => {
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));
    let sid = "sess-one";
    const loop = new AgentLoop(
      makeClient("answer"), manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      { sessionId: "stale", sessionIdProvider: () => sid, hookBus },
    );
    manager.addUserMessage("please fix the bug");
    const { postMessage } = collectMessages();
    await loop.run(postMessage);
    expect(events.map((e) => e.kind)).toEqual([
      "lifecycle.session.start",
      "lifecycle.user.prompt",
      "lifecycle.session.end",
      "lifecycle.session.stop",
      "lifecycle.session.reflection",
    ]);
    expect(events.every((e) => "sessionId" in e && e.sessionId === "sess-one")).toBe(true);
    const prompt = events.find((e) => e.kind === "lifecycle.user.prompt");
    expect(prompt && "message" in prompt ? prompt.message : "").toBe("please fix the bug");

    // After the conversation changes (cleared / loaded), events carry the new id.
    sid = "sess-two";
    events.length = 0;
    manager.addUserMessage("next");
    await loop.run(postMessage);
    expect(new Set(events.map((e) => ("sessionId" in e ? e.sessionId : "")))).toEqual(new Set(["sess-two"]));
  });

  it("brackets a sub-agent dispatch even when it throws", async () => {
    const hookBus = new InProcessHookBus();
    const events: LifecycleEvent[] = [];
    hookBus.onAny((ev) => events.push(ev));
    const loop = new AgentLoop(
      makeClient("answer"), manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      {
        sessionId: "sess-sub",
        hookBus,
        subAgentManager: { run: async () => { throw new Error("worker crashed"); } } as never,
      },
    );
    const { postMessage } = collectMessages();
    await expect(
      loop.spawnSubAgent({ type: "verification", maxIterations: 1, userRequest: "x", modifiedFiles: [], recentToolResults: [] }, postMessage),
    ).rejects.toThrow("worker crashed");
    const sub = events.filter((e) => e.kind.startsWith("lifecycle.subagent"));
    expect(sub.map((e) => e.kind)).toEqual(["lifecycle.subagent.start", "lifecycle.subagent.stop"]);
    expect(sub[1] && "ok" in sub[1] ? sub[1].ok : true).toBe(false);
  });

  it("reevaluateSkillsForPath is a no-op without a wired catalog", () => {
    const client = makeClient("answer");
    const loop = new AgentLoop(
      client, manager, registry, "gemma3:27b",
      undefined, undefined, undefined, undefined,
      { sessionId: "sess-nocat" },
    );
    expect(loop.reevaluateSkillsForPath("anything")).toEqual([]);
    expect(loop.getActivePathScopedSkillIds()).toEqual([]);
  });
});
