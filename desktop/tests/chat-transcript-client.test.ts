import { afterEach, describe, expect, it } from "vitest";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
import { createChatIpcClient } from "../src/modules/chat/chatIpcClient";
import { TranscriptOwnerSchema } from "../../core/chat/transcript";

afterEach(clearInvokeOverride);
const owner = TranscriptOwnerSchema.parse({ rootChatId: "chat", chatId: "chat", parentChatId: null, parentMessageId: null, continuationId: "continuation", activeLeafChatId: "chat", familyRevision: 0, revision: 1 });
const started = { kind: "started" }, done = { kind: "done", finishReason: "stop" };
function deliver(args: Record<string, unknown> | undefined, sequence: number, event: unknown, transcriptOwner: typeof owner | undefined) {
  const channel = args?.onEvent;
  if (!channel || typeof channel !== "object" || !("onmessage" in channel) || typeof channel.onmessage !== "function") throw new Error("Missing IPC stream channel");
  channel.onmessage({ version: 1, sessionId: "session", runId: "run", turnId: "turn", sequence, event, ...(transcriptOwner ? { transcriptOwner } : {}) });
}

describe("Chat transcript metadata boundary", () => {
  it("retains a stable transcript owner and forwards the durable user message id", async () => {
    const requests: unknown[] = [];
    setInvokeOverride(async (_command, args) => {
      requests.push(args?.params);
      deliver(args, 0, started, owner); deliver(args, 1, done, owner);
      return { sessionId: "session", events: [started, done], transcriptOwner: owner };
    });
    const response = await createChatIpcClient().sendMessage({ sessionId: "session", message: "Question", userMessageId: "durable-user" });
    expect(response.transcriptOwner).toEqual(owner);
    expect(requests).toContainEqual({ sessionId: "session", message: "Question", userMessageId: "durable-user" });
  });

  it.each([
    { first: owner, second: undefined },
    { first: undefined, second: owner },
    { first: owner, second: { ...owner, revision: 2 } },
    { first: owner, second: { ...owner, continuationId: "other" } },
  ])("rejects changing or disappearing transcript ownership %#", async ({ first, second }) => {
    const methods: unknown[] = [];
    setInvokeOverride(async (_command, args) => {
      methods.push(args?.method);
      if (args?.method === "chat.session.cancel") return { sessionId: "session", cancelled: true };
      deliver(args, 0, started, first); deliver(args, 1, done, second);
      return { sessionId: "session", events: [started, done], ...(first ? { transcriptOwner: first } : {}) };
    });
    await expect(createChatIpcClient().sendMessage({ sessionId: "session", message: "Question" })).rejects.toThrow(/transcript revision/);
    expect(methods).toContain("chat.session.cancel");
  });

  it("rejects a final batch with a different durable revision", async () => {
    setInvokeOverride(async (_command, args) => {
      deliver(args, 0, started, owner); deliver(args, 1, done, owner);
      return { sessionId: "session", events: [started, done], transcriptOwner: { ...owner, revision: 2 } };
    });
    await expect(createChatIpcClient().sendMessage({ sessionId: "session", message: "Question" })).rejects.toThrow(/did not match/);
  });
});
