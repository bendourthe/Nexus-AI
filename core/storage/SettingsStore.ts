/**
 * v1.0.0 Phase 5.6 -- minimal SettingsStore for persisting cross-session
 * preferences (pin sets, default model, telemetry opt-in, etc.).
 *
 * Typed asynchronous storage port. Production adapts the canonical SQLite
 * owner in src/storage/SqliteSettingsStore.ts; the JSON adapter below remains
 * available for legacy compatibility, and the in-memory adapter is for tests.
 *
 * Phase 2.6 was scheduled to ship this; it slipped (see v1.0.0 known
 * gaps). Phase 5.6 introduces the minimum surface needed to wire
 * `ModelPinRegistry`. Future phases extend the same key namespace
 * (`nexus.<scope>.<key>`).
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { isSettingsObject, parseSettingsValue, type SettingsValue } from "./SettingsValue.js";

export interface SettingsStore {
  get(key: string): Promise<SettingsValue | undefined>;
  set(key: string, value: SettingsValue): Promise<void>;
  delete(key: string): Promise<void>;
}

export class InMemorySettingsStore implements SettingsStore {
  private readonly _data = new Map<string, SettingsValue>();

  async get(key: string): Promise<SettingsValue | undefined> {
    const value = this._data.get(key);
    return value === undefined ? undefined : parseSettingsValue(value);
  }

  async set(key: string, value: SettingsValue): Promise<void> {
    this._data.set(key, parseSettingsValue(value));
  }

  async delete(key: string): Promise<void> {
    this._data.delete(key);
  }

  /** Test helper: snapshot of all keys. */
  entries(): readonly [string, SettingsValue][] {
    return Array.from(this._data.entries());
  }
}

export interface JsonFileSettingsStoreOptions {
  /** Absolute path to the JSON file (the file is created if missing). */
  readonly filePath: string;
}

export class JsonFileSettingsStore implements SettingsStore {
  private _cache: Record<string, SettingsValue> | null = null;
  private _loaded = false;

  constructor(private readonly _opts: JsonFileSettingsStoreOptions) {}

  private async _load(): Promise<Record<string, SettingsValue>> {
    if (this._loaded && this._cache) return this._cache;
    try {
      const body = await fs.readFile(this._opts.filePath, "utf8");
      const parsed = parseSettingsValue(JSON.parse(body));
      if (!isSettingsObject(parsed)) throw new TypeError("Legacy settings must be a JSON object.");
      this._cache = { ...parsed };
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") {
        this._cache = {};
      } else {
        throw e;
      }
    }
    this._loaded = true;
    return this._cache ?? {};
  }

  private async _flush(): Promise<void> {
    const dir = path.dirname(this._opts.filePath);
    await fs.mkdir(dir, { recursive: true });
    const body = JSON.stringify(this._cache ?? {}, null, 2);
    await fs.writeFile(this._opts.filePath, body, "utf8");
  }

  async get(key: string): Promise<SettingsValue | undefined> {
    const data = await this._load();
    const value = data[key];
    return value === undefined ? undefined : parseSettingsValue(value);
  }

  async set(key: string, value: SettingsValue): Promise<void> {
    const data = await this._load();
    data[key] = parseSettingsValue(value);
    await this._flush();
  }

  async delete(key: string): Promise<void> {
    const data = await this._load();
    if (!(key in data)) return;
    delete data[key];
    await this._flush();
  }
}
