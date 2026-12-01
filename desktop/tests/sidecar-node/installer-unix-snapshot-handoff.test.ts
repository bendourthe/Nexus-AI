// @vitest-environment node
/**
 * v2.17.0 T088 (DF-108): a Linux completion of the installer's real runtime
 * step writes ~/.nexus/selected-models.json atomically, and the sidecar's own
 * loader reads exactly the owned ids and recommendations the installer
 * computed. A later completion with a smaller selection leaves no stale
 * recommendation behind, while models the app downloaded since install stay.
 *
 * Runs the installer's Python through its project venv; skipped when that
 * venv is absent (for example in a checkout without the installer set up).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { appendDownloadedId, loadSnapshot } from "../../sidecar/src/models/selectionSnapshot.js";

const repo = path.resolve(__dirname, "../../..");
const installer = path.join(repo, "scripts", "installer");
const python = [path.join(installer, ".venv", "Scripts", "python.exe"), path.join(installer, ".venv", "bin", "python")].find((p) => existsSync(p));
const harness = path.join(__dirname, "..", "fixtures", "installer-unix-completion.py");

interface Completion {
  ok: boolean;
  platformLinux: boolean;
  expectedRecommended: Record<string, string>;
  logs: [string, string][];
}

function complete(home: string, ids: string[]): Completion {
  const result = spawnSync(python!, [harness, home, JSON.stringify(ids)], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, PYTHONPATH: path.join(installer, "src") },
  });
  if (result.status !== 0) throw new Error(`installer harness failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!) as Completion;
}

function chatIds(count: number): string[] {
  const catalog = JSON.parse(readFileSync(path.join(repo, "core", "registry", "catalog.json"), "utf8")) as {
    models: { id: string; type: string; task?: string }[];
  };
  return catalog.models.filter((m) => m.type === "llm" && (m.task === undefined || m.task === "chat")).slice(0, count).map((m) => m.id);
}

let home: string;
afterEach(() => {
  if (home && path.basename(home).startsWith("nexus-unix-complete-")) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!python)("installer Linux completion hands the selection to the sidecar (T088)", () => {
  it("writes the snapshot atomically and the sidecar reads the installer's ids and recommendations", async () => {
    home = mkdtempSync(path.join(os.tmpdir(), "nexus-unix-complete-"));
    const ids = chatIds(3);
    expect(ids).toHaveLength(3);
    const run = complete(home, ids);
    expect(run.platformLinux).toBe(true);
    expect(run.ok).toBe(true);
    expect(run.logs.filter(([level]) => level === "error")).toEqual([]);
    // Only the two contract files remain: no temporary file or lock is left behind.
    expect(readdirSync(path.join(home, ".nexus")).sort()).toEqual(["runtime.json", "selected-models.json"]);
    const snapshot = await loadSnapshot(home);
    expect(snapshot?.orderedIds).toEqual(ids);
    expect(snapshot?.recommendedByTask).toEqual(run.expectedRecommended);
    expect(snapshot?.recommendedByTask.chat).toBeDefined();
    expect(snapshot?.downloadedSinceInstall).toEqual([]);
  });

  it("a later completion replaces stale recommendations and keeps app downloads", async () => {
    home = mkdtempSync(path.join(os.tmpdir(), "nexus-unix-complete-"));
    const ids = chatIds(3);
    complete(home, ids);
    await appendDownloadedId("downloaded-later:1b", home);
    const narrowed = complete(home, [ids[2]!]);
    expect(narrowed.ok).toBe(true);
    const snapshot = await loadSnapshot(home);
    expect(snapshot?.orderedIds).toEqual([ids[2]]);
    expect(snapshot?.recommendedByTask).toEqual(narrowed.expectedRecommended);
    expect(Object.values(snapshot?.recommendedByTask ?? {}).every((id) => id === ids[2])).toBe(true);
    expect(snapshot?.downloadedSinceInstall).toEqual(["downloaded-later:1b"]);
  });
});
