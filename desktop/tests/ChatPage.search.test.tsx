// v2.17.0 T117 (DF-306): search is reachable from the Chat Sessions header and
// a message hit opens its chat.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { ChatPage } from "../src/modules/chat/ChatPage";
import { InMemoryChatExplorerClient } from "../src/modules/chat/chatExplorerClient";
import { INSTALLED_CHAT_MODELS } from "./installedChatModels";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-chat-search-"));
const stores: ChatExplorerStore[] = [];
let next = 0;
afterEach(() => { cleanup(); for (const store of stores.splice(0)) { try { store.close(); } catch { /* closed */ } } });
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

function setup() {
  const store = new ChatExplorerStore(path.join(scratch, `${next++}.sqlite`)); stores.push(store);
  const target = store.createChat({ folderId: null, title: "Target chat", modelId: "gemma4:e4b" });
  store.appendMessage({ chatId: target.id, id: "t-user", role: "user", content: "The codeword is zephyr-quokka-4417.", createdAt: 1 });
  const other = store.createChat({ folderId: null, title: "Other chat", modelId: "gemma4:e4b" });
  store.appendMessage({ chatId: other.id, id: "o-user", role: "user", content: "Nothing to see here.", createdAt: 2 });
  const client = Object.assign(new InMemoryChatExplorerClient(), {
    listTree: () => store.listTree(), getChat: (id: string) => store.getChat(id),
    listMessages: (id: string, limit?: number) => store.listMessages(id, limit),
    appendMessage: store.appendMessage.bind(store), readTranscript: store.readTranscript.bind(store),
    search: (query: string, limit?: number) => store.search(query, limit),
  });
  return { client, target };
}

describe("Chat search entry point", () => {
  it("opens from the Sessions header, finds a message and opens its chat", async () => {
    const f = setup();
    const user = userEvent.setup();
    render(<ChatPage client={f.client} modelsClient={INSTALLED_CHAT_MODELS} />);
    await user.click(await screen.findByTestId("folder-tree-search"));
    const panel = await screen.findByTestId("chat-search-panel");
    expect(within(panel).queryByTestId("top-bar-gear")).toBeNull();
    await user.type(within(panel).getByTestId("top-bar-search-input"), "zephyr-quokka-4417");
    const messages = await within(panel).findByTestId("top-bar-group-messages", {}, { timeout: 3000 });
    await user.click(within(messages).getByText(/zephyr-quokka-4417/));
    expect(screen.queryByTestId("chat-search-panel")).toBeNull();
    expect(await screen.findByText("The codeword is zephyr-quokka-4417.")).toBeInTheDocument();
  });

  it("opens with Ctrl+K and closes with Escape", async () => {
    const f = setup();
    const user = userEvent.setup();
    render(<ChatPage client={f.client} modelsClient={INSTALLED_CHAT_MODELS} />);
    await screen.findByTestId("folder-tree-search");
    await user.keyboard("{Control>}k{/Control}");
    expect(await screen.findByTestId("chat-search-panel")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("chat-search-panel")).toBeNull();
  });
});
