/**
 * v2.2.4 Phase 2 -- installer selection snapshot on disk.
 *
 * `~/.nexus/selected-models.json` is the ordered list of models this install
 * (plus later Settings downloads) owns. Pickers intersect it with on-disk
 * presence so leftover weights from a previous install do not appear.
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { modelTaskTabs } from "../../../../core/registry/catalogFacts.js";

export type TaskKey = "chat" | "agentic" | "image" | "video" | "audio" | "document";

export interface SelectionSnapshot {
  schemaVersion: 1;
  orderedIds: string[];
  recommendedByTask: Partial<Record<TaskKey, string>>;
  downloadedSinceInstall: string[];
}

export const SNAPSHOT_FILENAME = "selected-models.json";
const Id = z.string().min(1).refine(value => value.trim() === value && !value.includes(String.fromCharCode(0)));
const Snapshot = z.object({ schemaVersion: z.literal(1), orderedIds: z.array(Id), downloadedSinceInstall: z.array(Id).default([]), recommendedByTask: z.object({ chat: Id.optional(), agentic: Id.optional(), image: Id.optional(), video: Id.optional(), audio: Id.optional(), document: Id.optional() }).strict().default({}) }).strict();

export function selectionSnapshotPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".nexus", SNAPSHOT_FILENAME);
}

export function emptySnapshot(): SelectionSnapshot {
  return {
    schemaVersion: 1,
    orderedIds: [],
    recommendedByTask: {},
    downloadedSinceInstall: [],
  };
}

export function parseSnapshot(raw: unknown): SelectionSnapshot | null {
  const parsed = Snapshot.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function loadSnapshot(homeDir?: string): Promise<SelectionSnapshot | null> {
  const text = await readBytes(selectionSnapshotPath(homeDir));
  return text === null ? null : decode(text);
}

export async function saveSnapshot(snapshot: SelectionSnapshot, homeDir?: string): Promise<void> {
  const checked = Snapshot.parse(snapshot);
  await updateSnapshot(homeDir, current => {
    if (current && JSON.stringify(current) !== JSON.stringify(checked)) throw new Error("Model ownership already exists; reload it before applying a transactional update.");
    return checked;
  });
}

/** First-run reconstruction: every currently installed non-catalog id, in list order. */
export function migrateFromInstalled(
  models: ReadonlyArray<{ id: string; installed: boolean; source: string; type?: string; task?: string; tags?: readonly string[] }>,
): SelectionSnapshot {
  const installed = models.filter((m) => m.installed && m.source !== "catalog-only");
  const recommendedByTask: SelectionSnapshot["recommendedByTask"] = {};
  for (const model of installed) {
    const task = taskForModel(model);
    if (!task || recommendedByTask[task]) continue;
    if (model.tags?.includes("recommended") || model.task === task) {
      recommendedByTask[task] = model.id;
    }
  }
  return {
    schemaVersion: 1,
    orderedIds: installed.map((m) => m.id),
    recommendedByTask,
    downloadedSinceInstall: [],
  };
}

export async function loadOrMigrate(
  models: ReadonlyArray<{ id: string; installed: boolean; source: string; type?: string; task?: string; tags?: readonly string[]; agentic?: boolean }>,
  homeDir?: string,
): Promise<SelectionSnapshot> {
  if (await readBytes(selectionSnapshotPath(homeDir)) === null) return emptySnapshot();
  return await updateSnapshot(homeDir, current => {
    if (!current) return null;
    const owned = new Set([...current.orderedIds, ...current.downloadedSinceInstall]);
    const recommendations = { ...current.recommendedByTask };
    for (const task of ["chat", "agentic", "image", "video", "audio", "document"] as const) {
      const id = recommendations[task];
      if (!id) continue;
      const model = models.find(value => value.id === id);
      if (!owned.has(id) || !model || !modelTaskTabs(model).includes(task)) delete recommendations[task];
    }
    return { ...current, recommendedByTask: recommendations };
  }) ?? emptySnapshot();
}

export async function appendDownloadedId(id: string, homeDir?: string): Promise<void> {
  Id.parse(id);
  await updateSnapshot(homeDir, previous => {
    const current = previous ?? emptySnapshot();
    if (current.orderedIds.includes(id) || current.downloadedSinceInstall.includes(id)) return current;
    return { ...current, downloadedSinceInstall: [...current.downloadedSinceInstall, id] };
  });
}

async function readBytes(file: string): Promise<string | null> {
  try { return await fs.readFile(file, "utf8"); }
  catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null; throw error; }
}

function decode(text: string): SelectionSnapshot {
  try { const value = parseSnapshot(JSON.parse(text)); if (value) return value; } catch { /* Preserve invalid bytes. */ }
  throw new Error("Invalid selected-models.json; restore a valid ownership snapshot before retrying. Existing bytes were preserved.");
}

/**
 * The lock is held by another writer. On Windows, opening a lock file that the
 * previous holder has just deleted (still delete-pending) fails with EPERM
 * rather than EEXIST, so a concurrent writer must wait for it the same way.
 */
function lockHeld(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "EEXIST" || (platform === "win32" && error.code === "EPERM");
}

async function updateSnapshot(homeDir: string | undefined, update: (current: SelectionSnapshot | null) => SelectionSnapshot | null): Promise<SelectionSnapshot | null> {
  const file = selectionSnapshotPath(homeDir), lockPath = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  let lock: Awaited<ReturnType<typeof fs.open>> | undefined;
  for (let attempt = 0; attempt < 25; attempt++) {
    try { lock = await fs.open(lockPath, "wx", 0o600); break; }
    catch (error) { if (!lockHeld(error)) throw error; await delay(10); }
  }
  if (!lock) throw new Error("Model ownership snapshot is busy; wait for its current update and retry. An abandoned lock needs explicit recovery.");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const before = await readBytes(file), current = before === null ? null : decode(before);
    const next = update(current);
    if (next === null || JSON.stringify(next) === JSON.stringify(current)) return next;
    const checked = Snapshot.parse(next);
    await fs.writeFile(temporary, `${JSON.stringify(checked, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (await readBytes(file) !== before) throw new Error("Model ownership changed during the update; reload and retry. Newer bytes were preserved.");
    await fs.rename(temporary, file);
    return checked;
  } finally {
    try { await fs.rm(temporary, { force: true }); }
    finally { try { await lock.close(); } finally { await fs.rm(lockPath); } }
  }
}

function taskForModel(model: { type?: string; task?: string }): TaskKey | null {
  if (model.task === "chat" || model.task === "agentic" || model.task === "image" || model.task === "video") {
    return model.task;
  }
  if (model.type === "image") return "image";
  if (model.type === "video") return "video";
  if (model.type === "llm") return "chat";
  return null;
}
