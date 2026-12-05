import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { VersionedSettingsStorePort } from "../../../core/coding/SettingsBridge.js";
import type { SettingsStore } from "../../../core/storage/SettingsStore.js";
import { assertSettingsKey, assertSettingsRevision, isSettingsObject, parseSettingValue, parseSettingsValue, settingsEqual, type SettingsObject, type SettingsRead, type SettingsValue, type SettingsWrite } from "../../../core/storage/SettingsValue.js";
import { secureDbPermissions } from "./dbPermissions.js";

export class SettingsStorageError extends Error {
  readonly code = -32030;
  constructor(readonly kind: "busy" | "unavailable", cause: unknown) {
    super(kind === "busy" ? "Settings storage is busy. Wait for the other settings operation to finish, then reload and retry." : "Settings storage is unavailable. Check the settings database, legacy JSON and directory permissions, then retry.", { cause });
    this.name = "SettingsStorageError";
  }
}

function storageError(cause: unknown): SettingsStorageError {
  if (cause instanceof SettingsStorageError) return cause;
  const busy = cause instanceof Error && "code" in cause && (cause.code === "SQLITE_BUSY" || cause.code === "SQLITE_LOCKED");
  return new SettingsStorageError(busy ? "busy" : "unavailable", cause);
}

/** Canonical settings SQLite owner; desktop and extension ports share its rows. */
export class SqliteSettingsStore implements VersionedSettingsStorePort {
  private readonly db: Database.Database;

  constructor(readonly dbPath: string, legacyJsonPath?: string) {
    if (!path.isAbsolute(dbPath)) throw new TypeError("Settings database path must be absolute.");
    try {
      mkdirSync(path.dirname(dbPath), { recursive: true });
      this.db = new Database(dbPath);
    } catch (cause) { throw storageError(cause); }
    try {
      const version = this.db.pragma("user_version", { simple: true });
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || version > 1) throw new Error("Unsupported settings database schema; no downgrade performed.");
      this.db.pragma("busy_timeout = 0");
      this.db.pragma("journal_mode = WAL");
      this.db.transaction(() => {
        this.db.exec(`CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL CHECK(json_valid(value)), updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_settings_state (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), revision INTEGER NOT NULL CHECK(revision >= 0)
        );
        INSERT OR IGNORE INTO app_settings_state(singleton,revision) VALUES(1,0);
        CREATE TABLE IF NOT EXISTS app_settings_migrations (id TEXT PRIMARY KEY NOT NULL, source_sha256 TEXT NULL);`);
        this.db.pragma("user_version = 1");
      }).immediate();
      this.migrateLegacy(legacyJsonPath);
      secureDbPermissions(dbPath);
    } catch (cause) { this.db.close(); throw storageError(cause); }
  }

  private run<T>(operation: () => T): T {
    try { return operation(); } catch (cause) { throw storageError(cause); }
  }

  private revision(): number {
    const row = this.db.prepare("SELECT revision FROM app_settings_state WHERE singleton = 1").get();
    if (!row || typeof row !== "object" || !("revision" in row) || typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0) throw new Error("Invalid settings revision.");
    return row.revision;
  }

  private decodeValueRow(row: unknown, key: string): SettingsValue | undefined {
    if (row === undefined) return undefined;
    if (!row || typeof row !== "object" || !("value" in row) || typeof row.value !== "string") throw new Error("Invalid persisted settings row.");
    return parseSettingValue(key, JSON.parse(row.value));
  }

  get(key: string): SettingsValue | undefined {
    assertSettingsKey(key);
    return this.run(() => this.decodeValueRow(this.db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key), key));
  }

  snapshot(): SettingsObject {
    return this.run(() => {
      const rows = this.db.prepare("SELECT key,value FROM app_settings WHERE key LIKE 'nexus.%' ORDER BY key").all();
      const entries: Array<readonly [string, SettingsValue]> = [];
      for (const row of rows) {
        if (!row || typeof row !== "object" || !("key" in row) || typeof row.key !== "string") throw new Error("Invalid persisted settings key.");
        const value = this.decodeValueRow(row, row.key);
        if (value === undefined) throw new Error("Missing persisted settings value.");
        entries.push([row.key, value]);
      }
      return Object.freeze(Object.fromEntries(entries));
    });
  }

  readVersioned(key: string): SettingsRead {
    assertSettingsKey(key);
    return this.run(() => this.db.transaction(() => this.readCurrent(key))());
  }

  private readCurrent(key: string): SettingsRead {
    const value = this.get(key);
    return { key, exists: value !== undefined, value: value ?? null, revision: this.revision() };
  }

  set(key: string, value: SettingsValue): void { this.write(key, value); }

  compareAndSet(key: string, value: SettingsValue, expectedRevision: number): SettingsWrite {
    assertSettingsRevision(expectedRevision);
    return this.write(key, value, expectedRevision);
  }

  private write(key: string, input: SettingsValue, expectedRevision?: number): SettingsWrite {
    const value = parseSettingValue(key, input);
    return this.run(() => this.db.transaction(() => {
      const current = this.readCurrent(key);
      if (expectedRevision !== undefined && current.revision !== expectedRevision) return { state: "conflict", current, message: "Settings changed. Reload the committed value before retrying." } satisfies SettingsWrite;
      if (current.exists && settingsEqual(current.value, value)) return { ...current, state: "unchanged" } satisfies SettingsWrite;
      if (current.revision >= Number.MAX_SAFE_INTEGER) throw new Error("Settings revision is exhausted.");
      this.db.prepare(`INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, JSON.stringify(value), Date.now());
      this.db.prepare("UPDATE app_settings_state SET revision = revision + 1 WHERE singleton = 1").run();
      return { ...this.readCurrent(key), state: "saved" } satisfies SettingsWrite;
    }).immediate());
  }

  delete(key: string): void {
    assertSettingsKey(key);
    this.run(() => this.db.transaction(() => {
      const current = this.readCurrent(key);
      if (!current.exists) return;
      if (current.revision >= Number.MAX_SAFE_INTEGER) throw new Error("Settings revision is exhausted.");
      if (this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(key).changes > 0) this.db.prepare("UPDATE app_settings_state SET revision = revision + 1 WHERE singleton = 1").run();
    }).immediate());
  }

  /** Async consumers use the same owner, without an independent cache or file. */
  asAsyncStore(): SettingsStore {
    return {
      get: async key => this.get(key),
      set: async (key, value) => { this.set(key, value); },
      delete: async key => { this.delete(key); },
    };
  }

  close(): void { this.db.close(); }

  private migrateLegacy(filePath?: string): void {
    const migrationId = "legacy-json-v1";
    if (this.db.prepare("SELECT 1 FROM app_settings_migrations WHERE id = ?").get(migrationId)) return;
    let body: string | undefined;
    if (filePath) {
      try { body = readFileSync(filePath, "utf8"); }
      catch (cause) { if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause; }
    }
    const values = body === undefined ? {} : parseSettingsValue(JSON.parse(body));
    if (!isSettingsObject(values)) throw new TypeError("Legacy settings must be a JSON object.");
    const entries = Object.entries(values).filter(([key]) => key.startsWith("nexus.")).map(([key, value]) => [key, parseSettingValue(key, value)] as const);
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM app_settings_migrations WHERE id = ?").get(migrationId)) return;
      const revision = this.revision();
      if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("Settings revision is exhausted.");
      const insert = this.db.prepare("INSERT OR IGNORE INTO app_settings(key,value,updated_at) VALUES(?,?,?)");
      let changed = 0;
      for (const [key, value] of entries) changed += insert.run(key, JSON.stringify(value), Date.now()).changes;
      if (changed > 0) this.db.prepare("UPDATE app_settings_state SET revision = revision + 1 WHERE singleton = 1").run();
      const digest = body === undefined ? null : createHash("sha256").update(body).digest("hex");
      this.db.prepare("INSERT INTO app_settings_migrations(id,source_sha256) VALUES(?,?)").run(migrationId, digest);
    }).immediate();
  }
}
