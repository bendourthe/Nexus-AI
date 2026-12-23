import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { getLogger } from "../../../../modules/coding/utils/logger.js";
import { createHookBus } from "../../../../core/lifecycle/HookBus.js";
import { AgentLoop } from "../../../../modules/coding/tools/AgentLoop.js";
import { HeadlessAgentSession } from "../../../../modules/coding/runtime/HeadlessAgentSession.js";
import { LoopGuards } from "../../../../modules/coding/guardrails/LoopGuards.js";
import { makeOllamaClient, makeConversationManager, makeToolRegistry } from "../../../helpers/factories.js";

it.each(["stuck-1234", undefined])("both channels handle iteration halts consistently for session %s", async sessionId => {
  const hookBus = createHookBus();
  const loopGuards = new LoopGuards();
  const warning = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const events: unknown[] = [];
  hookBus.on("lifecycle.loop.halted", ({ at, ...event }) => {
    expect(at).toBeGreaterThan(0);
    events.push(event);
  });
  vi.spyOn(loopGuards, "recordIteration").mockReturnValue({
    action: "halt", guard: "iteration-ceiling", message: "Iteration cap",
  });
  const client = makeOllamaClient();
  const manager = makeConversationManager();
  manager.addUserMessage("Fix this bug");
  const model = "gemma4:12b";
  await new AgentLoop(client, manager, makeToolRegistry(), model, 5, undefined, undefined, undefined,
    { hookBus, sessionId, loopGuards }).run(() => {});
  expect(events).toHaveLength(sessionId ? 1 : 0);
  const workdir = await mkdtemp(join(tmpdir(), "nexus-halt-"));
  try {
    const result = await new HeadlessAgentSession(client, [], undefined, { loopGuards }).run({
      model, sessionId, hookBus, task: "Fix this bug", workdir, llmOptions: { num_ctx: 16384 },
    });
    expect(result.error).toBe("Iteration cap");
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
  const skipped = warning.mock.calls.filter(([message]) => message.includes("Skipping lifecycle.loop.halted"));
  warning.mockRestore();
  if (!sessionId) {
    expect(skipped).toHaveLength(2);
    expect(events).toHaveLength(0);
    return;
  }
  expect(skipped).toHaveLength(0);
  expect(events).toHaveLength(2);
  expect(events[0]).toEqual({ kind: "lifecycle.loop.halted", guard: "iteration-ceiling", sessionId, message: "Iteration cap" });
  expect(events[1]).toEqual(events[0]);
});
