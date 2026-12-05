import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatMemoryRuntime } from "../sidecar/src/chat/memoryRuntime";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { MemoryStore } from "../../modules/coding/storage/MemoryStore";
import { MemoryRetrieveResponse } from "../../core/memory/search";
import { LocalEmbedder } from "../../core/memory/LocalEmbedder";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
import { createIpcChatMemoryHub } from "../src/modules/chat/memoryIpcClient";
import { Dashboard } from "../src/pages/Dashboard";
import { TopBar } from "../src/components/TopBar";

// Only the host logging sink is adapted; database, index, RPC and UI are real.
vi.mock("../../modules/coding/utils/logger", () => ({ getLogger: () => console }));
const owners = new Set<{ close(): void }>();
const directories = new Set<string>();
function fixture(): { file: string; runtime: ChatMemoryRuntime; store: MemoryStore } {
  const dir = mkdtempSync(path.join(tmpdir(), "nexus-v217-memory-ui-"));
  directories.add(dir);
  const file = path.join(dir, "memory.db");
  const runtime = new ChatMemoryRuntime(file, {}, { embedder: new LocalEmbedder({ localOnly: true, weightsPath: path.join(dir, "missing-installed-weights") }) });
  const store = new MemoryStore(file, null);
  owners.add(runtime); owners.add(store);
  return { file, runtime, store };
}
function connect(runtime: ChatMemoryRuntime): string[] {
  const ctx = createHandlerContext({ pid: process.pid, platform: process.platform });
  ctx.chatMemory = runtime;
  const methods: string[] = [];
  setInvokeOverride(async (command, args) => {
    expect(command).toBe("ipc_call");
    if (typeof args?.method !== "string") throw new Error("Missing RPC method");
    methods.push(args.method);
    const response = await dispatch(args.method, args.params, ctx);
    return args.method === "memory.retrieve" ? MemoryRetrieveResponse.parse(response) : response;
  });
  return methods;
}
afterEach(() => {
  cleanup(); clearInvokeOverride();
  for (const owner of owners) owner.close();
  owners.clear();
  for (const dir of directories) {
    if (path.dirname(path.resolve(dir)) !== path.resolve(tmpdir()) || !path.basename(dir).startsWith("nexus-v217-memory-ui-")) throw new Error("Refusing cleanup outside the owned memory test directory");
    rmSync(dir, { recursive: true, force: true });
  }
  directories.clear(); vi.restoreAllMocks();
});

describe("default live MemoryHub search", () => {
  it("drives the default Dashboard through parsed RPC and selects the exact owned row", async () => {
    const { runtime, store } = fixture();
    const own = await store.save("roadmap: private local release owner", "fact");
    await store.save("roadmap: forbidden sibling", "fact", undefined, { scopeId: "foreign" });
    const methods = connect(runtime);
    render(<MemoryRouter><Dashboard telemetryStream={null} /></MemoryRouter>);
    fireEvent.change(screen.getByTestId("top-bar-search-input"), { target: { value: "roadmap" } });
    const hit = await screen.findByTestId(`top-bar-memory-${own.id}`);
    expect(methods).toContain("memory.retrieve");
    expect(screen.queryByText("roadmap: forbidden sibling")).toBeNull();
    fireEvent.click(hit);
    expect(within(screen.getByTestId("top-bar-selected-memory")).getByText(own.content)).toBeInTheDocument();
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("top-bar-dropdown")).toBeNull();
  });

  it("keeps episodic origin separate from durable identity and reloads it after restart", async () => {
    const { file, runtime } = fixture();
    connect(runtime);
    const hub = createIpcChatMemoryHub();
    await hub.episodic.record({ id: "source-message", content: "roadmap from a captured turn", source: "chat-turn", sourceSessionId: "source-chat", scopeId: null });
    const first = await hub.retrieve("roadmap", { scopeId: null });
    expect(first).toHaveLength(1);
    expect(first[0]?.id).not.toBe("source-message");
    expect(first[0]?.origin).toEqual({ source: "llm_extracted", confidence: 0.5, sourceSessionId: "source-chat", sourceMessageId: "source-message" });
    owners.delete(runtime); runtime.close();
    const restarted = new ChatMemoryRuntime(file); owners.add(restarted); connect(restarted);
    expect((await hub.retrieve("roadmap", { scopeId: null }))[0]).toEqual(first[0]);
  });

  it("reports the actual missing local embedding dependency above the threshold", async () => {
    const { runtime, store } = fixture();
    for (let index = 0; index < 100; index++) await store.save(`roadmap record ${index}`, "fact");
    connect(runtime);
    const before = store.readSearchSnapshot();
    await expect(createIpcChatMemoryHub().retrieve("roadmap")).rejects.toThrow(/embedding/);
    expect(store.readSearchSnapshot()).toEqual(before);
  });

  it("refuses former-folder context when the actual Explorer chat moves during search", async () => {
    const { file, store } = fixture();
    const explorer = new ChatExplorerStore(path.join(path.dirname(file), "explorer.db")); owners.add(explorer);
    const a = explorer.createFolder({ parentId: null, name: "A" });
    const b = explorer.createFolder({ parentId: null, name: "B" });
    const chat = explorer.createChat({ folderId: a.id, title: "Owned chat", modelId: "gemma4:e4b" });
    await store.save("car from the former folder", "fact", undefined, { scopeId: a.id });
    let release: () => void = () => undefined, entered: () => void = () => undefined;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const runtime = new ChatMemoryRuntime(file, {
      ancestors: scopeId => explorer.ancestors(scopeId).map(folder => folder.id),
      chatScope: chatId => {
        const found = explorer.getChat(chatId);
        if (!found) throw new Error("Chat no longer exists");
        return found.contextScopeId;
      },
    }, { minCorpus: 1, embedder: { dim: 2, backend: "transformers", embed: async text => {
      if (text === "automobile") { entered(); await wait; }
      return Float32Array.from([1, 0]);
    }, embedBatch: async texts => texts.map(() => Float32Array.from([1, 0])) } });
    owners.add(runtime);
    const result = runtime.searchForChat({ query: "automobile", limit: 3, sessionId: "ephemeral", chatId: chat.id });
    const refused = expect(result).rejects.toThrow(/scope changed/);
    await started;
    explorer.moveChat(chat.id, b.id);
    release();
    await refused;
    expect((await runtime.searchForChat({ query: "automobile", limit: 3, sessionId: "ephemeral", chatId: chat.id })).hits).toEqual([]);
  });

  it("rejects invalid scopes before dispatching a native request", async () => {
    const invoke = vi.fn(async () => ({ hits: [] }));
    setInvokeOverride(invoke);
    await expect(createIpcChatMemoryHub().retrieve("roadmap", { scopeId: String.fromCharCode(0) })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects malformed native result metadata instead of displaying it", async () => {
    setInvokeOverride(async () => ({ hits: [{ id: "fake", content: "unowned" }] }));
    await expect(createIpcChatMemoryHub().retrieve("roadmap")).rejects.toThrow(/invalid data/);
  });

  it("shows empty and error states while clearing results from earlier queries", async () => {
    const search = vi.fn(async (query: string) => {
      if (query === "error") throw new Error("Memory database is unavailable. Retry.");
      return query === "empty" ? [] : [{ id: "owned", content: "previous memory" }];
    });
    render(<TopBar debounceMs={0} memoryAdapter={{ search }} />);
    const input = screen.getByTestId("top-bar-search-input");
    fireEvent.change(input, { target: { value: "first" } });
    await screen.findByTestId("top-bar-memory-owned");
    fireEvent.change(input, { target: { value: "empty" } });
    await screen.findByTestId("top-bar-empty");
    expect(screen.queryByTestId("top-bar-memory-owned")).toBeNull();
    fireEvent.change(input, { target: { value: "error" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Memory database is unavailable");
    expect(screen.queryByTestId("top-bar-empty")).toBeNull();
  });

  it("ignores a cancelled search and a late reply for a different query", async () => {
    let release: (hits: { id: string; content: string }[]) => void = () => undefined;
    const old = new Promise<{ id: string; content: string }[]>(resolve => { release = resolve; });
    const search = vi.fn((query: string) => query === "old" ? old : Promise.resolve([{ id: "new", content: "new query memory" }]));
    render(<TopBar debounceMs={0} memoryAdapter={{ search }} />);
    const input = screen.getByTestId("top-bar-search-input");
    fireEvent.change(input, { target: { value: "old" } });
    await waitFor(() => expect(search).toHaveBeenCalledWith("old", 10));
    fireEvent.change(input, { target: { value: "new" } });
    await screen.findByTestId("top-bar-memory-new");
    await act(async () => { release([{ id: "stale", content: "old query memory" }]); await old; });
    expect(screen.queryByTestId("top-bar-memory-stale")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("top-bar-dropdown")).toBeNull();
  });
});
