import { afterEach, describe, expect, it } from "vitest";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
import { createChatIpcClient } from "../src/modules/chat/chatIpcClient";

afterEach(clearInvokeOverride);
const started = { kind: "started" };
const done = { kind: "done", finishReason: "stop" };
const envelope = (sequence: number, event: unknown, overrides = {}) => ({ version: 1, sessionId: "session", runId: "run", turnId: "turn", sequence, event, ...overrides });

describe("Chat stream client contract", () => {
  it.each([
    envelope(1, { kind: "token", text: "wrong session" }, { sessionId: "other" }),
    envelope(3, { kind: "token", text: "missing sequence" }),
    envelope(1, { kind: "token", text: "wrong run" }, { runId: "other" }),
    envelope(1, { kind: "toolCallHeader", callId: "tool", name: "write_file" }),
  ])("refuses a malformed or foreign frame and cancels only through Chat", async (badFrame) => {
    const methods: string[] = [];
    setInvokeOverride(async (_command, args) => {
      const method = String(args?.method); methods.push(method);
      if (method === "chat.session.cancel") return { sessionId: "session", cancelled: true };
      const channel = args?.onEvent as { onmessage: (frame: unknown) => void };
      channel.onmessage(envelope(0, started)); channel.onmessage(badFrame);
      return { sessionId: "session", events: [started, done] };
    });
    await expect(createChatIpcClient().sendMessage({ sessionId: "session", message: "hello" })).rejects.toThrow(/identity or order/);
    expect(methods).toContain("chat.session.cancel");
    expect(methods.some((method) => method.startsWith("coding."))).toBe(false);
  });

  it("refuses a final batch that appends text after terminal delivery", async () => {
    setInvokeOverride(async (_command, args) => {
      const channel = args?.onEvent as { onmessage: (frame: unknown) => void };
      channel.onmessage(envelope(0, started)); channel.onmessage(envelope(1, done));
      return { sessionId: "session", events: [started, done, { kind: "token", text: "late" }] };
    });
    await expect(createChatIpcClient().sendMessage({ sessionId: "session", message: "hello" })).rejects.toThrow(/did not match/);
  });

  it("does not start an already-cancelled request", async () => {
    let calls = 0; setInvokeOverride(async () => { calls += 1; return {}; });
    await expect(createChatIpcClient().sendMessage({ sessionId: "session", message: "hello" }, { signal: AbortSignal.abort() })).rejects.toThrow(/aborted/);
    expect(calls).toBe(0);
  });

  it("rebinds an early cancellation to the owned run when its start frame arrives", async () => {
    const controller = new AbortController(); const cancellations: unknown[] = [], shown: unknown[] = [];
    setInvokeOverride(async (_command, args) => {
      if (args?.method === "chat.session.cancel") { cancellations.push(args.params); return { sessionId: "session", cancelled: true }; }
      controller.abort();
      const channel = args?.onEvent as { onmessage: (frame: unknown) => void };
      channel.onmessage(envelope(0, started));
      const aborted = { kind: "done", finishReason: "aborted" };
      channel.onmessage(envelope(1, aborted));
      return { sessionId: "session", events: [started, aborted] };
    });
    await createChatIpcClient().sendMessage({ sessionId: "session", message: "hello" }, { signal: controller.signal, onEvent: (frame) => shown.push(frame) });
    expect(cancellations).toContainEqual({ sessionId: "session", runId: "run" });
    expect(shown).toEqual([]);
  });
});
