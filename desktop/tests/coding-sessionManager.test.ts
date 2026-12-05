import { describe, expect, it, vi } from "vitest";
import type { AgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";

function makeMgr(): CodingSessionManager {
  let counter = 0;
  return new CodingSessionManager({
    now: () => new Date("2026-05-17T11:00:00Z"),
    idFactory: () => `sess-${++counter}`,
  });
}

describe("CodingSessionManager", () => {
  it("starts a session, returning a stable id + ISO createdAt + resolved family", () => {
    const mgr = makeMgr();
    const reply = mgr.start({ modelId: "qwen2.5-coder:7b" });
    expect(reply).toEqual({
      sessionId: "sess-1",
      modelId: "qwen2.5-coder:7b",
      family: "qwen",
      createdAt: "2026-05-17T11:00:00.000Z",
    });
    expect(mgr.size()).toBe(1);
  });

  it("rejects unknown model ids", () => {
    const mgr = makeMgr();
    expect(() => mgr.start({ modelId: "totally-fake" })).toThrow(
      /Unknown model id/,
    );
  });

  it("uses the supplied title (trimmed), falling back to a derived label", () => {
    const mgr = makeMgr();
    const a = mgr.start({
      modelId: "gemma4:e4b",
      title: "  Refactor PromptBuilder  ",
    });
    const b = mgr.start({ modelId: "gemma4:e4b" });
    const list = mgr.list().sessions;
    expect(list.find((s) => s.sessionId === a.sessionId)?.title).toBe(
      "Refactor PromptBuilder",
    );
    expect(list.find((s) => s.sessionId === b.sessionId)?.title).toBe(
      "New session",
    );
  });

  it("sendMessage emits the full event union and increments messageCount", async () => {
    const mgr = makeMgr();
    const { sessionId } = mgr.start({ modelId: "llama3.1:8b" });
    const events = await mgr.sendMessage(sessionId, "Hello agent");
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual([
      "token",
      "toolCallHeader",
      "toolCallArgDelta",
      "toolCallComplete",
      "done",
    ]);
    expect(mgr.list().sessions[0]?.messageCount).toBe(1);
  });

  it("sendMessage carries the family name through to the tool result payload", async () => {
    const mgr = makeMgr();
    const { sessionId } = mgr.start({ modelId: "deepseek-coder:6.7b" });
    const events = await mgr.sendMessage(sessionId, "ping");
    const complete = events.find((e) => e.kind === "toolCallComplete");
    if (complete?.kind !== "toolCallComplete")
      throw new Error("missing complete event");
    expect(complete.result).toContain("deepseek");
  });

  it("cancel reports the first-cancel flag and is idempotent afterwards", () => {
    const mgr = makeMgr();
    const { sessionId } = mgr.start({ modelId: "gemma4:e4b" });
    const first = mgr.cancel(sessionId);
    expect(first).toEqual({ sessionId, cancelled: true });
    const second = mgr.cancel(sessionId);
    expect(second).toEqual({ sessionId, cancelled: false });
  });

  it("cancel / sendMessage / resume reject unknown sessionIds", async () => {
    const mgr = makeMgr();
    expect(() => mgr.cancel("nope")).toThrow(/unknown sessionId/);
    await expect(mgr.sendMessage("nope", "m")).rejects.toThrow(
      /unknown sessionId/,
    );
    expect(() => mgr.resume("nope")).toThrow(/unknown sessionId/);
  });

  it("list returns a summary per live session", async () => {
    const mgr = makeMgr();
    const a = mgr.start({ modelId: "gemma4:e4b" });
    const b = mgr.start({ modelId: "qwen2.5:7b" });
    await mgr.sendMessage(a.sessionId, "m1");
    const list = mgr
      .list()
      .sessions.map((s) => s.sessionId)
      .sort();
    expect(list).toEqual([a.sessionId, b.sessionId].sort());
  });

  it("resume returns the current session summary", async () => {
    const mgr = makeMgr();
    const a = mgr.start({ modelId: "qwen2.5:7b" });
    await mgr.sendMessage(a.sessionId, "first");
    await mgr.sendMessage(a.sessionId, "second");
    const { session } = mgr.resume(a.sessionId);
    expect(session.messageCount).toBe(2);
    expect(session.family).toBe("qwen");
  });

  it("uses a default id factory and clock when none are injected", () => {
    const mgr = new CodingSessionManager();
    const reply = mgr.start({ modelId: "gemma4:e4b" });
    expect(reply.sessionId).toMatch(/[0-9a-f-]{8,}/);
    expect(reply.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("serializes concurrent sendMessage on the same session", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let started = 0;
    const mgr = new CodingSessionManager({
      now: () => new Date("2026-05-17T11:00:00Z"),
      idFactory: () => "sess-lock",
      agentRunner: async (input) => {
        started += 1;
        order.push(`start:${input.message}`);
        if (started === 1) await firstGate;
        order.push(`end:${input.message}`);
        return [{ kind: "done", finishReason: "stop" }];
      },
    });
    const { sessionId } = mgr.start({ modelId: "gemma4:e4b" });
    const a = mgr.sendMessage(sessionId, "one");
    const b = mgr.sendMessage(sessionId, "two");
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(["start:one"]);
    releaseFirst();
    await Promise.all([a, b]);
    expect(order).toEqual(["start:one", "end:one", "start:two", "end:two"]);
    expect(mgr.list().sessions[0]?.messageCount).toBe(2);
  });

  it("resume returns stored assistant text from token events", async () => {
    const mgr = makeMgr();
    const { sessionId } = mgr.start({ modelId: "gemma4:e4b" });
    await mgr.sendMessage(sessionId, "Hello agent");
    const resumed = mgr.resume(sessionId);
    expect(resumed.messages).toEqual(["Hello agent"]);
    expect(resumed.turns).toEqual([
      expect.objectContaining({
        prompt: "Hello agent",
        assistantText: "Acknowledged: Hello agent",
        tokensEstimated: true,
      }),
    ]);
  });

  it("persists reported usage from a done event without estimating", async () => {
    const mgr = new CodingSessionManager({
      now: () => new Date("2026-05-17T11:00:00Z"),
      idFactory: () => "sess-usage",
      agentRunner: async () => [
        { kind: "token", text: "ok" },
        {
          kind: "done",
          finishReason: "stop",
          inputTokens: 40,
          reasoningTokens: 2,
          outputTokens: 10,
        },
      ],
    });
    const { sessionId } = mgr.start({ modelId: "gemma4:e4b" });
    await mgr.sendMessage(sessionId, "hi");
    expect(mgr.resume(sessionId).turns[0]).toEqual({
      prompt: "hi",
      assistantText: "ok",
      turnId: expect.any(String),
      runId: expect.any(String),
      status: "complete",
      finishReason: "stop",
      inputTokens: 40,
      reasoningTokens: 2,
      outputTokens: 10,
      tokensEstimated: false,
      requestUsage: {
        version: 1,
        inputTokens: 40,
        reasoningTokens: 2,
        outputTokens: 10,
        provenance: { accuracy: "exact", source: "provider" },
        raw: { inputTokens: 40, reasoningTokens: 2, outputTokens: 10 },
      },
      userMessageUsage: {
        version: 1,
        inputTokens: 1,
        reasoningTokens: null,
        outputTokens: null,
        provenance: { accuracy: "estimated", source: "estimate" },
      },
      assistantMessageUsage: {
        version: 1,
        inputTokens: null,
        reasoningTokens: null,
        outputTokens: 1,
        provenance: { accuracy: "estimated", source: "estimate" },
      },
      createdAt: "2026-05-17T11:00:00.000Z",
    });
  });

  it("persists redacted explicit reasoning separately from assistant output", async () => {
    const mgr = new CodingSessionManager({
      now: () => new Date("2026-05-17T11:00:00Z"),
      idFactory: () => "sess-reasoning",
      agentRunner: async () => [
        {
          kind: "reasoning_delta",
          text:
            "Check " +
            ["gh", "p_abcdefghijklmnopqrstuvwxyz1234567890"].join(""),
        },
        { kind: "token", text: "Safe answer" },
        { kind: "done", finishReason: "stop", reasoningTokens: 4 },
      ],
    });
    const { sessionId } = mgr.start({ modelId: "gemma4:e4b" });
    await mgr.sendMessage(sessionId, "hi");
    const turn = mgr.resume(sessionId).turns[0];
    expect(turn?.assistantText).toBe("Safe answer");
    expect(turn?.reasoningText).toContain("<redacted>");
    expect(turn?.reasoningText).not.toContain("ghp_");
  });

  it("renames and deletes a session", async () => {
    const mgr = makeMgr();
    const { sessionId } = mgr.start({
      modelId: "gemma4:e4b",
      title: "Old title",
    });
    const renamed = mgr.rename(sessionId, "  New title  ");
    expect(renamed.session.title).toBe("New title");
    expect(mgr.list().sessions[0]?.title).toBe("New title");
    expect(mgr.delete(sessionId)).toEqual({ sessionId, deleted: true });
    expect(mgr.list().sessions).toEqual([]);
    expect(() => mgr.resume(sessionId)).toThrow(/unknown sessionId/);
  });
});


describe("CodingSessionManager bound tool approvals", () => {
  async function pendingRun() {
    let effects = 0;
    const manager = new CodingSessionManager({
      approvalTimeoutMs: 60_000,
      agentRunner: async (input) => {
        const approved = await input.confirm?.("write_file", "Write approved.txt?", "One fixture write.", { path: "approved.txt", content: "fixture" });
        if (approved) effects += 1;
        return [{ kind: "done", finishReason: input.signal?.aborted ? "aborted" : "done" }];
      },
    });
    const { sessionId } = manager.start({ modelId: "gemma4:e4b" });
    const run = manager.sendMessage(sessionId, "write fixture");
    let requests: Awaited<ReturnType<typeof manager.pendingApprovals>> = [];
    await vi.waitFor(async () => {
      requests = await manager.pendingApprovals(sessionId);
      expect(requests.length).toBe(1);
    });
    return { manager, sessionId, run, request: requests[0]!, effects: () => effects };
  }

  it("requires the exact session, run, request and argument binding and consumes approval once", async () => {
    const active = await pendingRun();
    const decision = { sessionId: active.sessionId, requestId: active.request.requestId, runId: active.request.runId, argumentHash: active.request.argumentHash, approved: true };
    expect(active.effects()).toBe(0);
    expect(active.manager.resolveApproval({ ...decision, argumentHash: "0".repeat(64) }).accepted).toBe(false);
    expect(active.manager.resolveApproval({ ...decision, sessionId: "other-session" }).accepted).toBe(false);
    expect(active.manager.resolveApproval({ ...decision, runId: "other-run" }).accepted).toBe(false);
    expect(active.effects()).toBe(0);
    expect(active.manager.resolveApproval(decision).accepted).toBe(true);
    expect(active.manager.resolveApproval(decision).accepted).toBe(false);
    await active.run;
    expect(active.effects()).toBe(1);
    expect(await active.manager.pendingApprovals(active.sessionId)).toEqual([]);
  });

  it("rejects without effects and cannot replay the rejected request", async () => {
    const active = await pendingRun();
    const decision = { sessionId: active.sessionId, requestId: active.request.requestId, runId: active.request.runId, argumentHash: active.request.argumentHash, approved: false };
    expect(active.manager.resolveApproval(decision).accepted).toBe(true);
    await active.run;
    expect(active.effects()).toBe(0);
    expect(active.manager.resolveApproval({ ...decision, approved: true }).accepted).toBe(false);
  });

  it("cancels a pending approval and invalidates a later approve", async () => {
    const active = await pendingRun();
    active.manager.cancel(active.sessionId);
    expect(active.manager.resolveApproval({ sessionId: active.sessionId, requestId: active.request.requestId, runId: active.request.runId, argumentHash: active.request.argumentHash, approved: true }).accepted).toBe(false);
    const events = await active.run;
    expect(active.effects()).toBe(0);
    expect(events.at(-1)).toMatchObject({ kind: "done", finishReason: "aborted" });
  });

  it("rejects outstanding requests on host disconnect", async () => {
    const active = await pendingRun();
    active.manager.disconnectApprovals();
    await active.run;
    expect(active.effects()).toBe(0);
    expect(await active.manager.pendingApprovals(active.sessionId)).toEqual([]);
  });

  it("expires approvals without granting access when no host responds", async () => {
    vi.useFakeTimers();
    try {
      let approved = false;
      const manager = new CodingSessionManager({ approvalTimeoutMs: 500, agentRunner: async (input) => {
        approved = await input.confirm!("write_file", "Write fixture?", "", { path: "fixture" });
        return [{ kind: "done", finishReason: "done" }];
      } });
      const { sessionId } = manager.start({ modelId: "gemma4:e4b" });
      const run = manager.sendMessage(sessionId, "fixture");
      await vi.advanceTimersByTimeAsync(0);
      expect((await manager.pendingApprovals(sessionId)).length).toBe(1);
      await vi.advanceTimersByTimeAsync(501);
      await run;
      expect(approved).toBe(false);
      expect(await manager.pendingApprovals(sessionId)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("forwards durable prior turns and per-request context/reply limits to the actual runner port", async () => {
  const seen: Parameters<AgentRunner>[0][] = [];
  const manager = new CodingSessionManager({ agentRunner: async (input) => {
    seen.push(input);
    return [{ kind: "token", text: "Prior assistant canary" }, { kind: "done", finishReason: "done" }];
  } });
  const { sessionId } = manager.start({ modelId: "gemma4:e4b" });
  await manager.sendMessage(sessionId, "Prior user canary");
  await manager.sendMessage(sessionId, "Current user canary", { contextWindowTokens: 8_192, replyTokenLimit: 128 });
  expect(seen[1]?.priorMessages).toEqual([
    { role: "user", content: "Prior user canary" }, { role: "assistant", content: "Prior assistant canary" },
  ]);
  expect(seen[1]?.llmOptions).toMatchObject({ num_ctx: 8_192, num_predict: 128 });
});
