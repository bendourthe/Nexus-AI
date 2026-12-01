/**
 * v2.17.0 T085 (DF-228): the VS Code extension joins the desktop's settings
 * store. These tests run the extension's sync logic against a real SQLite
 * store file, with the desktop side written through the sidecar's own
 * settings runtime; only the VS Code mirror and the prompt are fakes.
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { SqliteSettingsStore } from "../../../modules/coding/storage/SqliteSettingsStore.js";
import { createSettingsRuntime } from "../../../desktop/sidecar/src/runtime/settingsRuntime.js";
import {
  reconcileAtActivation,
  writeEditorChanges,
  type ConflictChoice,
  type SharedSettingsSyncDeps,
} from "../../../src/activation/sharedSettingsSync.js";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-shared-settings-"));
afterAll(() => {
  if (!path.basename(scratch).startsWith("nexus-shared-settings-")) throw new Error("unexpected scratch");
  rmSync(scratch, { recursive: true, force: true });
});

let next = 0;
function home(): string {
  const dir = path.join(scratch, `home-${next++}`);
  return dir;
}

interface Harness {
  readonly deps: SharedSettingsSyncDeps;
  readonly user: Map<string, unknown>;
  readonly desktop: ReturnType<typeof createSettingsRuntime>;
  readonly asked: ConflictChoice[];
  readonly log: string[];
  readonly dbPath: string;
}

function harness(keys: string[], user: Record<string, unknown>, choice: ConflictChoice = undefined): Harness {
  const dir = home();
  const desktop = createSettingsRuntime({ home: dir });
  const values = new Map(Object.entries(user));
  const asked: ConflictChoice[] = [];
  const log: string[] = [];
  let shown: string | undefined;
  const deps: SharedSettingsSyncDeps = {
    mirror: {
      keys,
      userValue: (key) => values.get(key),
      setUserValue: async (key, value) => {
        values.set(key, value);
      },
    },
    openStore: () => new SqliteSettingsStore(desktop.dbPath, path.join(dir, "settings.json")),
    ask: async () => {
      asked.push(choice);
      return choice;
    },
    shown: { get: () => shown, set: (fingerprint) => void (shown = fingerprint) },
    log: (line) => log.push(line),
  };
  return { deps, user: values, desktop, asked, log, dbPath: desktop.dbPath };
}

const KEYS = ["nexus.coding.editMode", "nexus.coding.maxAgentIterations", "nexus.memory.compression.enabled", "nexus.serving.token", "nexus.diffusion.tierOverride"];

describe("extension and desktop share one settings store (T085, DF-228)", () => {
  it("copies VS Code-only user values into the store, ignores unset keys, and the desktop reads them", async () => {
    const h = harness(KEYS, { "nexus.coding.editMode": "ask", "nexus.coding.maxAgentIterations": 12 });
    const outcome = await reconcileAtActivation(h.deps);
    expect([...outcome.copiedToStore].sort()).toEqual(["nexus.coding.editMode", "nexus.coding.maxAgentIterations"]);
    expect(h.asked).toEqual([]);
    expect(h.desktop.port.get("nexus.coding.maxAgentIterations")).toBe(12);
    expect(h.desktop.port.get("nexus.memory.compression.enabled")).toBeUndefined();
  });

  it("asks once per distinct conflict and, by default, keeps the desktop value", async () => {
    const h = harness(KEYS, { "nexus.coding.editMode": "ask" });
    const before = h.desktop.port.readVersioned("nexus.coding.editMode");
    h.desktop.port.compareAndSet("nexus.coding.editMode", "auto", before.revision);
    const first = await reconcileAtActivation(h.deps);
    expect(first.conflicts).toEqual(["nexus.coding.editMode"]);
    expect(h.asked).toEqual([undefined]);
    expect(h.desktop.port.get("nexus.coding.editMode")).toBe("auto");
    await reconcileAtActivation(h.deps);
    expect(h.asked).toHaveLength(1);
    // A different disagreement is a new conflict and is asked again.
    h.user.set("nexus.coding.editMode", "manual");
    await reconcileAtActivation(h.deps);
    expect(h.asked).toHaveLength(2);
  });

  it("applies the desktop value to VS Code when the user picks the desktop", async () => {
    const h = harness(KEYS, { "nexus.coding.maxAgentIterations": 5 }, "desktop");
    const read = h.desktop.port.readVersioned("nexus.coding.maxAgentIterations");
    h.desktop.port.compareAndSet("nexus.coding.maxAgentIterations", 40, read.revision);
    await reconcileAtActivation(h.deps);
    expect(h.user.get("nexus.coding.maxAgentIterations")).toBe(40);
    expect(h.desktop.port.get("nexus.coding.maxAgentIterations")).toBe(40);
  });

  it("writes the VS Code value to the store with a revision when the user picks VS Code", async () => {
    const h = harness(KEYS, { "nexus.coding.maxAgentIterations": 5 }, "editor");
    const read = h.desktop.port.readVersioned("nexus.coding.maxAgentIterations");
    h.desktop.port.compareAndSet("nexus.coding.maxAgentIterations", 40, read.revision);
    const revision = h.desktop.port.readVersioned("nexus.coding.maxAgentIterations").revision;
    await reconcileAtActivation(h.deps);
    const after = h.desktop.port.readVersioned("nexus.coding.maxAgentIterations");
    expect(after.value).toBe(5);
    expect(after.revision).toBeGreaterThan(revision);
  });

  it("never syncs the serving token or a value the store would reject", async () => {
    const h = harness(KEYS, {
      "nexus.serving.token": "secret-token",
      "nexus.memory.compression.enabled": "yes",
      "nexus.diffusion.tierOverride": "diffusion-imaginary",
      "nexus.coding.editMode": "ask",
    });
    const outcome = await reconcileAtActivation(h.deps);
    expect(outcome.copiedToStore).toEqual(["nexus.coding.editMode"]);
    expect(outcome.skipped.map((s) => s.key).sort()).toEqual([
      "nexus.diffusion.tierOverride",
      "nexus.memory.compression.enabled",
      "nexus.serving.token",
    ]);
    expect(h.desktop.port.get("nexus.serving.token")).toBeUndefined();
    expect(h.desktop.port.get("nexus.memory.compression.enabled")).toBeUndefined();
    expect(h.log.join("\n")).not.toContain("secret-token");
  });

  it("writes later VS Code edits with revision checks and keeps desktop settings a user override removed", () => {
    const h = harness(KEYS, { "nexus.coding.editMode": "ask" });
    expect(writeEditorChanges(["nexus.coding.editMode"], h.deps).saved).toEqual(["nexus.coding.editMode"]);
    expect(writeEditorChanges(["nexus.coding.editMode"], h.deps).unchanged).toEqual(["nexus.coding.editMode"]);
    h.user.delete("nexus.coding.editMode");
    const removed = writeEditorChanges(["nexus.coding.editMode"], h.deps);
    expect(removed.saved).toEqual([]);
    expect(h.desktop.port.get("nexus.coding.editMode")).toBe("ask");
  });

  it("retries once when the desktop writes between the read and the write", () => {
    const h = harness(KEYS, { "nexus.coding.maxAgentIterations": 9 });
    let interleaved = false;
    const deps: SharedSettingsSyncDeps = {
      ...h.deps,
      openStore: () => {
        const store = h.deps.openStore();
        const compareAndSet = store.compareAndSet.bind(store);
        store.compareAndSet = (key, value, expected) => {
          if (!interleaved) {
            interleaved = true;
            const fresh = h.desktop.port.readVersioned(key);
            h.desktop.port.compareAndSet(key, 33, fresh.revision);
          }
          return compareAndSet(key, value, expected);
        };
        return store;
      },
    };
    const outcome = writeEditorChanges(["nexus.coding.maxAgentIterations"], deps);
    expect(outcome.saved).toEqual(["nexus.coding.maxAgentIterations"]);
    expect(h.desktop.port.get("nexus.coding.maxAgentIterations")).toBe(9);
  });

  it("reports a store it cannot open instead of writing anywhere else", async () => {
    const h = harness(KEYS, { "nexus.coding.editMode": "ask" });
    mkdirSync(path.dirname(h.dbPath), { recursive: true });
    writeFileSync(h.dbPath, "this is not a sqlite database");
    await expect(reconcileAtActivation(h.deps)).rejects.toThrow();
    expect(() => writeEditorChanges(["nexus.coding.editMode"], h.deps)).toThrow();
  });

  it("survives a restart: values written by either side are read by fresh handles of the other", async () => {
    const h = harness(KEYS, { "nexus.coding.editMode": "ask" });
    await reconcileAtActivation(h.deps);
    const restartedDesktop = createSettingsRuntime({ home: path.dirname(h.dbPath) });
    expect(restartedDesktop.port.get("nexus.coding.editMode")).toBe("ask");
    const read = restartedDesktop.port.readVersioned("nexus.coding.maxAgentIterations");
    restartedDesktop.port.compareAndSet("nexus.coding.maxAgentIterations", 21, read.revision);
    const extension = h.deps.openStore();
    try {
      expect(extension.get("nexus.coding.maxAgentIterations")).toBe(21);
    } finally {
      extension.close();
    }
    vi.restoreAllMocks();
  });
});
