/**
 * v2.17.0 T044 (MT-49, DF-163) -- the idle scheduler is the curator worker's
 * only entry. (a) 100 ordinary agent turns with the curator enabled never
 * dispatch a curator-worker. (b) The production registration runs the real
 * curator-worker dispatch exactly once when idle and due, respects the
 * cadence, retries after a failure, is gated by `nexus.curator.enabled`,
 * and a second registration (restart) replaces the first instead of
 * doubling it.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../../modules/coding/tools/AgentLoop.js";
import {
  CURATOR_CADENCE_MS,
  CURATOR_IDLE_THRESHOLD_MS,
  registerCuratorIdleTask,
  stopCuratorIdleTask,
} from "../../modules/coding/agents/curatorIdleTask.js";
import type { SubAgentConfig, SubAgentResult } from "../../modules/coding/agents/types.js";
import {
  collectMessages,
  makeConversationManager,
  makeOllamaClient,
  makeToolRegistry,
} from "../helpers/factories.js";

afterEach(() => stopCuratorIdleTask());

const ok = (type: SubAgentConfig["type"]): SubAgentResult => ({ type, success: true, output: "", toolCallCount: 0, iterationsUsed: 1 });

describe("curator: no direct dispatch from the agent loop", () => {
  it("100 ordinary turns with the curator enabled never dispatch a curator-worker", async () => {
    const run = vi.fn(async (config: SubAgentConfig) => ok(config.type));
    const manager = makeConversationManager();
    const loop = new AgentLoop(
      makeOllamaClient("answer"), manager, makeToolRegistry(), "gemma3:27b",
      undefined, undefined, undefined, undefined,
      { sessionId: "sess-curator", subAgentManager: { run } as never, curatorWorkerEnabled: true },
    );
    const { postMessage } = collectMessages();
    for (let i = 0; i < 100; i += 1) {
      manager.addUserMessage(`turn ${i}`);
      await loop.run(postMessage);
    }
    expect(run.mock.calls.filter(([config]) => config.type === "curator-worker")).toHaveLength(0);
  });
});

describe("curator: idle scheduler is the production entry", () => {
  function clock() {
    let now = 1_000_000;
    const ticks: (() => void)[] = [];
    return {
      get now() {
        return now;
      },
      advance(ms: number) {
        now += ms;
      },
      options: {
        now: () => now,
        setInterval: (cb: () => void) => (ticks.push(cb), ticks.length),
        clearInterval: () => undefined,
      },
    };
  }

  it("runs the real curator-worker dispatch once when idle and due, then waits for the cadence", async () => {
    const c = clock();
    const run = vi.fn(async (config: SubAgentConfig) => ok(config.type));
    const scheduler = registerCuratorIdleTask({ enabled: true, subAgentManager: { run }, schedulerOptions: c.options })!;
    expect(scheduler).not.toBeNull();

    c.advance(CURATOR_IDLE_THRESHOLD_MS - 1);
    await scheduler.tick();
    expect(run).not.toHaveBeenCalled();

    c.advance(2);
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].type).toBe("curator-worker");

    c.advance(CURATOR_CADENCE_MS - 10);
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);

    c.advance(20);
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("user activity defers the curator", async () => {
    const c = clock();
    const run = vi.fn(async (config: SubAgentConfig) => ok(config.type));
    const scheduler = registerCuratorIdleTask({ enabled: true, subAgentManager: { run }, schedulerOptions: c.options })!;
    c.advance(CURATOR_IDLE_THRESHOLD_MS + 1);
    scheduler.notifyActivity();
    await scheduler.tick();
    expect(run).not.toHaveBeenCalled();
  });

  it("a failed pass does not advance the cadence, so the next idle tick retries", async () => {
    const c = clock();
    let calls = 0;
    const run = vi.fn(async (config: SubAgentConfig): Promise<SubAgentResult> => {
      calls += 1;
      return calls === 1 ? { ...ok(config.type), success: false, error: "disk full" } : ok(config.type);
    });
    const scheduler = registerCuratorIdleTask({ enabled: true, subAgentManager: { run }, schedulerOptions: c.options })!;
    c.advance(CURATOR_IDLE_THRESHOLD_MS + 1);
    await scheduler.tick();
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(2);
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("is off when nexus.curator.enabled is false", () => {
    const run = vi.fn();
    expect(registerCuratorIdleTask({ enabled: false, subAgentManager: { run } })).toBeNull();
  });

  it("registering again (restart) replaces the scheduler instead of doubling the worker", async () => {
    const c = clock();
    const runA = vi.fn(async (config: SubAgentConfig) => ok(config.type));
    const runB = vi.fn(async (config: SubAgentConfig) => ok(config.type));
    const first = registerCuratorIdleTask({ enabled: true, subAgentManager: { run: runA }, schedulerOptions: c.options })!;
    const stop = vi.spyOn(first, "stop");
    const second = registerCuratorIdleTask({ enabled: true, subAgentManager: { run: runB }, schedulerOptions: c.options })!;
    expect(stop).toHaveBeenCalledTimes(1);
    c.advance(CURATOR_IDLE_THRESHOLD_MS + 1);
    await second.tick();
    expect(runB).toHaveBeenCalledTimes(1);
    expect(runA).not.toHaveBeenCalled();
  });
});
