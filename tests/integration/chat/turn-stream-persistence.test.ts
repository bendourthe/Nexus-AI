import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ChatExplorerStore } from "../../../modules/chat/storage/ChatExplorerStore";
import type { TurnStreamStateV1 } from "../../../core/chat/turnStreamState";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const state: TurnStreamStateV1 = { version: 1, sessionId: "session", turnId: "turn", runId: "run", sequence: 4, status: "interrupted", finishReason: "aborted" };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nexus-chat-stream-store-")); roots.push(root);
  const file = join(root, "chat.db"); const store = new ChatExplorerStore(file);
  const chat = store.createChat({ folderId: null, title: "Stream", modelId: "gemma4:e4b" });
  const content = ["first delta", "second delta"].join(String.fromCharCode(10));
  store.appendMessage({ id: "user", chatId: chat.id, role: "user", content: "hello" });
  store.appendMessage({ id: "reply", chatId: chat.id, role: "assistant", content, turnState: state, expectedOwner: store.readTranscript(chat.id).owner });
  store.close(); return { file, chat, content };
}

it("reopens one interrupted owned reply without duplicating transcript or count", () => {
  const { file, chat, content } = fixture();
  for (let i = 0; i < 2; i += 1) {
    const reopened = new ChatExplorerStore(file);
    expect(reopened.listMessages(chat.id)).toHaveLength(2);
    expect(reopened.listMessages(chat.id).find((row) => row.id === "reply")).toMatchObject({ content, turnState: state });
    expect(reopened.getChat(chat.id)?.messageCount).toBe(2); reopened.close();
  }
});

it("migrates a table without turn metadata while preserving its prior transcript", () => {
  const { file, chat, content } = fixture();
  const legacy = new Database(file); legacy.exec("ALTER TABLE chat_chat_messages DROP COLUMN turn_state"); legacy.close();
  const migrated = new ChatExplorerStore(file);
  expect(migrated.listMessages(chat.id).find((row) => row.id === "reply")).toMatchObject({ content });
  expect(migrated.listMessages(chat.id).find((row) => row.id === "reply")?.turnState).toBeUndefined();
  expect(migrated.getChat(chat.id)?.messageCount).toBe(2); migrated.close();
});

it.each(["broken JSON", JSON.stringify({ ...state, version: 2 }), JSON.stringify({ ...state, runId: null })])("keeps text readable when optional owned-turn state is corrupt", (invalid) => {
  const { file, chat, content } = fixture();
  const corrupt = new Database(file); corrupt.prepare("UPDATE chat_chat_messages SET turn_state = ? WHERE id = 'reply'").run(invalid); corrupt.close();
  const reopened = new ChatExplorerStore(file);
  expect(reopened.listMessages(chat.id).find((row) => row.id === "reply")).toMatchObject({ content });
  expect(reopened.listMessages(chat.id).find((row) => row.id === "reply")?.turnState).toBeUndefined(); reopened.close();
});
