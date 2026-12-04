/**
 * v2.17.0 T060 (DF-137) -- chat search over message contents, by continuation
 * and scope, on a real file-backed SQLite store (restart = reopen the file).
 */
import Database from "better-sqlite3";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ChatExplorerStore } from "../../../modules/chat/storage/ChatExplorerStore.js";

const PHRASE = "quetzalcoatlus wingspan";

describe("chat transcript search (T060)", () => {
  let dir: string;
  let dbPath: string;
  let store: ChatExplorerStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-t060-"));
    dbPath = path.join(dir, "explorer.db");
    store = new ChatExplorerStore(dbPath);
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const messageHits = (s: ChatExplorerStore, q: string, scope?: { folderId: string }) =>
    s.search(q, 25, scope).filter((hit) => hit.kind === "message");

  it("finds a phrase that appears in no title and names the message and its chat", () => {
    const chat = store.createChat({ folderId: null, title: "Weekend reading", modelId: "m" });
    store.appendMessage({ chatId: chat.id, role: "user", content: "What was the quetzalcoatlus wingspan?" });
    const answer = store.appendMessage({ chatId: chat.id, role: "assistant", content: "About ten to eleven metres." });

    const hits = messageHits(store, PHRASE);
    expect(store.search(PHRASE).filter((hit) => hit.kind !== "message")).toEqual([]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ kind: "message", id: chat.id, name: "Weekend reading", role: "user", forkedFromChatId: null, parentTitle: null });
    expect(hits[0]!.messageId).not.toBe(answer.id);
    expect(hits[0]!.snippet).toContain("quetzalcoatlus wingspan");
  });

  it("returns one hit per continuation and labels the branch with its parent", () => {
    const chat = store.createChat({ folderId: null, title: "Pterosaurs", modelId: "m" });
    const asked = store.appendMessage({ chatId: chat.id, role: "user", content: "Tell me the quetzalcoatlus wingspan." });
    store.appendMessage({ chatId: chat.id, role: "assistant", content: "Roughly ten metres." });
    const branch = store.forkFromMessage(chat.id, asked.id);

    const hits = messageHits(store, PHRASE);
    expect(hits.map((hit) => hit.id).sort()).toEqual([chat.id, branch.id].sort());
    const onBranch = hits.find((hit) => hit.id === branch.id)!;
    expect(onBranch).toMatchObject({ forkedFromChatId: chat.id, parentTitle: "Pterosaurs" });
    expect(store.listMessages(branch.id).some((message) => message.id === onBranch.messageId)).toBe(true);
    // A title hit on the branch carries the same label.
    const titleHit = store.search("branch").find((hit) => hit.kind === "chat" && hit.id === branch.id);
    expect(titleHit).toMatchObject({ forkedFromChatId: chat.id, parentTitle: "Pterosaurs" });
  });

  it("forgets replaced, deleted and archived messages and refuses a parent with continuations", () => {
    const chat = store.createChat({ folderId: null, title: "Draft", modelId: "m" });
    store.appendMessage({ chatId: chat.id, id: "orig", role: "user", content: "the quetzalcoatlus wingspan question", createdAt: 1 });
    const before = store.readTranscript(chat.id);
    const replaced = store.replaceTranscript(before.owner, [
      { chatId: chat.id, id: "summary", role: "assistant", content: "A compact summary with no flying reptile", createdAt: 2 },
    ]);
    expect(replaced.state).toBe("committed");
    expect(messageHits(store, PHRASE)).toEqual([]);
    expect(messageHits(store, "compact summary")).toHaveLength(1);

    const parent = store.createChat({ folderId: null, title: "Parent", modelId: "m" });
    const first = store.appendMessage({ chatId: parent.id, role: "user", content: "quetzalcoatlus wingspan again" });
    const child = store.forkFromMessage(parent.id, first.id);
    expect(() => store.deleteChat(parent.id)).toThrow();
    expect(messageHits(store, PHRASE)).toHaveLength(2);

    store.archiveChat(child.id);
    expect(messageHits(store, PHRASE).map((hit) => hit.id)).toEqual([parent.id]);
    store.deleteChat(child.id);
    store.deleteChat(parent.id);
    expect(messageHits(store, PHRASE)).toEqual([]);
  });

  it("filters by folder scope before ranking so another project never leaks", () => {
    const a = store.createFolder({ parentId: null, name: "Project A" });
    const aSub = store.createFolder({ parentId: a.id, name: "Notes" });
    const b = store.createFolder({ parentId: null, name: "Project B" });
    const inA = store.createChat({ folderId: aSub.id, title: "A chat", modelId: "m" });
    const inB = store.createChat({ folderId: b.id, title: "B chat", modelId: "m" });
    const atRoot = store.createChat({ folderId: null, title: "Root chat", modelId: "m" });
    for (const chat of [inA, inB, atRoot]) {
      store.appendMessage({ chatId: chat.id, role: "user", content: `quetzalcoatlus wingspan from ${chat.title}` });
    }
    expect(messageHits(store, PHRASE).map((hit) => hit.id).sort()).toEqual([inA.id, inB.id, atRoot.id].sort());
    expect(messageHits(store, PHRASE, { folderId: a.id }).map((hit) => hit.id)).toEqual([inA.id]);
    expect(messageHits(store, PHRASE, { folderId: b.id }).map((hit) => hit.id)).toEqual([inB.id]);
    expect(store.search("Project", 25, { folderId: b.id }).map((hit) => hit.id)).toEqual([b.id]);
  });

  it("keeps hits across a restart and rebuilds an index that fell out of step", () => {
    const chat = store.createChat({ folderId: null, title: "Persisted", modelId: "m" });
    store.appendMessage({ chatId: chat.id, role: "user", content: "the quetzalcoatlus wingspan persists" });
    store.close();

    store = new ChatExplorerStore(dbPath);
    expect(messageHits(store, PHRASE).map((hit) => hit.id)).toEqual([chat.id]);
    store.close();

    // Damage the index outside the store (no trigger runs), then reopen.
    const raw = new Database(dbPath);
    raw.exec("INSERT INTO chat_messages_fts(chat_messages_fts) VALUES('delete-all')");
    raw.close();
    store = new ChatExplorerStore(dbPath);
    expect(messageHits(store, PHRASE).map((hit) => hit.id)).toEqual([chat.id]);
  });

  it("builds the index for messages written before the index existed", () => {
    const chat = store.createChat({ folderId: null, title: "Old", modelId: "m" });
    store.appendMessage({ chatId: chat.id, role: "user", content: "an old quetzalcoatlus wingspan note" });
    store.close();
    const raw = new Database(dbPath);
    raw.exec(
      "DROP TRIGGER chat_messages_fts_ai; DROP TRIGGER chat_messages_fts_ad; DROP TRIGGER chat_messages_fts_au; DROP TABLE chat_messages_fts;",
    );
    raw.close();

    store = new ChatExplorerStore(dbPath);
    expect(messageHits(store, PHRASE).map((hit) => hit.id)).toEqual([chat.id]);
  });
});
