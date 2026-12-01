import { afterAll, afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatExplorerStore } from "../../../modules/chat/storage/ChatExplorerStore.js";
import { TranscriptStorageError } from "../../../core/chat/transcript.js";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-transcript-revisions-"));
const owners: ChatExplorerStore[] = [], connections: Database.Database[] = [];
let next = 0;
function store(file = path.join(scratch, `${next++}.sqlite`)) { const owner = new ChatExplorerStore(file); owners.push(owner); return { owner, file }; }
function raw(file: string) { const db = new Database(file); connections.push(db); return db; }
function chat(owner: ChatExplorerStore) { return owner.createChat({ folderId: null, title: "Owned transcript", modelId: "existing-model" }); }
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const owner of owners.splice(0)) { try { owner.close(); } catch { /* Closed for the restart control. */ } }
});
afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-transcript-revisions-")) throw new Error("Unexpected transcript directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("revisioned durable transcript owner", () => {
  it("keeps continuation and revisions after restart and refuses a stale append", () => {
    const { owner, file } = store(), thread = chat(owner);
    const before = owner.readTranscript(thread.id);
    const appended = owner.appendTranscript(before.owner, [{ chatId: thread.id, id: "user-1", role: "user", content: "Original question", createdAt: 1 }]);
    expect(appended).toMatchObject({ state: "committed", transcript: { owner: { revision: 1, continuationId: before.owner.continuationId } } });
    owner.close();
    const restarted = store(file).owner;
    expect(restarted.readTranscript(thread.id)).toEqual(appended.transcript);
    expect(restarted.appendTranscript(before.owner, [{ chatId: thread.id, role: "assistant", content: "stale reply" }])).toMatchObject({ state: "conflict", transcript: { messages: [{ id: "user-1" }] } });
    expect(restarted.getChat(thread.id)?.messageCount).toBe(1);
  });

  it("atomically snapshots replacement and supports one durable undo after restart", () => {
    const { owner, file } = store(), thread = chat(owner);
    owner.appendMessage({ chatId: thread.id, id: "original", role: "user", content: "Preserved original", createdAt: 10, attachments: ["local-file"] });
    const before = owner.readTranscript(thread.id);
    const replaced = owner.replaceTranscript(before.owner, [{ chatId: thread.id, id: "summary", role: "assistant", content: "Compact summary", createdAt: 11 }]);
    if (replaced.state !== "committed" || !replaced.snapshotId) throw new Error("Expected a committed snapshot");
    expect(replaced.transcript.owner.revision).toBe(2);
    owner.close();
    const restarted = store(file).owner;
    expect(restarted.readTranscript(thread.id).undoSnapshotId).toBe(replaced.snapshotId);
    const undone = restarted.undoTranscript(restarted.readTranscript(thread.id).owner, replaced.snapshotId);
    expect(undone.state).toBe("committed");
    expect(undone.transcript.messages).toEqual(before.messages);
    expect(undone.transcript.owner.revision).toBe(3);
    expect(undone.transcript.undoSnapshotId).toBeUndefined();
    expect(restarted.undoTranscript(undone.transcript.owner, replaced.snapshotId).state).toBe("conflict");
  });

  it("does not undo over a newer streamed append, even with a freshly read revision", () => {
    const { owner } = store(), thread = chat(owner);
    const replaced = owner.replaceTranscript(owner.readTranscript(thread.id).owner, [{ chatId: thread.id, role: "assistant", content: "Summary" }]);
    if (replaced.state !== "committed" || !replaced.snapshotId) throw new Error("Expected a snapshot");
    owner.appendMessage({ chatId: thread.id, role: "user", content: "Newer question" });
    const current = owner.readTranscript(thread.id);
    expect(owner.undoTranscript(current.owner, replaced.snapshotId)).toEqual({ state: "conflict", transcript: current });
  });

  it("preserves native groups through branch copying, replacement and undo", () => {
    const { owner } = store(), thread = chat(owner);
    const nativeHistory = [{ role: "assistant" as const, content: "", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: { path: "README.md" } } }] }, { role: "tool" as const, content: "Result", tool_name: "read_file", tool_call_id: "call-1" }];
    owner.appendMessage({ chatId: thread.id, id: "anchor", role: "assistant", content: "Native result", nativeHistory, createdAt: 20, expectedOwner: owner.readTranscript(thread.id).owner });
    const branch = owner.forkFromMessage(thread.id, "anchor");
    expect(owner.readTranscript(branch.id).messages[0]?.nativeHistory).toEqual(nativeHistory);
    const current = owner.readTranscript(thread.id);
    expect(() => owner.replaceTranscript(current.owner, [])).toThrow(/branch-point/);
    expect(owner.readTranscript(thread.id)).toEqual(current);
    const preserved = owner.replaceTranscript(current.owner, current.messages);
    expect(preserved.state).toBe("committed");
    expect(owner.listMessages(thread.id)[0]?.id).toBe("anchor");
    expect(owner.readTranscript(branch.id).owner.parentMessageId).toBe("anchor");
  });

  it("refuses wrong continuation, parent and family epochs without replacing rows", () => {
    const { owner } = store(), thread = chat(owner);
    owner.appendMessage({ chatId: thread.id, id: "split", role: "user", content: "Branch here" });
    const branch = owner.forkFromMessage(thread.id, "split"), before = owner.readTranscript(branch.id);
    for (const changed of [{ continuationId: "foreign" }, { parentMessageId: "foreign" }, { parentChatId: null }, { rootChatId: "foreign" }]) {
      expect(owner.replaceTranscript({ ...before.owner, ...changed }, [])).toEqual({ state: "conflict", transcript: before });
    }
    owner.setActiveLeaf(thread.id, thread.id); owner.setActiveLeaf(thread.id, branch.id);
    expect(owner.appendTranscript(before.owner, []).state).toBe("conflict");
    expect(owner.readTranscript(branch.id).messages).toEqual(before.messages);
  });

  it("validates native groups and foreign message ids before mutation", () => {
    const { owner } = store(), first = chat(owner), second = chat(owner);
    owner.appendMessage({ chatId: second.id, id: "foreign-id", role: "user", content: "Sibling data" });
    const before = owner.readTranscript(first.id);
    expect(() => owner.replaceTranscript(before.owner, [{ chatId: first.id, id: "foreign-id", role: "user", content: "Steal identity" }])).toThrow(/another continuation/);
    expect(() => owner.appendTranscript(before.owner, [{ chatId: first.id, role: "assistant", content: "", nativeHistory: [{ role: "tool", content: "orphan", tool_call_id: "unknown", tool_name: "read_file" }] }])).toThrow(TranscriptStorageError);
    expect(owner.readTranscript(first.id)).toEqual(before);
    expect(owner.listMessages(second.id)[0]?.content).toBe("Sibling data");
  });

  it("rolls back snapshots, rows, counters and revision on a real SQLite insert failure", () => {
    const { owner, file } = store(), thread = chat(owner);
    owner.appendMessage({ chatId: thread.id, role: "user", content: "Committed original" });
    const before = owner.readTranscript(thread.id), db = raw(file);
    db.exec("CREATE TRIGGER refuse_transcript BEFORE INSERT ON chat_chat_messages BEGIN SELECT RAISE(ABORT,'forced insert refusal'); END");
    expect(() => owner.replaceTranscript(before.owner, [{ chatId: thread.id, role: "assistant", content: "Uncommitted replacement" }])).toThrow(/previous transcript was retained/);
    expect(owner.readTranscript(thread.id)).toEqual(before);
    expect(owner.getChat(thread.id)?.messageCount).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM chat_transcript_snapshots").get()).toEqual({ count: 0 });
  });

  it("reports a real write lock and leaves the prior transcript unchanged", () => {
    const { owner, file } = store(), thread = chat(owner), before = owner.readTranscript(thread.id), blocker = raw(file);
    blocker.exec("BEGIN IMMEDIATE");
    try { expect(() => owner.replaceTranscript(before.owner, [])).toThrow(/Reload and retry/); }
    finally { blocker.exec("ROLLBACK"); }
    expect(owner.readTranscript(thread.id)).toEqual(before);
  });

  it("refuses lossy token counter coercions before appending or replacing", () => {
    const { owner } = store(), thread = chat(owner), before = owner.readTranscript(thread.id);
    for (const inputTokens of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const entry = { chatId: thread.id, role: "assistant" as const, content: "Invalid counters", inputTokens };
      expect(() => owner.appendMessage(entry)).toThrow(/token counters/);
      expect(() => owner.replaceTranscript(before.owner, [entry])).toThrow(/token counters/);
      expect(owner.readTranscript(thread.id)).toEqual(before);
    }
  });

  it("round-trips a valid completed stream ownership record through append and replacement", () => {
    const { owner } = store(), thread = chat(owner);
    const turnState = { version: 1 as const, sessionId: "session", runId: "run", turnId: "turn", sequence: 2, status: "complete" as const, finishReason: "stop" };
    owner.appendMessage({ chatId: thread.id, id: "reply", role: "assistant", content: "Complete reply", turnState, expectedOwner: owner.readTranscript(thread.id).owner });
    const current = owner.readTranscript(thread.id);
    expect(current.messages[0]?.turnState).toEqual(turnState);
    const replaced = owner.replaceTranscript(current.owner, current.messages);
    expect(replaced.transcript.messages[0]?.turnState).toEqual(turnState);
  });

  it("assigns continuation identities only during older-schema migration and refuses a missing current identity", () => {
    const { owner, file } = store(), thread = chat(owner);
    owner.appendMessage({ chatId: thread.id, id: "legacy-message", role: "user", content: "Retained legacy content", createdAt: 10 });
    owner.close();
    const db = raw(file);
    db.pragma("user_version = 4");
    db.prepare("UPDATE chat_chats SET continuation_id = NULL WHERE id = ?").run(thread.id);
    const migrated = store(file).owner;
    const state = migrated.readTranscript(thread.id);
    expect(state.owner.continuationId).toBeTruthy();
    expect(state.messages[0]?.content).toBe("Retained legacy content");
    migrated.close();
    const reopened = store(file).owner;
    expect(reopened.readTranscript(thread.id).owner.continuationId).toBe(state.owner.continuationId);
    reopened.close();
    db.prepare("UPDATE chat_chats SET continuation_id = NULL WHERE id = ?").run(thread.id);
    expect(() => store(file)).toThrow(/No replacement identity/);
    expect(db.prepare("SELECT continuation_id FROM chat_chats WHERE id = ?").get(thread.id)).toEqual({ continuation_id: null });
    expect(db.prepare("SELECT content FROM chat_chat_messages WHERE id = ?").get("legacy-message")).toEqual({ content: "Retained legacy content" });
  });

  it("requires compare-and-swap ownership for native or streamed single-message appends", () => {
    const { owner } = store(), thread = chat(owner), before = owner.readTranscript(thread.id);
    expect(() => owner.appendMessage({ chatId: thread.id, role: "assistant", content: "Native", nativeHistory: [] })).toThrow(/reply was not saved/);
    expect(() => owner.appendMessage({ chatId: thread.id, role: "assistant", content: "Stream", turnState: { version: 1, sessionId: "session", runId: "run", turnId: "turn", sequence: 1, status: "complete" } })).toThrow(/reply was not saved/);
    expect(owner.readTranscript(thread.id)).toEqual(before);
  });
});
