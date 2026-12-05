// v2.17.0 T112 (DF-299): the production Chat explorer client must forward the message id,
// transcript owner and turn state, or the sidecar rejects every Chat turn as not durable.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
const ipcCall = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
  calls.push({ method, params });
  return { ok: true as const, value: { id: params.id ?? "generated", chatId: params.chatId, role: params.role, content: params.content, createdAt: 1 } };
});
vi.mock("../src/lib/ipc", () => ({
  ipcCall: (...args: unknown[]) => ipcCall(...(args as [string, Record<string, unknown>])),
}));

import { createIpcChatExplorerClient } from "../src/modules/chat/ipcChatExplorerClient";
import { ChatExplorerAppendMessageRequest } from "../sidecar/src/protocol";

beforeEach(() => {
  calls.length = 0;
});

describe("IPC Chat explorer client appendMessage", () => {
  it("sends the page's message id, owner and turn state in a request the sidecar accepts", async () => {
    const owner = { rootChatId: "chat-1", chatId: "chat-1", parentChatId: null, parentMessageId: null, continuationId: "cont-1", activeLeafChatId: "chat-1", familyRevision: 0, revision: 3 };
    const turnState = { version: 1, sessionId: "s-1", runId: "r-1", turnId: "t-1", sequence: 4, status: "complete", finishReason: "stop" } as const;
    await createIpcChatExplorerClient().appendMessage({
      chatId: "chat-1",
      id: "chat-1-1700000000000-user",
      expectedOwner: owner as never,
      role: "user",
      content: "Remember the deploy target.",
      turnState: turnState as never,
    });
    const sent = calls.find((c) => c.method === "chat.explorer.appendMessage")!.params;
    expect(sent).toMatchObject({ id: "chat-1-1700000000000-user", expectedOwner: owner, turnState });
    expect(() => ChatExplorerAppendMessageRequest.parse(sent)).not.toThrow();
  });

  it("omits the optional fields when the page has none", async () => {
    await createIpcChatExplorerClient().appendMessage({ chatId: "chat-1", role: "assistant", content: "Hi" });
    const sent = calls.find((c) => c.method === "chat.explorer.appendMessage")!.params;
    expect(Object.keys(sent).sort()).toEqual(["chatId", "content", "role"]);
  });
});
