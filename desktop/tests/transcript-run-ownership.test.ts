import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatSessionManager } from "../sidecar/src/chat/sessionManager";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { TranscriptConflictError } from "../../core/chat/transcript";
import type { ChatSessionEnvelopeT } from "../sidecar/src/protocol";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-transcript-run-"));
const stores: ChatExplorerStore[] = [];
let next = 0;
function setup() {
  const file = path.join(scratch, `${next++}.sqlite`);
  const store = new ChatExplorerStore(file), peer = new ChatExplorerStore(file);
  stores.push(store, peer);
  const chat = store.createChat({ folderId: null, title: "Revision test", modelId: "gemma4:e4b" });
  return { store, peer, chat };
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-transcript-run-")) throw new Error("Unexpected transcript run directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("actual Chat manager and SQLite revision ownership", () => {
  it("refuses a stale reply after a peer replacement and reads the durable replacement on the next turn", async () => {
    const { store, peer, chat } = setup();
    store.appendMessage({ chatId: chat.id, id: "question-1", role: "user", content: "Original question" });
    let release: () => void = () => {};
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let entered: () => void = () => {};
    const providerEntered = new Promise<void>(resolve => { entered = resolve; });
    const seen: string[][] = [];
    const manager = new ChatSessionManager({ transcripts: store, runner: async input => {
      seen.push(input.messages.map(message => message.content));
      entered(); await barrier;
      return [{ kind: "token", text: "Provider reply" }, { kind: "done", finishReason: "stop" }];
    } });
    const session = manager.start({ chatId: chat.id, modelId: "gemma4:e4b" });
    const frames: ChatSessionEnvelopeT[] = [];
    const running = manager.sendMessage(session.sessionId, "Original question", undefined, undefined, { userMessageId: "question-1", onEvent: frame => { frames.push(frame); } });
    await providerEntered;
    const before = peer.readTranscript(chat.id);
    const replaced = peer.replaceTranscript(before.owner, [{ chatId: chat.id, id: "summary", role: "assistant", content: "Durable replacement" }]);
    expect(replaced.state).toBe("committed");
    release();
    const events = await running;
    expect(events.at(-1)).toMatchObject({ kind: "done", finishReason: expect.stringMatching(/transcript changed/) });
    const captured = frames[0]?.transcriptOwner;
    if (!captured) throw new Error("Expected a captured durable owner");
    expect(() => store.appendMessage({ chatId: chat.id, id: "stale-reply", role: "assistant", content: "Provider reply", expectedOwner: captured })).toThrow(TranscriptConflictError);
    expect(store.readTranscript(chat.id).messages.map(message => message.content)).toEqual(["Durable replacement"]);
    store.appendMessage({ chatId: chat.id, id: "question-2", role: "user", content: "Next question" });
    await manager.sendMessage(session.sessionId, "Next question", undefined, undefined, { userMessageId: "question-2" });
    expect(seen[1]).toContain("Durable replacement");
    expect(seen[1]).not.toContain("Original question");
    expect(seen[1]).not.toContain("Provider reply");
  });

  it("saves a current reply once through the captured owner and rejects the same stale owner on retry", async () => {
    const { store, chat } = setup();
    store.appendMessage({ chatId: chat.id, id: "question", role: "user", content: "Question" });
    const manager = new ChatSessionManager({ transcripts: store, runner: async () => [{ kind: "token", text: "Reply" }, { kind: "done", finishReason: "stop" }] });
    const session = manager.start({ chatId: chat.id, modelId: "gemma4:e4b" });
    const frames: ChatSessionEnvelopeT[] = [];
    await manager.sendMessage(session.sessionId, "Question", undefined, undefined, { userMessageId: "question", onEvent: frame => { frames.push(frame); } });
    const owner = manager.peekTranscriptOwner(session.sessionId);
    if (!owner) throw new Error("Expected a durable owner");
    expect(frames.every(frame => JSON.stringify(frame.transcriptOwner) === JSON.stringify(owner))).toBe(true);
    store.appendMessage({ chatId: chat.id, id: "reply", role: "assistant", content: "Reply", expectedOwner: owner });
    expect(() => store.appendMessage({ chatId: chat.id, id: "reply-again", role: "assistant", content: "Reply", expectedOwner: owner })).toThrow(TranscriptConflictError);
    expect(store.getChat(chat.id)?.messageCount).toBe(2);
  });

  it("refuses a submitted message id that is not the current durable user turn before provider execution", async () => {
    const { store, chat } = setup();
    store.appendMessage({ chatId: chat.id, id: "current", role: "user", content: "Current question" });
    let calls = 0;
    const manager = new ChatSessionManager({ transcripts: store, runner: async () => { calls++; return [{ kind: "done", finishReason: "stop" }]; } });
    const session = manager.start({ chatId: chat.id, modelId: "gemma4:e4b" });
    await expect(manager.sendMessage(session.sessionId, "Stale question", undefined, undefined, { userMessageId: "foreign" })).rejects.toThrow(/current durable turn/);
    expect(calls).toBe(0);
    expect(store.getChat(chat.id)?.messageCount).toBe(1);
  });

  it("allows a visual-budget notice after the latest user message and rejects an already answered turn", async () => {
    const { store, chat } = setup();
    store.appendMessage({ chatId: chat.id, id: "current", role: "user", content: "Question with images" });
    store.appendMessage({ chatId: chat.id, id: "budget-note", role: "assistant", content: "Some frames were excluded by the visual budget." });
    const requests: string[][] = [];
    const manager = new ChatSessionManager({ transcripts: store, runner: async input => { requests.push(input.messages.map(message => message.content)); return [{ kind: "done", finishReason: "stop" }]; } });
    const session = manager.start({ chatId: chat.id, modelId: "gemma4:e4b" });
    await manager.sendMessage(session.sessionId, "Question with images", undefined, undefined, { userMessageId: "current" });
    expect(requests[0]?.filter(content => content === "Question with images")).toHaveLength(1);
    expect(requests[0]).toContain("Some frames were excluded by the visual budget.");
    store.appendMessage({ chatId: chat.id, id: "reply", role: "assistant", content: "Finished reply", expectedOwner: store.readTranscript(chat.id).owner, turnState: { version: 1, sessionId: session.sessionId, runId: "run", turnId: "turn", sequence: 1, status: "complete", finishReason: "stop" } });
    await expect(manager.sendMessage(session.sessionId, "Question with images", undefined, undefined, { userMessageId: "current" })).rejects.toThrow(/current durable turn/);
    expect(requests).toHaveLength(1);
  });
});
