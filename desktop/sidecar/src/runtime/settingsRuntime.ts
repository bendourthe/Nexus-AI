import path from "node:path";
import { nexusHome } from "../../../../core/storage/paths.js";
import type { SettingsStore } from "../../../../core/storage/SettingsStore.js";
import type { VersionedSettingsStorePort } from "../../../../core/coding/SettingsBridge.js";
import { SqliteSettingsStore } from "../../../../modules/coding/storage/SqliteSettingsStore.js";

export interface SettingsRuntime {
  readonly store: SettingsStore;
  readonly port: VersionedSettingsStorePort;
  readonly dbPath: string;
}

/** Short operations own and close their connection; both ports use one file. */
export function createSettingsRuntime(options: { home?: string; legacyJsonPath?: string; dbPath?: string } = {}): SettingsRuntime {
  const home = options.home ?? nexusHome();
  const dbPath = options.dbPath ?? path.join(home, "settings.sqlite");
  const legacy = options.legacyJsonPath ?? path.join(home, "settings.json");
  function owned<T>(operation: (owner: SqliteSettingsStore) => T): T {
    const owner = new SqliteSettingsStore(dbPath, legacy);
    try { return operation(owner); } finally { owner.close(); }
  }
  const port: VersionedSettingsStorePort = {
    get: key => owned(owner => owner.get(key)),
    set: (key, value) => { owned(owner => owner.set(key, value)); },
    snapshot: () => owned(owner => owner.snapshot()),
    readVersioned: key => owned(owner => owner.readVersioned(key)),
    compareAndSet: (key, value, expectedRevision) => owned(owner => owner.compareAndSet(key, value, expectedRevision)),
  };
  return {
    dbPath, port,
    store: {
      get: async key => port.get(key),
      set: async (key, value) => { port.set(key, value); },
      delete: async key => { owned(owner => owner.delete(key)); },
    },
  };
}

let runtime: SettingsRuntime | null = null;
export function settingsRuntime(): SettingsRuntime {
  runtime ??= createSettingsRuntime();
  return runtime;
}
