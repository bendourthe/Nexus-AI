/**
 * v2.17.0 T061 (DF-94) -- Agents folders persist in the sidecar.
 *
 * The adapter talks to the real CodingFolderStore on a temporary file; a
 * "restart" is a new store and a new adapter over the same file.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CodingFolderStore } from "../sidecar/src/coding/folderStore";
import type { CodingSessionSummaryT } from "../sidecar/src/protocol";
import {
  CODING_FOLDER_OVERLAY_KEY,
  createCodingSessionsAsChatExplorer,
  type CodingExplorerBackend,
} from "../src/shared/explorer/codingSessionsAsChatExplorer";

function session(id: string): CodingSessionSummaryT {
  return {
    sessionId: id,
    title: `Session ${id}`,
    modelId: "gemma4:e4b",
    createdAt: "2026-11-12T00:00:00.000Z",
    lastMessageAt: "2026-11-12T00:00:00.000Z",
    messageCount: 1,
    family: "gemma",
  } as unknown as CodingSessionSummaryT;
}

function backendOver(store: CodingFolderStore, rows: CodingSessionSummaryT[]): CodingExplorerBackend & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    async listSessions() { return [...rows]; },
    async startSession() { throw new Error("not used"); },
    async renameSession(id, title) { const row = rows.find((r) => r.sessionId === id)!; row.title = title; return row; },
    async deleteSession(id) { deleted.push(id); },
    readFolders: () => store.read(),
    writeFolders: (overlay, expected) => store.write(overlay, expected),
  };
}

const client = (backend: CodingExplorerBackend) =>
  createCodingSessionsAsChatExplorer({
    backend,
    getWorkspaceSelection: () => ({ roots: ["C:\\work"], primaryRoot: "C:\\work" }),
    getModelId: () => "gemma4:e4b",
  });

const folderNames = (tree: { children: readonly { folder: { name: string } | null; children: readonly unknown[] }[] }): string[] =>
  JSON.stringify(tree).match(/"name":"[^"]+"/g)?.map((s) => s.slice(8, -1)) ?? [];

describe("durable Agents folders (T061)", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nexus-t061-"));
    file = join(dir, "coding-folders.json");
    window.localStorage.clear();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("imports the window's local folders once, clears them, and keeps them across a restart", async () => {
    window.localStorage.setItem(
      CODING_FOLDER_OVERLAY_KEY,
      JSON.stringify({
        folders: [{ id: "f-old", parentId: null, name: "Old local folder", color: null, icon: null, createdAt: 1, updatedAt: 1 }],
        sessionFolders: { s1: "f-old" },
        userRenamed: {},
      }),
    );
    const rows = [session("s1")];
    const first = client(backendOver(new CodingFolderStore(file), rows));
    expect(folderNames(await first.listTree())).toContain("Old local folder");
    expect(window.localStorage.getItem(CODING_FOLDER_OVERLAY_KEY)).toBeNull();
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.revision).toBe(1);
    expect(stored.overlay.sessionFolders).toEqual({ s1: "f-old" });

    // Restart: a new store and adapter over the same file; local storage is empty.
    const second = client(backendOver(new CodingFolderStore(file), rows));
    const created = await second.createFolder({ parentId: null, name: "Durable folder" });
    const third = client(backendOver(new CodingFolderStore(file), rows));
    const names = folderNames(await third.listTree());
    expect(names).toEqual(expect.arrayContaining(["Old local folder", "Durable folder"]));
    expect(created.id).toBeTruthy();
  });

  it("moves a folder's sessions up on delete and never deletes a session", async () => {
    const rows = [session("s1"), session("s2")];
    const backend = backendOver(new CodingFolderStore(file), rows);
    const c = client(backend);
    const folder = await c.createFolder({ parentId: null, name: "Work" });
    await c.moveChat("s1", folder.id);
    await c.moveChat("s2", folder.id);
    await c.deleteFolder(folder.id);
    expect(backend.deleted).toEqual([]);
    const after = await new CodingFolderStore(file).read();
    expect(after.overlay?.folders.some((f) => f.id === folder.id)).toBe(false);
    expect(after.overlay?.sessionFolders.s1 ?? null).toBeNull();
    expect(JSON.stringify(await client(backendOver(new CodingFolderStore(file), rows)).listTree())).toContain("s1");
  });

  it("refuses a write from a stale copy so another window's edit is not lost", async () => {
    const rows = [session("s1")];
    const a = client(backendOver(new CodingFolderStore(file), rows));
    const b = client(backendOver(new CodingFolderStore(file), rows));
    await a.listTree();
    await b.listTree();
    await a.createFolder({ parentId: null, name: "From A" });
    await expect(b.createFolder({ parentId: null, name: "From B" })).rejects.toThrow(/changed elsewhere/);
    const stored = await new CodingFolderStore(file).read();
    expect(stored.overlay?.folders.map((f) => f.name)).toEqual(["From A"]);
  });

  it("still lists sessions when the folder store cannot be read, and refuses folder edits", async () => {
    const rows = [session("s1")];
    const backend = backendOver(new CodingFolderStore(file), rows);
    backend.readFolders = async () => { throw new Error("folder store unreadable"); };
    const c = client(backend);
    expect(JSON.stringify(await c.listTree())).toContain("s1");
    await expect(c.createFolder({ parentId: null, name: "X" })).rejects.toThrow("folder store unreadable");
  });
});
