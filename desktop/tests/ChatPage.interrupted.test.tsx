// v2.17.0 T112 (DF-302): a chat that loads with an unanswered last question
// (the app closed mid-reply) says so and offers Retry for that question.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { ChatPage } from "../src/modules/chat/ChatPage";
import { InMemoryChatExplorerClient } from "../src/modules/chat/chatExplorerClient";
import { INSTALLED_CHAT_MODELS } from "./installedChatModels";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-chat-interrupted-"));
const stores: ChatExplorerStore[] = [];
let next = 0;
function setup(rows: ReadonlyArray<{ id: string; role: "user" | "assistant"; content: string }>) {
  const store = new ChatExplorerStore(path.join(scratch, `${next++}.sqlite`)); stores.push(store);
  const chat = store.createChat({ folderId: null, title: "Interrupted", modelId: "gemma4:e4b" });
  rows.forEach((row, i) => store.appendMessage({ chatId: chat.id, ...row, createdAt: i + 1 }));
  const client = Object.assign(new InMemoryChatExplorerClient(), {
    listTree: () => store.listTree(), getChat: (id: string) => store.getChat(id),
    listMessages: (id: string, limit?: number) => store.listMessages(id, limit),
    appendMessage: store.appendMessage.bind(store), readTranscript: store.readTranscript.bind(store),
  });
  const sendMessage = vi.fn(async (input: { sessionId: string }) => ({ sessionId: input.sessionId, events: [{ kind: "token" as const, text: "Recovered reply" }, { kind: "done" as const, finishReason: "stop" }] }));
  const chatSession = { start: async () => ({ sessionId: "session", modelId: "gemma4:e4b", createdAt: "now" }), sendMessage };
  return { chat, client, chatSession, sendMessage };
}
async function open(chatId: string) { const user = userEvent.setup(); await user.click(await screen.findByTestId(`tree-row-chat-${chatId}`)); return user; }
afterEach(() => { cleanup(); for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } } });
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

describe("Chat interrupted-turn marker", () => {
  it("marks the unanswered loaded question and Retry resends it by its own id", async () => {
    const f = setup([
      { id: "q1-user", role: "user", content: "First question" },
      { id: "q1-assistant", role: "assistant", content: "First answer" },
      { id: "q2-user", role: "user", content: "Question the app closed on" },
    ]);
    render(<ChatPage client={f.client} modelsClient={INSTALLED_CHAT_MODELS} chatSession={f.chatSession} />);
    const user = await open(f.chat.id);
    expect(await screen.findByTestId("chat-interrupted-notice")).toHaveTextContent("Interrupted when the app closed");
    await user.click(screen.getByTestId("chat-interrupted-retry"));
    await waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(1));
    expect(f.sendMessage.mock.calls[0]![0]).toMatchObject({ userMessageId: "q2-user", message: "Question the app closed on" });
    expect(await screen.findByText("Recovered reply")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-interrupted-notice")).toBeNull();
  });

  it("shows nothing for an answered chat", async () => {
    const f = setup([{ id: "q1-user", role: "user", content: "Asked" }, { id: "q1-assistant", role: "assistant", content: "Answered" }]);
    render(<ChatPage client={f.client} modelsClient={INSTALLED_CHAT_MODELS} chatSession={f.chatSession} />);
    await open(f.chat.id);
    await screen.findByText("Answered");
    expect(screen.queryByTestId("chat-interrupted-notice")).toBeNull();
  });

  it("does not offer Retry when the stored question cannot be resent as the current turn", async () => {
    const f = setup([{ id: "imported-row", role: "user", content: "Imported question" }]);
    render(<ChatPage client={f.client} modelsClient={INSTALLED_CHAT_MODELS} chatSession={f.chatSession} />);
    await open(f.chat.id);
    expect(await screen.findByTestId("chat-interrupted-notice")).toHaveTextContent("Send the message again");
    expect(screen.queryByTestId("chat-interrupted-retry")).toBeNull();
  });
});
