import type * as vscode from "vscode";
import type { SettingsStore } from "../../core/storage/SettingsStore.js";
import { parseSettingsValue, type SettingsValue } from "../../core/storage/SettingsValue.js";

/**
 * v2.17.0 T051 (DF-174): a `SettingsStore` over a VS Code Memento (the
 * extension's `globalState`), so core registries such as `ModelPinRegistry`
 * persist per user in the extension the way the desktop persists them in its
 * settings database. Values are validated on read like the other stores.
 */
export function mementoSettingsStore(memento: vscode.Memento): SettingsStore {
  return {
    async get(key: string): Promise<SettingsValue | undefined> {
      const value = memento.get<unknown>(key);
      return value === undefined ? undefined : parseSettingsValue(value);
    },
    async set(key: string, value: SettingsValue): Promise<void> {
      await memento.update(key, parseSettingsValue(value));
    },
    async delete(key: string): Promise<void> {
      await memento.update(key, undefined);
    },
  };
}
