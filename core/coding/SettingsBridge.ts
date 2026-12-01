/**
 * v1.1.0 Phase 11.8 -- settings bridge.
 *
 * Settings configured in the extension write back to the daemon's
 * `SettingsStore`; the desktop app and the extension share one store
 * (SQLite-backed in production, in-memory in tests). The bridge exposes
 * three pieces:
 *
 *   - `SettingsStorePort`: the storage abstraction the daemon implements.
 *   - `buildSettingsGetHandler` / `buildSettingsSetHandler`: IPC handlers
 *     the proxy mounts behind `settings.get` and `settings.set`.
 *   - `reconcileSecondaryMirror`: the activation-time worker that compares
 *     VS Code's own `nexus.coding.*` settings (the secondary mirror) with
 *     the daemon's authoritative store and surfaces a one-time dialog
 *     payload when they diverge.
 */

import { assertSettingsKey, assertPublicSettingsKey, assertSettingsRevision, parseSettingValue, parseSettingsValue, settingsEqual, type SettingsObject, type SettingsRead, type SettingsValue, type SettingsWrite } from "../storage/SettingsValue.js";

export interface SettingsStorePort {
  get(key: string): SettingsValue | undefined;
  set(key: string, value: SettingsValue): void;
  /** Snapshot of every `nexus.*` key currently in the store. */
  snapshot(): SettingsObject;
}

export interface VersionedSettingsStorePort extends SettingsStorePort {
  readVersioned(key: string): SettingsRead;
  compareAndSet(key: string, value: SettingsValue, expectedRevision: number): SettingsWrite;
}

export interface SettingsGetRequest {
  readonly key: string;
}

export type SettingsGetResponse = SettingsRead;

export interface SettingsSetRequest {
  readonly key: string;
  readonly value: SettingsValue;
  readonly expectedRevision: number;
}

export type SettingsSetResponse = SettingsWrite;

export const SETTINGS_GET_METHOD = "settings.get";
export const SETTINGS_SET_METHOD = "settings.set";

const SETTINGS_KEY_PREFIX = "nexus.";

export function buildSettingsGetHandler(
  store: VersionedSettingsStorePort,
): (request: SettingsGetRequest) => SettingsGetResponse {
  return (request) => {
    assertPublicSettingsKey(request?.key);
    return Object.freeze(store.readVersioned(request.key));
  };
}

export function buildSettingsSetHandler(
  store: VersionedSettingsStorePort,
): (request: SettingsSetRequest) => SettingsSetResponse {
  return (request) => {
    assertPublicSettingsKey(request?.key);
    const value = parseSettingValue(request.key, request.value);
    assertSettingsRevision(request.expectedRevision);
    return Object.freeze(store.compareAndSet(request.key, value, request.expectedRevision));
  };
}

// ---------------------------------------------------------------------------
// In-memory store (testing + activation fallback)
// ---------------------------------------------------------------------------

export class InMemorySettingsStore implements VersionedSettingsStorePort {
  private readonly _data = new Map<string, SettingsValue>();
  private _revision = 0;

  constructor(seed: SettingsObject = {}) {
    for (const [key, value] of Object.entries(seed)) this._data.set(key, parseSettingValue(key, value));
  }

  get(key: string): SettingsValue | undefined {
    const value = this._data.get(key);
    return value === undefined ? undefined : parseSettingsValue(value);
  }

  set(key: string, value: SettingsValue): void {
    const parsed = parseSettingValue(key, value);
    const current = this._data.get(key);
    if (current !== undefined && settingsEqual(current, parsed)) return;
    this._data.set(key, parsed);
    this._revision++;
  }

  snapshot(): SettingsObject {
    return Object.freeze(Object.fromEntries([...this._data].map(([key, value]) => [key, parseSettingsValue(value)] as const)));
  }

  readVersioned(key: string): SettingsRead {
    assertSettingsKey(key);
    const value = this.get(key);
    return { key, exists: value !== undefined, value: value ?? null, revision: this._revision };
  }

  compareAndSet(key: string, value: SettingsValue, expectedRevision: number): SettingsWrite {
    const parsed = parseSettingValue(key, value);
    assertSettingsRevision(expectedRevision);
    const current = this.readVersioned(key);
    if (current.revision !== expectedRevision) return { state: "conflict", current, message: "Settings changed. Reload the committed value before retrying." };
    const changed = !current.exists || !settingsEqual(current.value, parsed);
    this.set(key, parsed);
    return { ...this.readVersioned(key), state: changed ? "saved" : "unchanged" };
  }
}

// ---------------------------------------------------------------------------
// Secondary-mirror reconciliation
// ---------------------------------------------------------------------------

export interface SecondaryMirrorEntry {
  readonly key: string;
  /** Value currently configured in the secondary mirror (e.g. VS Code Settings). */
  readonly mirrorValue: SettingsValue;
}

export interface SettingsReconciliationConflict {
  readonly key: string;
  readonly mirrorValue: SettingsValue;
  readonly daemonValue: SettingsValue;
}

export interface SettingsReconciliationOutcome {
  readonly applied: readonly { readonly key: string; readonly value: SettingsValue }[];
  readonly conflicts: readonly SettingsReconciliationConflict[];
}

/**
 * Reconcile a snapshot of the VS Code-side settings mirror against the
 * daemon's authoritative store.
 *
 *  - Keys present only in the mirror copy through to the daemon.
 *  - Keys present in both with equal values: no-op.
 *  - Keys present in both with different values: surfaced as a conflict
 *    so the extension can show a one-time dialog. The daemon value wins
 *    by default -- the user explicitly resolves via the dialog.
 *
 * Pure function: returns the outcome and applies the mutations through
 * the supplied store. Tests assert against the outcome shape.
 */
export function reconcileSecondaryMirror(
  store: SettingsStorePort,
  mirror: readonly SecondaryMirrorEntry[],
): SettingsReconciliationOutcome {
  const applied: { key: string; value: SettingsValue }[] = [];
  const conflicts: SettingsReconciliationConflict[] = [];
  for (const entry of mirror) {
    if (!entry.key.startsWith(SETTINGS_KEY_PREFIX)) continue;
    const current = store.get(entry.key);
    if (current === undefined) {
      store.set(entry.key, entry.mirrorValue);
      applied.push({ key: entry.key, value: entry.mirrorValue });
      continue;
    }
    if (!settingsEqual(current, entry.mirrorValue)) {
      conflicts.push({
        key: entry.key,
        mirrorValue: entry.mirrorValue,
        daemonValue: current,
      });
    }
  }
  return Object.freeze({
    applied: Object.freeze(applied),
    conflicts: Object.freeze(conflicts),
  });
}
