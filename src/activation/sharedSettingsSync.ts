/**
 * v2.17.0 T085 (DF-228) -- the extension and the desktop app share one
 * settings store: `~/.nexus/settings.sqlite`, opened with the same validated
 * store code the desktop sidecar uses (owner decision, 2026-11-25).
 *
 * At activation VS Code's user-level `nexus.*` settings (the mirror) are
 * reconciled with the store: a key set only in VS Code is copied in, equal
 * values are left alone, and differing values are a conflict shown once per
 * distinct set of disagreements. The store stays authoritative until the user
 * picks a side. Afterwards each user-level change in VS Code is written with a
 * revision check, retried once if the desktop wrote in between.
 *
 * Nothing here touches the `vscode` module: the caller passes the mirror (from
 * modules/coding/config/settings.ts), the store opener and the prompt, so the
 * logic is exercised against a real SQLite store in tests.
 */

import { createHash } from "node:crypto";

import {
  reconcileSecondaryMirror,
  type SecondaryMirrorEntry,
  type SettingsReconciliationConflict,
  type VersionedSettingsStorePort,
} from "../../core/coding/SettingsBridge.js";
import { assertPublicSettingsKey, parseSettingValue, settingsEqual, type SettingsValue } from "../../core/storage/SettingsValue.js";

export interface SharedSettingsStore extends VersionedSettingsStorePort {
  close(): void;
}

export interface MirrorPort {
  readonly keys: readonly string[];
  userValue(key: string): unknown;
  setUserValue(key: string, value: unknown): PromiseLike<void>;
}

export type ConflictChoice = "desktop" | "editor" | undefined;

export interface SharedSettingsSyncDeps {
  readonly mirror: MirrorPort;
  /** Opens the shared store; each operation opens and closes its own handle. */
  readonly openStore: () => SharedSettingsStore;
  /** Ask once which side wins for these conflicts; undefined keeps the store. */
  readonly ask: (conflicts: readonly SettingsReconciliationConflict[]) => PromiseLike<ConflictChoice>;
  /** Fingerprint of the last conflict set already shown. */
  readonly shown: { get(): string | undefined; set(fingerprint: string): PromiseLike<void> | void };
  readonly log: (line: string) => void;
}

export interface ActivationSyncOutcome {
  readonly copiedToStore: readonly string[];
  readonly conflicts: readonly string[];
  readonly choice: ConflictChoice | "not-asked";
  readonly skipped: readonly { readonly key: string; readonly reason: string }[];
}

/** The user's mirror entries that are valid shared settings; others are reported, not synced. */
function mirrorEntries(mirror: MirrorPort): { entries: SecondaryMirrorEntry[]; skipped: { key: string; reason: string }[] } {
  const entries: SecondaryMirrorEntry[] = [];
  const skipped: { key: string; reason: string }[] = [];
  for (const key of mirror.keys) {
    const raw = mirror.userValue(key);
    if (raw === undefined) continue;
    try {
      assertPublicSettingsKey(key);
      entries.push({ key, mirrorValue: parseSettingValue(key, raw) });
    } catch (error) {
      skipped.push({ key, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { entries, skipped };
}

function fingerprint(conflicts: readonly SettingsReconciliationConflict[]): string {
  const canonical = conflicts
    .map((c) => [c.key, JSON.stringify(c.mirrorValue), JSON.stringify(c.daemonValue)])
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function withStore<T>(deps: SharedSettingsSyncDeps, operation: (store: SharedSettingsStore) => T): T {
  const store = deps.openStore();
  try {
    return operation(store);
  } finally {
    store.close();
  }
}

/** Write one value with a revision check, retrying once on a concurrent change. */
function writeChecked(store: SharedSettingsStore, key: string, value: SettingsValue): "saved" | "unchanged" | "conflict" {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = store.readVersioned(key);
    if (current.exists && settingsEqual(current.value, value)) return "unchanged";
    const result = store.compareAndSet(key, value, current.revision);
    if (result.state !== "conflict") return result.state;
  }
  return "conflict";
}

export async function reconcileAtActivation(deps: SharedSettingsSyncDeps): Promise<ActivationSyncOutcome> {
  const { entries, skipped } = mirrorEntries(deps.mirror);
  for (const item of skipped) deps.log(`[Nexus Code] Not syncing ${item.key}: ${item.reason}`);
  const outcome = withStore(deps, (store) => reconcileSecondaryMirror(store, entries));
  const copied = outcome.applied.map((a) => a.key);
  if (copied.length > 0) deps.log(`[Nexus Code] Copied ${copied.length} setting(s) from VS Code to the shared store: ${copied.join(", ")}`);
  if (outcome.conflicts.length === 0) {
    return { copiedToStore: copied, conflicts: [], choice: "not-asked", skipped };
  }
  const print = fingerprint(outcome.conflicts);
  const conflictKeys = outcome.conflicts.map((c) => c.key);
  if (deps.shown.get() === print) {
    return { copiedToStore: copied, conflicts: conflictKeys, choice: "not-asked", skipped };
  }
  const choice = await deps.ask(outcome.conflicts);
  if (choice === "desktop") {
    for (const conflict of outcome.conflicts) await deps.mirror.setUserValue(conflict.key, conflict.daemonValue);
  } else if (choice === "editor") {
    withStore(deps, (store) => {
      for (const conflict of outcome.conflicts) {
        if (writeChecked(store, conflict.key, conflict.mirrorValue) === "conflict") {
          deps.log(`[Nexus Code] ${conflict.key} changed again in the desktop app; kept the desktop value.`);
        }
      }
    });
  }
  await deps.shown.set(print);
  return { copiedToStore: copied, conflicts: conflictKeys, choice, skipped };
}

export interface EditorChangeOutcome {
  readonly saved: readonly string[];
  readonly unchanged: readonly string[];
  readonly conflicts: readonly string[];
  readonly skipped: readonly { readonly key: string; readonly reason: string }[];
}

/**
 * Write the user-level values of `keys` (just changed in VS Code) to the shared
 * store. A key whose user value was removed is left in the store: removing a VS
 * Code override does not delete the desktop's setting.
 */
export function writeEditorChanges(keys: readonly string[], deps: SharedSettingsSyncDeps): EditorChangeOutcome {
  const saved: string[] = [];
  const unchanged: string[] = [];
  const conflicts: string[] = [];
  const skipped: { key: string; reason: string }[] = [];
  const pending: { key: string; value: SettingsValue }[] = [];
  for (const key of keys) {
    const raw = deps.mirror.userValue(key);
    if (raw === undefined) continue;
    try {
      assertPublicSettingsKey(key);
      pending.push({ key, value: parseSettingValue(key, raw) });
    } catch (error) {
      skipped.push({ key, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  if (pending.length > 0) {
    withStore(deps, (store) => {
      for (const { key, value } of pending) {
        const state = writeChecked(store, key, value);
        (state === "saved" ? saved : state === "unchanged" ? unchanged : conflicts).push(key);
      }
    });
  }
  for (const item of skipped) deps.log(`[Nexus Code] Not syncing ${item.key}: ${item.reason}`);
  for (const key of conflicts) deps.log(`[Nexus Code] ${key} kept changing in the desktop app; the VS Code value was not saved.`);
  return { saved, unchanged, conflicts, skipped };
}
