import { afterAll, afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteSettingsStore, SettingsStorageError } from "../../../modules/coding/storage/SqliteSettingsStore.js";
import { buildSettingsGetHandler, buildSettingsSetHandler, reconcileSecondaryMirror } from "../../../core/coding/SettingsBridge.js";
import { parseSettingsValue } from "../../../core/storage/SettingsValue.js";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-settings-port-"));
const owners: SqliteSettingsStore[] = [], connections: Database.Database[] = [];
let next = 0;
function store(file = path.join(scratch, `${next++}.sqlite`), legacy?: string): SqliteSettingsStore {
  const owner = new SqliteSettingsStore(file, legacy); owners.push(owner); return owner;
}
function database(file: string): Database.Database { const db = new Database(file); connections.push(db); return db; }
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const owner of owners.splice(0)) { try { owner.close(); } catch { /* test intentionally closed it */ } }
});
afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-settings-port-")) throw new Error("Unexpected settings test directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("canonical persistent settings port", () => {
  it("migrates valid legacy values once without rewriting legacy data and shares desktop/extension reads", async () => {
    const file = path.join(scratch, `${next++}.sqlite`), legacy = path.join(scratch, `${next++}.json`);
    const body = JSON.stringify({ keep: "retained", "nexus.diffusion.tierOverride": "diffusion-mid", "nexus.llm.modelPins": ["gemma4:e4b"] });
    writeFileSync(legacy, body);
    const desktop = store(file, legacy), extension = store(file, legacy);
    expect(await desktop.asAsyncStore().get("nexus.diffusion.tierOverride")).toBe("diffusion-mid");
    const get = buildSettingsGetHandler(extension), set = buildSettingsSetHandler(extension);
    const before = get({ key: "nexus.diffusion.tierOverride" });
    expect(set({ key: before.key, value: "diffusion-high", expectedRevision: before.revision })).toMatchObject({ state: "saved", value: "diffusion-high" });
    expect(await desktop.asAsyncStore().get(before.key)).toBe("diffusion-high");
    extension.close(); desktop.close();
    expect(store(file, legacy).get(before.key)).toBe("diffusion-high");
    expect(readFileSync(legacy, "utf8")).toBe(body);
    expect(store(file, legacy).snapshot()).not.toHaveProperty("keep");
  });

  it("makes structural equality a durable no-op and reports stale revisions without overwriting", () => {
    const first = store(), second = store(first.dbPath);
    first.set("nexus.coding.preference", { a: 1, b: [true, null] });
    const before = first.readVersioned("nexus.coding.preference");
    const db = database(first.dbPath);
    const timestamp = db.prepare("SELECT updated_at FROM app_settings WHERE key = ?").get(before.key);
    expect(second.compareAndSet(before.key, { b: [true, null], a: 1 }, before.revision)).toMatchObject({ state: "unchanged", revision: before.revision });
    expect(db.prepare("SELECT updated_at FROM app_settings WHERE key = ?").get(before.key)).toEqual(timestamp);
    first.set(before.key, { a: 2 });
    expect(second.compareAndSet(before.key, { a: 3 }, before.revision)).toMatchObject({ state: "conflict", current: { value: { a: 2 } } });
    expect(first.get(before.key)).toEqual({ a: 2 });
  });

  it("distinguishes missing and null values and never resurrects a deleted legacy setting", () => {
    const file = path.join(scratch, `${next++}.sqlite`), legacy = path.join(scratch, `${next++}.json`);
    writeFileSync(legacy, JSON.stringify({ "nexus.diffusion.tierOverride": "diffusion-low" }));
    const owner = store(file, legacy);
    expect(owner.readVersioned("nexus.missing")).toMatchObject({ exists: false, value: null });
    owner.set("nexus.diffusion.tierOverride", null);
    expect(owner.readVersioned("nexus.diffusion.tierOverride")).toMatchObject({ exists: true, value: null });
    owner.delete("nexus.diffusion.tierOverride"); owner.close();
    expect(store(file, legacy).get("nexus.diffusion.tierOverride")).toBeUndefined();
  });

  it("rejects invalid namespaces, finite JSON, hardware values, pins and revisions before mutation", () => {
    const owner = store(); owner.set("nexus.coding.preference", "committed");
    const before = owner.snapshot(), revision = owner.readVersioned("nexus.coding.preference").revision;
    expect(() => owner.set("other.preference", "bad")).toThrow(/nexus/i);
    expect(() => owner.set("nexus.diffusion.tierOverride", "bogus")).toThrow(/tier/i);
    expect(() => owner.set("nexus.llm.modelPins", ["same", "same"])).toThrow(/unique/i);
    expect(() => owner.set("nexus.llm.modelPins", false)).toThrow(/array/i);
    expect(() => owner.set("nexus.coding.preference", Infinity)).toThrow(/finite JSON/i);
    expect(() => owner.compareAndSet("nexus.coding.preference", "bad", -1)).toThrow(/revision/i);
    expect(owner.snapshot()).toEqual(before); expect(owner.readVersioned("nexus.coding.preference").revision).toBe(revision);
  });

  it("surfaces a real SQLite write lock without reporting an uncommitted save", () => {
    const owner = store(); owner.set("nexus.coding.preference", "committed");
    const before = owner.readVersioned("nexus.coding.preference"), blocker = database(owner.dbPath);
    blocker.exec("BEGIN IMMEDIATE");
    try { expect(() => owner.compareAndSet(before.key, "uncommitted", before.revision)).toThrow(SettingsStorageError); }
    finally { blocker.exec("ROLLBACK"); }
    expect(owner.readVersioned(before.key)).toEqual(before);
  });

  it("rolls back a real failed SQLite update and leaves the last committed revision and value", () => {
    const owner = store(); owner.set("nexus.coding.preference", "committed");
    const before = owner.readVersioned("nexus.coding.preference"), db = database(owner.dbPath);
    db.exec("CREATE TRIGGER settings_reject BEFORE UPDATE ON app_settings BEGIN SELECT RAISE(ABORT,'deliberate storage refusal'); END");
    expect(() => owner.compareAndSet(before.key, "uncommitted", before.revision)).toThrow(/storage is unavailable/i);
    expect(owner.readVersioned(before.key)).toEqual(before);
  });

  it("rejects malformed migration data without changing the original file", () => {
    const legacy = path.join(scratch, `${next++}.json`); const body = '{"nexus.diffusion.tierOverride":"bad-tier"}';
    writeFileSync(legacy, body);
    expect(() => store(path.join(scratch, `${next++}.sqlite`), legacy)).toThrow(/storage is unavailable/i);
    expect(readFileSync(legacy, "utf8")).toBe(body);
  });

  it("surfaces a closed database and detached values cannot change persisted settings", async () => {
    const owner = store(), input = { zoom: 1 };
    await owner.asAsyncStore().set("nexus.coding.preference", input); input.zoom = 9;
    expect(owner.get("nexus.coding.preference")).toEqual({ zoom: 1 });
    owner.close(); expect(() => owner.get("nexus.coding.preference")).toThrow(/storage is unavailable/i);
  });

  it("refuses a future schema without downgrading or replacing its settings", () => {
    const owner = store(), file = owner.dbPath;
    owner.set("nexus.coding.preference", "future-owned");
    const before = owner.readVersioned("nexus.coding.preference");
    owner.close();
    const db = database(file);
    db.pragma("user_version = 2");
    expect(() => store(file)).toThrow(/storage is unavailable/i);
    expect(db.pragma("user_version", { simple: true })).toBe(2);
    expect(db.prepare("SELECT value FROM app_settings WHERE key = ?").get(before.key)).toEqual({ value: JSON.stringify(before.value) });
    expect(db.prepare("SELECT revision FROM app_settings_state").get()).toEqual({ revision: before.revision });
  });

  it("retains a committed SQLite value when first importing a legacy file", () => {
    const file = path.join(scratch, `${next++}.sqlite`), legacy = path.join(scratch, `${next++}.json`);
    const db = database(file);
    db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL CHECK(json_valid(value)), updated_at INTEGER NOT NULL)");
    db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("nexus.diffusion.tierOverride", JSON.stringify("diffusion-high"), 1);
    writeFileSync(legacy, JSON.stringify({ "nexus.diffusion.tierOverride": "diffusion-low", "nexus.coding.preference": true }));
    const owner = store(file, legacy);
    expect(owner.get("nexus.diffusion.tierOverride")).toBe("diffusion-high");
    expect(owner.get("nexus.coding.preference")).toBe(true);
  });

  it("reuses the actual mirror worker against the persistent owner", () => {
    const owner = store(); owner.set("nexus.coding.temperature", 0.4);
    const result = reconcileSecondaryMirror(owner, [{ key: "nexus.coding.temperature", mirrorValue: 0.8 }, { key: "nexus.coding.contextSize", mirrorValue: 4096 }]);
    expect(result.conflicts).toHaveLength(1); expect(result.applied).toHaveLength(1);
    expect(store(owner.dbPath).get("nexus.coding.temperature")).toBe(0.4);
    expect(store(owner.dbPath).get("nexus.coding.contextSize")).toBe(4096);
  });

  it("validates JSON before coercion or invoking accessor fields", () => {
    const cyclic: { self?: object } = {}; cyclic.self = cyclic;
    const sparse = new Array(1); let accessed = false;
    const getter = Object.defineProperty({}, "bad", { enumerable: true, get() { accessed = true; return 1; } });
    const arrayGetter = Object.defineProperty([0], "0", { enumerable: true, get() { accessed = true; return 1; } });
    const hiddenArrayField = Object.defineProperty([1], "hidden", { value: true });
    for (const input of [undefined, NaN, Infinity, BigInt(1), new Date(), cyclic, sparse, getter, arrayGetter, hiddenArrayField, { lost: undefined }]) expect(() => parseSettingsValue(input)).toThrow();
    expect(accessed).toBe(false);
  });
});
