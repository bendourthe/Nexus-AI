import { expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonFileSessionStore } from "./sessionStore.js";
import { CodingSessionManager } from "./sessionManager.js";

let home: string;
vi.mock("../../../../core/storage/paths.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../core/storage/paths.js")>(),
  nexusHome: () => home,
}));
vi.mock("../../../../modules/coding/llm/headlessOllamaClient.js", () => ({
  createHeadlessOllamaClient: () => { throw new Error("Offline"); },
}));

it("recovers the confirmed child after reconnect without creating a session on a failed save", async () => {
  home = await mkdtemp(join(tmpdir(), "nexus-reconnect-"));
  try {
    const file = join(home, "sessions.json");
    const store = new JsonFileSessionStore(file);
    const sessions = new CodingSessionManager({ store });
    const { sessionId } = sessions.start({ modelId: "qwen2.5-coder:7b" });
    const { key } = await sessions.restartFresh({ sessionId });
    const confirmation = { sessionId, key, text: "Keep this note." };
    vi.spyOn(store, "upsert").mockImplementationOnce(() => { throw new Error("Disk full"); });
    await expect(sessions.restartFresh(confirmation)).rejects.toThrow("Lessons saved");
    expect(sessions.size()).toBe(1);
    const { created } = await sessions.restartFresh(confirmation);
    expect(created).toBeTruthy();
    const reopen = () => new CodingSessionManager({ store: new JsonFileSessionStore(file) });
    const restored = reopen();
    expect((await restored.restartFresh({ sessionId, statusOnly: true })).created).toBe(created);
    expect(restored.size()).toBe(2);
    await restored.sendMessage(sessionId, "Continue here");
    expect((await reopen().restartFresh({ sessionId, statusOnly: true })).created).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("supports manual review without automatically creating a new session", async () => {
  const sessions = new CodingSessionManager();
  const { sessionId } = sessions.start({modelId: "qwen2.5-coder:7b"});
  expect((await sessions.restartFresh({sessionId})).text).toContain("no recorded steps");
  expect(sessions.size()).toBe(1);
  await expect(sessions.restartFresh({sessionId: "missing-id"})).rejects.toThrow();
});
it("offers restart after an identical call halt without replaying a confirmation", async () => {
  const sessions = new CodingSessionManager({agentRunner: async input => {
    input.hookBus?.emit({ kind:"lifecycle.loop.halted", sessionId:input.sessionId, guard:"identical-call", message:"Stopped", at:Date.now() });
    return [{kind:"done",finishReason:"error"}];
  }});
  const { sessionId } = sessions.start({modelId: "qwen2.5-coder:7b"});
  await sessions.sendMessage(sessionId,"Fix");
  expect((await sessions.restartFresh({sessionId,statusOnly:true})).offer).toBe(true);
  expect(sessions.size()).toBe(1);
});
