// @vitest-environment node
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ChatMemoryRuntime } from "../sidecar/src/chat/memoryRuntime";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { ChatSessionManager } from "../sidecar/src/chat/sessionManager";
import { EpisodicMemory } from "../../modules/coding/storage/EpisodicMemory";

// Node adapter only; the packaged sidecar supplies its existing editor logger shim.
vi.mock("../../modules/coding/utils/logger", () => ({ getLogger: () => console }));

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-chat-memory-scopes-"));
let next = 0;
const filename = (): string => path.join(scratch, `${next++}.db`);
afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-chat-memory-scopes-")) throw new Error("Unexpected Chat scope test directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("live Chat persistent scope boundary", () => {
  it("filters before the limit, resolves real folder ancestry and binds session recall to its Explorer chat", async () => {
    const explorer = new ChatExplorerStore(filename());
    const parent = explorer.createFolder({ parentId: null, name: "Parent" });
    const a = explorer.createFolder({ parentId: parent.id, name: "A" });
    const b = explorer.createFolder({ parentId: null, name: "B" });
    const chat = explorer.createChat({ folderId: a.id, title: "A", modelId: "gemma4:e4b" });
    const dbPath = filename();
    const resolver = {
      ancestors: (scopeId: string | null) => explorer.ancestors(scopeId).map(folder => folder.id),
      chatScope: (chatId: string) => {
        const found = explorer.getChat(chatId); if (!found) throw new Error("Chat missing"); return found.contextScopeId;
      },
    };
    let memory = new ChatMemoryRuntime(dbPath, resolver);
    try {
      for (let i = 0; i < 30; i++) await memory.record({ id: `b-${i}`, content: "tenant sibling excluded", scopeId: b.id });
      await memory.record({ id: "parent", content: "tenant ancestor included", scopeId: parent.id });
      await memory.record({ id: "a", content: "tenant project-a included", scopeId: a.id, sourceSessionId: chat.id });
      memory.close(); memory = new ChatMemoryRuntime(dbPath, resolver);
      const hits = await memory.searchForChat({ query: "tenant", limit: 3, sessionId: "ephemeral", chatId: chat.id });
      expect(new Set(hits.hits.map(hit => hit.id))).toEqual(new Set(["parent", "a"]));
      expect((await memory.search({ query: "tenant" })).hits).toEqual([]);
      expect((await memory.searchForChat({ query: "tenant", limit: 3, sessionId: "unbound" })).hits).toEqual([]);
      await expect(memory.record({ id: "wrong", content: "must not persist", scopeId: b.id, sourceSessionId: chat.id })).rejects.toThrow(/scope changed/i);
      let context = "";
      const sessions = new ChatSessionManager({
        retrieveMemory: async input => (await memory.searchForChat(input)).hits.map(hit => hit.content),
        runner: async input => { context = input.messages.map(message => message.content).join("\n"); return [{ kind: "done", finishReason: "stop" }]; },
      });
      const started = sessions.start({ modelId: "gemma4:e4b", chatId: chat.id });
      await sessions.sendMessage(started.sessionId, "tenant");
      expect(context).toContain("ancestor included"); expect(context).toContain("project-a included"); expect(context).not.toContain("sibling excluded");
      const persisted = new EpisodicMemory(dbPath);
      try {
        const row = persisted.searchKeyword("project-a", 5, { scopeId: a.id })[0]!;
        expect(row.provenance.source).toBe("llm_extracted"); expect(row.provenance.confidence).toBe(0.5);
        expect(row.provenance.sourceSessionId).toBe(chat.id); expect(row.scopeId).toBe(a.id);
        expect(row.lifecycleProvenance).toBeNull();
      } finally { persisted.close(); }
    } finally { memory.close(); explorer.close(); }
  });

  it("repairs only legacy Chat folder metadata once and preserves new root sessions across restart", async () => {
    const dbPath = filename(), legacy = new EpisodicMemory(dbPath);
    const timestamp = Date.now();
    await legacy.record({ sessionId: "legacy-folder", action: "chat-turn", context: "tenant legacy", outcome: null, timestamp,
      provenance: { source: "user_stated", sourceSessionId: "legacy-folder", sourceMessageId: "old", timestamp, confidence: 1 }, tags: ["chat"] });
    legacy.close();
    const db = new Database(dbPath);
    db.exec("UPDATE episodic_events SET source_provenance = NULL"); db.close();
    let memory = new ChatMemoryRuntime(dbPath);
    try {
      expect((await memory.search({ query: "legacy" })).hits).toEqual([]);
      expect((await memory.search({ query: "legacy", scopeId: "legacy-folder" })).hits).toHaveLength(1);
      await memory.record({ id: "root", content: "tenant root", sourceSessionId: "new-root-chat", scopeId: null });
      memory.close(); memory = new ChatMemoryRuntime(dbPath);
      expect((await memory.search({ query: "root" })).hits[0]?.scopeId).toBeNull();
      await expect(memory.search({ query: "tenant", scopeId: "" })).rejects.toThrow(/scope/i);
    } finally { memory.close(); }
  });
});
