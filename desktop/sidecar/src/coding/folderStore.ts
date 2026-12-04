// v2.17.0 T061 (DF-94) -- durable Agents (Coding) folders.
//
// Owner decision (2026-11-12): Agents folders live in the sidecar beside
// `sessions.json`, keyed by workspace through their workspace parent folders,
// instead of the desktop window's local storage. The record is the same
// overlay the explorer adapter already edits (folders, session membership,
// user-rename pins), so behavior is unchanged: deleting a folder still moves
// its sessions up and never deletes a session.
//
// Concurrency: every write names the revision it was based on. A write from a
// stale copy is refused, so one window cannot overwrite another's newer edit.
// Writes are serialized and replace the file atomically.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { z } from "zod";

import { nexusHome } from "../../../../core/storage/paths.js";
import { CodingFolderOverlaySchema, type CodingFolderOverlayT } from "../protocol.js";

export type CodingFolderOverlay = CodingFolderOverlayT;


const FileSchema = z
  .object({
    version: z.literal(1),
    revision: z.number().int().nonnegative(),
    overlay: CodingFolderOverlaySchema,
  })
  .strict();

/** `<nexusHome>/coding-folders.json`, next to `sessions.json`. */
export function defaultCodingFoldersPath(homeDirFn?: () => string): string {
  return path.join(nexusHome(homeDirFn), "coding-folders.json");
}

export class CodingFolderConflictError extends Error {
  readonly code = -32010;
  constructor(readonly currentRevision: number) {
    super(
      `Agents folders changed elsewhere (now at revision ${currentRevision}). Reload the folder list and retry.`,
    );
    this.name = "CodingFolderConflictError";
  }
}

export interface CodingFolderSnapshot {
  /** null until the first write: nothing has been stored yet. */
  readonly overlay: CodingFolderOverlay | null;
  readonly revision: number;
}

export class CodingFolderStore {
  private _queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly _filePath: string = defaultCodingFoldersPath()) {}

  async read(): Promise<CodingFolderSnapshot> {
    await this._queue.catch(() => undefined);
    return this._read();
  }

  /** Replace the overlay when `expectedRevision` is still current. */
  write(overlay: unknown, expectedRevision: number): Promise<{ revision: number }> {
    const parsed = CodingFolderOverlaySchema.parse(overlay);
    assertNoCycles(parsed);
    const run = this._queue
      .catch(() => undefined)
      .then(async () => {
        const current = await this._read();
        if (current.revision !== expectedRevision) {
          throw new CodingFolderConflictError(current.revision);
        }
        const revision = current.revision + 1;
        await this._atomicWrite({ version: 1, revision, overlay: parsed });
        return { revision };
      });
    this._queue = run;
    return run;
  }

  private async _read(): Promise<CodingFolderSnapshot> {
    let raw: string;
    try {
      raw = await readFile(this._filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { overlay: null, revision: 0 };
      throw err;
    }
    const file = FileSchema.parse(JSON.parse(raw));
    return { overlay: file.overlay, revision: file.revision };
  }

  private async _atomicWrite(body: z.infer<typeof FileSchema>): Promise<void> {
    await mkdir(path.dirname(this._filePath), { recursive: true });
    const tmp = `${this._filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    try {
      await rename(tmp, this._filePath);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }
}

/** A folder may not be its own ancestor; parents must exist or be workspace roots. */
function assertNoCycles(overlay: CodingFolderOverlay): void {
  const byId = new Map(overlay.folders.map((folder) => [folder.id, folder]));
  for (const folder of overlay.folders) {
    const seen = new Set<string>([folder.id]);
    let parent = folder.parentId;
    while (parent !== null) {
      if (seen.has(parent)) throw new Error(`folder cycle at ${folder.id}`);
      seen.add(parent);
      parent = byId.get(parent)?.parentId ?? null;
    }
  }
}
