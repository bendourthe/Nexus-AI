// @vitest-environment node
/**
 * v2.17.0 T080 full-load finding: on Windows, opening the ownership lock file
 * while the previous holder's delete is still pending fails with EPERM, not
 * EEXIST. Observed under full-suite load as a lost concurrent update
 * ("EPERM: operation not permitted, open ...selected-models.json.lock"). A
 * writer must wait for that lock like any held lock; elsewhere EPERM is a real
 * permission failure and still surfaces.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { appendDownloadedId, loadSnapshot, saveSnapshot } from "../sidecar/src/models/selectionSnapshot";

const homes: string[] = [];
const realPlatform = process.platform;

async function home(): Promise<string> {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-v217-ownership-lock-"));
  homes.push(value);
  return value;
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

/** The first open of the lock file fails as a delete-pending file does on Windows. */
function deletePendingLockOnce(): { lockOpens: () => number } {
  const realOpen = fs.open.bind(fs);
  let opens = 0;
  vi.spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
    if (String(file).endsWith("selected-models.json.lock")) {
      opens += 1;
      if (opens === 1) {
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${String(file)}'`), { code: "EPERM" });
      }
    }
    return realOpen(file, ...(rest as [never]));
  });
  return { lockOpens: () => opens };
}

afterEach(async () => {
  vi.restoreAllMocks();
  setPlatform(realPlatform);
  for (const value of homes.splice(0)) await fs.rm(value, { recursive: true, force: true });
});

const SELECTION = {
  schemaVersion: 1 as const, orderedIds: ["chat-choice"], recommendedByTask: { chat: "chat-choice" }, downloadedSinceInstall: [],
};

describe("model ownership lock on Windows", () => {
  it("waits for a delete-pending lock (EPERM) instead of losing the update", async () => {
    const directory = await home();
    await saveSnapshot(SELECTION, directory);
    setPlatform("win32");
    const lock = deletePendingLockOnce();
    await appendDownloadedId("download-1", directory);
    expect(lock.lockOpens()).toBe(2);
    expect((await loadSnapshot(directory))?.downloadedSinceInstall).toEqual(["download-1"]);
  });

  it("still surfaces EPERM as a failure on other platforms", async () => {
    const directory = await home();
    await saveSnapshot(SELECTION, directory);
    setPlatform("linux");
    const lock = deletePendingLockOnce();
    await expect(appendDownloadedId("download-1", directory)).rejects.toMatchObject({ code: "EPERM" });
    expect(lock.lockOpens()).toBe(1);
    expect((await loadSnapshot(directory))?.downloadedSinceInstall).toEqual([]);
  });
});
