// v2.17.0 T112 (DF-304): Chat folder memories are listed and forgotten through
// the same confirmed Forget flow as Agents, keyed `chat-folder:<folderId>`.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { CodingMemoryForgetDecisionResponse, CodingMemoryForgetPrepareResponse, CodingMemorySnapshotResponse } from "../sidecar/src/protocol";

const fixtures: Array<{ root: string; memory: MemorySubsystem; ctx: ReturnType<typeof createHandlerContext> }> = [];
afterEach(async () => {
  for (const { ctx, memory } of fixtures) { ctx.memoryConfirmation.coordinator?.dispose(); await Promise.resolve(); memory.close(); }
  for (const { root } of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-folder-forget-"));
  const folders = new Map([["folder-alpha", { id: "folder-alpha", name: "Project Alpha" }], ["folder-beta", { id: "folder-beta", name: "Project Beta" }]]);
  const ctx = { ...createHandlerContext({ pid: process.pid, platform: process.platform }), chatFolders: (id: string) => folders.get(id) ?? null };
  const memory = new MemorySubsystem({ dbPath: path.join(root, "memory.db"), embeddingModel: null });
  fixtures.push({ root, memory, ctx });
  ctx.memoryConfirmation.records = memory;
  const episodic = memory.episodicMemory;
  if (!episodic) throw new Error(memory.failureReason ?? "Memory unavailable");
  const record = (context: string, scopeId: string) => episodic.record({
    sessionId: "chat-1", action: "chat-turn", context, outcome: null, timestamp: Date.now(), tags: ["chat"], scopeId,
    provenance: { source: "llm_extracted", sourceSessionId: "chat-1", sourceMessageId: null, timestamp: Date.now(), confidence: 0.5 },
  });
  await record("The deploy target for this project is staging-blue-7.", "folder-alpha");
  await record("Beta keeps its own deploy target.", "folder-beta");
  const snapshot = async (owner: string) => CodingMemorySnapshotResponse.parse(await dispatch("coding.memory.snapshot", { sessionId: owner }, ctx)).snapshot;
  return { ctx, folders, memory, snapshot };
}

describe("Chat folder memory view", () => {
  it("lists only the folder's memories and forgets one after approval, leaving other folders intact", async () => {
    const f = await fixture();
    const alpha = await f.snapshot("chat-folder:folder-alpha");
    const records = alpha.recordSnapshot?.records ?? [];
    expect(records.map(r => r.content)).toEqual([expect.stringContaining("staging-blue-7")]);
    const ref = records[0]!.ref;
    const prepared = CodingMemoryForgetPrepareResponse.parse(await dispatch("coding.memory.forget.prepare", { sessionId: "chat-folder:folder-alpha", ref }, f.ctx));
    if (prepared.state !== "pending") throw new Error("Expected a pending confirmation");
    expect(prepared.approval.description).toContain('"Project Alpha" folder');
    const decided = CodingMemoryForgetDecisionResponse.parse(await dispatch("coding.memory.forget.decide", {
      sessionId: "chat-folder:folder-alpha", requestId: prepared.approval.requestId, argumentHash: prepared.approval.argumentHash, decision: "approve",
    }, f.ctx));
    expect(decided).toEqual({ accepted: true, state: "deleted", existed: true });
    expect((await f.snapshot("chat-folder:folder-alpha")).recordSnapshot?.records).toEqual([]);
    expect((await f.snapshot("chat-folder:folder-beta")).recordSnapshot?.records.map(r => r.content)).toEqual([expect.stringContaining("Beta")]);
  });

  it("refuses another folder's record and a folder that no longer exists", async () => {
    const f = await fixture();
    const beta = (await f.snapshot("chat-folder:folder-beta")).recordSnapshot!.records[0]!.ref;
    await expect(dispatch("coding.memory.forget.prepare", { sessionId: "chat-folder:folder-alpha", ref: beta }, f.ctx)).rejects.toThrow(/workspace/);
    f.folders.delete("folder-alpha");
    await expect(dispatch("coding.memory.snapshot", { sessionId: "chat-folder:folder-alpha" }, f.ctx)).rejects.toThrow(/no longer exists/);
  });
});
