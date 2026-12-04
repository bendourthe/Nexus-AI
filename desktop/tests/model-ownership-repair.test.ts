// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { appendDownloadedId, loadOrMigrate, loadSnapshot, saveSnapshot, selectionSnapshotPath, type SelectionSnapshot } from "../sidecar/src/models/selectionSnapshot";

const homes = new Set<string>();
async function home(): Promise<string> { const value = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-v217-model-ownership-")); homes.add(value); return value; }
afterEach(async () => {
  for (const value of homes) {
    if (path.dirname(value) !== path.resolve(os.tmpdir()) || !path.basename(value).startsWith("nexus-v217-model-ownership-")) throw new Error("Unexpected model ownership cleanup path");
    await fs.rm(value, { recursive: true, force: true });
  }
  homes.clear();
});
const selection = (): SelectionSnapshot => ({ schemaVersion: 1, orderedIds: ["embeddinggemma", "chat-choice", "image-choice", "audio-choice", "document-choice"], recommendedByTask: { chat: "embeddinggemma", agentic: "chat-choice", image: "image-choice", audio: "audio-choice", document: "document-choice" }, downloadedSinceInstall: ["settings-choice"] });
const rows = [
  { id: "embeddinggemma", type: "embed", task: "embed", installed: true, source: "ollama" },
  { id: "chat-choice", type: "llm", task: "chat", agentic: true, installed: true, source: "registry" },
  { id: "image-choice", type: "image", task: "image", installed: false, source: "catalog-only" },
  { id: "audio-choice", type: "audio", task: "audio", installed: true, source: "registry" },
  { id: "document-choice", type: "document", task: "document", installed: true, source: "registry" },
];

describe("actual model ownership repair", () => {
  it("rewrites only invalid recommendations and preserves owned order, downloads and valid preferences across reopen", async () => {
    const directory = await home(), before = selection(); await saveSnapshot(before, directory);
    const repaired = await loadOrMigrate(rows, directory);
    expect(repaired).toEqual({ ...before, recommendedByTask: { agentic: "chat-choice", image: "image-choice", audio: "audio-choice", document: "document-choice" } });
    expect(await loadSnapshot(directory)).toEqual(repaired);
    const bytes = await fs.readFile(selectionSnapshotPath(directory), "utf8");
    await loadOrMigrate(rows, directory);
    expect(await fs.readFile(selectionSnapshotPath(directory), "utf8")).toBe(bytes);
  });

  it("serializes concurrent repair and Settings ownership updates without losing either", async () => {
    const directory = await home(); await saveSnapshot(selection(), directory);
    await Promise.all([loadOrMigrate(rows, directory), ...Array.from({ length: 6 }, (_, index) => appendDownloadedId(`download-${index}`, directory))]);
    const current = await loadSnapshot(directory);
    expect(current?.recommendedByTask.chat).toBeUndefined();
    expect(new Set(current?.downloadedSinceInstall)).toEqual(new Set(["settings-choice", ...Array.from({ length: 6 }, (_, index) => `download-${index}`)]));
    expect(current?.orderedIds).toEqual(selection().orderedIds);
    await expect(saveSnapshot(selection(), directory)).rejects.toThrow(/already exists/);
    expect(await loadSnapshot(directory)).toEqual(current);
  });

  it("preserves malformed bytes and refuses a locked transaction instead of claiming repaired ownership", async () => {
    const directory = await home(), file = selectionSnapshotPath(directory); await fs.mkdir(path.dirname(file), { recursive: true });
    const bad = JSON.stringify({ ...selection(), orderedIds: ["valid", 42] }); await fs.writeFile(file, bad);
    await expect(loadOrMigrate(rows, directory)).rejects.toThrow(/Invalid selected-models/);
    await expect(appendDownloadedId("new", directory)).rejects.toThrow(/Invalid selected-models/);
    expect(await fs.readFile(file, "utf8")).toBe(bad);
    await fs.writeFile(file, JSON.stringify(selection()));
    const lock = await fs.open(`${file}.lock`, "wx");
    try { await expect(loadOrMigrate(rows, directory)).rejects.toThrow(/busy/); expect(await fs.readFile(file, "utf8")).toBe(JSON.stringify(selection())); }
    finally { await lock.close(); await fs.rm(`${file}.lock`); }
  });

  it("keeps a missing snapshot empty and adds ownership only for the explicit Settings download", async () => {
    const directory = await home();
    expect((await loadOrMigrate(rows, directory)).orderedIds).toEqual([]);
    await expect(fs.stat(selectionSnapshotPath(directory))).rejects.toMatchObject({ code: "ENOENT" });
    await appendDownloadedId("explicit-existing-catalog-choice", directory);
    expect(await loadSnapshot(directory)).toEqual({ schemaVersion: 1, orderedIds: [], downloadedSinceInstall: ["explicit-existing-catalog-choice"], recommendedByTask: {} });
  });
});
