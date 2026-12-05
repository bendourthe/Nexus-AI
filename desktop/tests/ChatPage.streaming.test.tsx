import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import type { LLMClient } from "../../modules/coding/llm/types";
import { ChatPage } from "../src/modules/chat/ChatPage";
import type { AsyncChatExplorerClient } from "../src/modules/chat/chatExplorerClient";
import { createChatIpcClient } from "../src/modules/chat/chatIpcClient";
import { resetChatTurns } from "../src/modules/chat/chatTurns";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
import { ChatSessionManager } from "../sidecar/src/chat/sessionManager";
import { createChatMessageHandler } from "../sidecar/src/chat/chatMessageHandler";
import { ChatSessionCancelRequest, ChatSessionStartRequest, ChatSessionSendMessageRequest, ModelsResidentResponse } from "../sidecar/src/protocol";
import { INSTALLED_CHAT_MODELS } from "./installedChatModels";

vi.mock("../../modules/coding/utils/logger", () => ({ getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const cleanups: (() => void)[] = [];
afterEach(() => { resetChatTurns(); clearInvokeOverride(); for (const cleanup of cleanups.splice(0)) cleanup(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(mode: "stop" | "error" | "done" | "background") {
  const root = mkdtempSync(join(tmpdir(), "nexus-chat-ui-stream-"));
  const file = join(root, "chat.db");
  const store = new ChatExplorerStore(file);
  const title = vi.fn(async () => ({ title: "unused", source: "model" }));
  const recordMemory = vi.fn(async () => {});
  const client: AsyncChatExplorerClient = {
    listTree: () => store.listTree(),
    createFolder: (input) => store.createFolder(input),
    renameFolder: (id, name) => store.renameFolder(id, name),
    moveFolder: (id, parent) => store.moveFolder(id, parent),
    deleteFolder: (id) => store.deleteFolder(id),
    createChat: (input) => store.createChat(input),
    renameChat: (id, name, byUser) => byUser ? store.renameChatByUser(id, name) : store.renameChat(id, name),
    moveChat: (id, folder) => store.moveChat(id, folder),
    deleteChat: (id) => store.deleteChat(id),
    archiveChat: (id) => { store.archiveChat(id); },
    getFolder: (id) => store.getFolder(id),
    getChat: (id) => store.getChat(id),
    ancestors: (id) => store.ancestors(id),
    search: (query, limit) => store.search(query, limit),
    appendMessage: (input) => store.appendMessage(input),
    listMessages: (id, limit) => store.listMessages(id, limit),
    generateTitle: title,
  };
  const firstDelta = deferred(), next = deferred(), finish = deferred(), response = deferred();
  let providerSignal: AbortSignal | undefined;
  let calls = 0;
  const llm: LLMClient = { checkHealth: async () => true, listModels: async () => [], async *streamChat(_request, signal) {
    calls += 1; providerSignal = signal;
    yield { message: { role: "assistant", content: "First delta. " }, done: false };
    await firstDelta.promise;
    yield { message: { role: "assistant", content: "Second delta." }, done: false };
    yield { message: { role: "assistant", content: "", thinking: "Explicit reasoning." }, done: false };
    if (mode === "background") { await next.promise; yield { message: { role: "assistant", content: " Background delta." }, done: false }; }
    await finish.promise;
    if (mode === "error") throw new Error("controlled provider failure");
    if (mode === "stop" || mode === "background") yield { message: { role: "assistant", content: "LATE WRONG REPLY" }, done: false };
    yield { message: { role: "assistant", content: "" }, done: true };
  } };
  const manager = new ChatSessionManager({ runner: createChatMessageHandler({ llm }), transcripts: store });
  setInvokeOverride(async (command, args) => {
    if (command !== "ipc_call" && command !== "ipc_stream") throw new Error("Unexpected native command");
    const params = (args?.params ?? {}) as Record<string, unknown>;
    switch (args?.method) {
      case "models.resident": return ModelsResidentResponse.parse({ models: [{ name: "gemma4:e4b", sizeBytes: 100, sizeVramBytes: 100 }] });
      case "gpu.sample": return { sample: null };
      case "chat.session.start": return manager.start(ChatSessionStartRequest.parse(params));
      case "chat.session.cancel": { const request = ChatSessionCancelRequest.parse(params); return manager.cancel(request.sessionId, request.runId); }
      case "chat.session.sendMessage": {
        const request = ChatSessionSendMessageRequest.parse(params);
        const sessionId = request.sessionId;
        const channel = args?.onEvent;
        if (!channel || typeof channel !== "object" || !("onmessage" in channel) || typeof channel.onmessage !== "function") throw new Error("Missing stream channel");
        const receive = channel.onmessage;
        const events = await manager.sendMessage(sessionId, request.message, undefined, undefined, {
          userMessageId: request.userMessageId,
          onEvent: frame => receive(frame),
        });
        if (mode === "done") await response.promise;
        return { sessionId, events, transcriptOwner: manager.peekTranscriptOwner(sessionId) };
      }
      default: throw new Error(`Unexpected method: ${String(args?.method)}`);
    }
  });
  cleanups.push(() => { firstDelta.resolve(); next.resolve(); finish.resolve(); response.resolve(); manager.disconnect(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const page = () => <ChatPage client={client} chatSession={createChatIpcClient()} modelsClient={INSTALLED_CHAT_MODELS} memoryHub={{ episodic: { record: recordMemory } }} />;
  return { store, file, title, recordMemory, firstDelta, next, finish, response, page, signal: () => providerSignal, calls: () => calls };
}

async function observeSeparateDeltas(run: ReturnType<typeof setup>): Promise<void> {
  await screen.findByText("First delta.");
  expect(screen.queryByText("First delta. Second delta.")).toBeNull();
  await act(async () => { run.firstDelta.resolve(); await run.firstDelta.promise; });
  await screen.findByText("First delta. Second delta.");
}

describe("ChatPage real stream and transcript boundaries", () => {
  it("stops the provider, saves one owned partial reply and reopens it from SQLite", async () => {
    const s = setup("stop"); const user = userEvent.setup();
    const first = render(s.page());
    await user.type(screen.getByTestId("media-composer-textarea"), "Stream and stop{Enter}");
    await observeSeparateDeltas(s);
    expect(s.store.listTree().chats).toHaveLength(1);
    const chat = s.store.listTree().chats[0]!;
    expect(s.store.listMessages(chat.id).filter((row) => row.role === "assistant")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: /^Stop$/ }));
    await waitFor(() => expect(s.signal()?.aborted).toBe(true));
    await waitFor(() => expect(s.store.listMessages(chat.id).filter((row) => row.role === "assistant")).toHaveLength(1));
    const saved = s.store.listMessages(chat.id).find((row) => row.role === "assistant")!;
    expect(saved).toMatchObject({ content: "First delta. Second delta.", reasoningText: "Explicit reasoning.", turnState: { version: 1, status: "interrupted", finishReason: "aborted", runId: expect.any(String), turnId: expect.any(String) } });
    s.finish.resolve(); await act(async () => { await s.finish.promise; });
    expect(s.title).not.toHaveBeenCalled();
    expect(s.recordMemory).not.toHaveBeenCalled();
    expect(s.calls()).toBe(1);
    expect(screen.queryByText("LATE WRONG REPLY")).toBeNull();
    first.unmount();
    const reopened = new ChatExplorerStore(s.file);
    expect(reopened.listMessages(chat.id).filter((row) => row.role === "assistant")).toHaveLength(1); reopened.close();
    render(s.page()); await user.click(await screen.findByTestId(`tree-row-chat-${chat.id}`));
    await screen.findByText("First delta. Second delta.");
    expect(screen.getByText("Stopped", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Generating reply" })).toBeNull();
  });

  it("clears pending on terminal delivery before the final RPC and persists once", async () => {
    const s = setup("done"); const user = userEvent.setup(); render(s.page());
    await user.type(screen.getByTestId("media-composer-textarea"), "Stream normally{Enter}");
    await observeSeparateDeltas(s);
    await act(async () => { s.finish.resolve(); await s.finish.promise; });
    await waitFor(() => expect(screen.queryByRole("img", { name: "Generating reply" })).toBeNull());
    const chat = s.store.listTree().chats[0]!;
    expect(s.store.listMessages(chat.id).filter((row) => row.role === "assistant")).toHaveLength(0);
    await act(async () => { s.response.resolve(); await s.response.promise; });
    await waitFor(() => expect(s.store.listMessages(chat.id).filter((row) => row.role === "assistant")).toHaveLength(1));
    expect(s.store.listMessages(chat.id).find((row) => row.role === "assistant")?.turnState).toMatchObject({ status: "complete", finishReason: "stop" });
    await waitFor(() => expect(s.recordMemory).toHaveBeenCalledTimes(1));
  });

  it("keeps the partial text and reasoning on provider error without follow-up inference", async () => {
    const s = setup("error"); const user = userEvent.setup(); render(s.page());
    await user.type(screen.getByTestId("media-composer-textarea"), "Fail after deltas{Enter}");
    await observeSeparateDeltas(s);
    await act(async () => { s.finish.resolve(); await s.finish.promise; });
    await screen.findByText("Reply interrupted", { exact: true });
    const chat = s.store.listTree().chats[0]!;
    await waitFor(() => expect(s.store.listMessages(chat.id).filter((row) => row.role === "assistant")).toHaveLength(1));
    expect(s.store.listMessages(chat.id).find((row) => row.role === "assistant")).toMatchObject({ content: "First delta. Second delta.", reasoningText: "Explicit reasoning.", turnState: { status: "error" } });
    expect(s.title).not.toHaveBeenCalled(); expect(s.calls()).toBe(1);
    expect(s.recordMemory).not.toHaveBeenCalled();
  });

  it.each(["switch", "remount"] as const)("retains owned background deltas through %s and cancels the original run after reopening", async (action) => {
    const s = setup("background"); const user = userEvent.setup();
    const other = s.store.createChat({ folderId: null, title: "Other chat", modelId: "gemma4:e4b" });
    let view = render(s.page());
    await user.type(screen.getByTestId("media-composer-textarea"), "Owned background reply{Enter}");
    await observeSeparateDeltas(s);
    const original = s.store.listTree().chats.find((chat) => chat.id !== other.id)!;
    if (action === "switch") await user.click(screen.getByTestId(`tree-row-chat-${other.id}`));
    else { view.unmount(); view = render(s.page()); }
    await act(async () => { s.next.resolve(); await s.next.promise; });
    expect(screen.queryByText("First delta. Second delta. Background delta.")).toBeNull();
    await user.click(await screen.findByTestId(`tree-row-chat-${original.id}`));
    await screen.findByText("First delta. Second delta. Background delta.");
    await user.click(screen.getByRole("button", { name: /^Stop$/ }));
    await waitFor(() => expect(s.signal()?.aborted).toBe(true));
    await waitFor(() => expect(s.store.listMessages(original.id).filter((row) => row.role === "assistant")).toHaveLength(1));
    expect(s.store.listMessages(other.id)).toHaveLength(0);
    s.finish.resolve(); await act(async () => { await s.finish.promise; });
    expect(s.store.listMessages(original.id).filter((row) => row.role === "assistant")).toHaveLength(1);
    expect(screen.queryByText("LATE WRONG REPLY")).toBeNull();
    view.unmount();
  });
});
