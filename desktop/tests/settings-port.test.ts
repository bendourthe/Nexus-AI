import { afterAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { SettingsGetResponse, SettingsSetResponse, METHOD_SCHEMAS } from "../sidecar/src/protocol";
import { createSettingsRuntime } from "../sidecar/src/runtime/settingsRuntime";
import { buildSettingsGetHandler, buildSettingsSetHandler } from "../../core/coding/SettingsBridge";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-settings-ipc-"));
let next = 0;
function setup() {
  const home = path.join(scratch, String(next++));
  const runtime = createSettingsRuntime({ home });
  const ctx = createHandlerContext({ pid: 1, platform: process.platform });
  ctx.settingsPort = runtime.port;
  ctx.settings = runtime.store;
  const get = async (key: string) => SettingsGetResponse.parse(await dispatch("settings.get", { key }, ctx));
  const set = async (key: string, value: unknown, expectedRevision: number) => SettingsSetResponse.parse(await dispatch("settings.set", { key, value, expectedRevision }, ctx));
  return { home, runtime, ctx, get, set };
}
afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-settings-ipc-")) throw new Error("Unexpected settings IPC directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("persistent settings public IPC", () => {
  it("declares implemented contracts and persists a desktop write across runtime recreation", async () => {
    expect(METHOD_SCHEMAS["settings.get"].implemented).toBe(true);
    expect(METHOD_SCHEMAS["settings.set"].implemented).toBe(true);
    const { home, get, set } = setup();
    const before = await get("nexus.diffusion.tierOverride");
    expect(before).toMatchObject({ exists: false, value: null });
    expect(await set(before.key, "diffusion-mid", before.revision)).toMatchObject({ state: "saved", value: "diffusion-mid" });
    const extension = createSettingsRuntime({ home });
    const committed = buildSettingsGetHandler(extension.port)({ key: before.key });
    expect(committed).toMatchObject({ exists: true, value: "diffusion-mid", revision: before.revision + 1 });
    const changed = buildSettingsSetHandler(extension.port)({ key: before.key, value: null, expectedRevision: committed.revision });
    expect(changed.state).toBe("saved");
    expect(await get(before.key)).toMatchObject({ value: null, exists: true, revision: committed.revision + 1 });
  });

  it("makes equality a no-op and returns a competing writer's committed value", async () => {
    const { runtime, get, set } = setup();
    const before = await get("nexus.test.object");
    const first = await set(before.key, { b: [2], a: true }, before.revision);
    expect(first.state).toBe("saved");
    const current = await get(before.key);
    expect(await set(before.key, { a: true, b: [2] }, current.revision)).toMatchObject({ state: "unchanged", revision: current.revision });
    runtime.port.set(before.key, "external commit");
    expect(await set(before.key, "stale overwrite", current.revision)).toMatchObject({ state: "conflict", current: { value: "external commit", revision: current.revision + 1 } });
    expect((await get(before.key)).value).toBe("external commit");
  });

  it("rejects invalid keys, JSON, domain values and missing revisions before storage", async () => {
    const { ctx, get } = setup();
    const before = await get("nexus.test.valid");
    const invalid = [
      { key: "other.preference", value: true, expectedRevision: before.revision },
      { key: "nexus.test.valid", value: Number.NaN, expectedRevision: before.revision },
      { key: "nexus.test.valid", value: undefined, expectedRevision: before.revision },
      { key: "nexus.diffusion.tierOverride", value: "invented-tier", expectedRevision: before.revision },
      { key: "nexus.llm.modelPins", value: ["duplicate", "duplicate"], expectedRevision: before.revision },
      { key: "nexus.test.valid", value: true },
      { key: "nexus.test.valid", value: true, expectedRevision: -1 },
    ];
    for (const request of invalid) await expect(dispatch("settings.set", request, ctx)).rejects.toThrow();
    expect(await get(before.key)).toEqual(before);
  });

  it("keeps serving credentials out of generic get and set", async () => {
    const { runtime, ctx, get } = setup();
    runtime.port.set("nexus.serving.token", "private-test-value");
    const before = await get("nexus.test.valid");
    await expect(dispatch("settings.get", { key: "nexus.serving.token" }, ctx)).rejects.toThrow(/dedicated/);
    await expect(dispatch("settings.set", { key: "nexus.serving.token", value: "replacement", expectedRevision: before.revision }, ctx)).rejects.toThrow(/dedicated/);
    expect(runtime.port.get("nexus.serving.token")).toBe("private-test-value");
    expect((await get(before.key)).revision).toBe(before.revision);
  });

  it("returns an actionable busy failure without acknowledging an uncommitted save", async () => {
    const { runtime, get, set } = setup();
    const before = await get("nexus.test.busy");
    const blocker = new Database(runtime.dbPath);
    try {
      blocker.exec("BEGIN IMMEDIATE");
      await expect(set(before.key, true, before.revision)).rejects.toMatchObject({ code: -32030, kind: "busy", message: expect.stringMatching(/reload and retry/) });
      blocker.exec("ROLLBACK");
      expect(await get(before.key)).toEqual(before);
    } finally { if (blocker.inTransaction) blocker.exec("ROLLBACK"); blocker.close(); }
  });

  it("preserves invalid legacy data and reports unavailable storage without a memory save", async () => {
    const { home, ctx } = setup();
    const legacy = path.join(home, "settings.json");
    // Create the directory without opening the canonical owner or marking migration complete.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(home, { recursive: true });
    const original = '{"nexus.diffusion.tierOverride":"invalid"}';
    writeFileSync(legacy, original);
    await expect(dispatch("settings.set", { key: "nexus.test.valid", value: true, expectedRevision: 0 }, ctx)).rejects.toMatchObject({ kind: "unavailable", code: -32030 });
    expect(readFileSync(legacy, "utf8")).toBe(original);
    const db = new Database(path.join(home, "settings.sqlite"));
    try { expect(db.prepare("SELECT key FROM app_settings").all()).toEqual([]); }
    finally { db.close(); }
  });
});
