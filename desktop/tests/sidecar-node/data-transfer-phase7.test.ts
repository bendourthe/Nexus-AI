// @vitest-environment node
/**
 * v2.2.0 Phase 7 (7.4), rebuilt for v2.17.0 T090 (DF-89) -- local data export
 * and a real restore. Live SQLite stores (WAL mode, still open) are exported
 * from a consistent snapshot; preferences go through the validated settings
 * store without the serving secret; credentials need an explicit opt-in on
 * both sides; preview verifies everything and writes nothing; an apply
 * verifies, backs up, restores preferences and stages store files that the
 * next start swaps in, with a journaled rollback.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CATEGORIES, TRANSFER_SCHEMA_VERSION, TransferError, exportData, importData, restoreStatus } from "../../sidecar/src/data/transferRuntime.js";
import { applyPendingRestore } from "../../sidecar/src/data/pendingRestore.js";
import { readTarGz } from "../../sidecar/src/data/tarStream.js";
import { createSettingsRuntime } from "../../sidecar/src/runtime/settingsRuntime.js";

let root: string;
let home: string;
let aiHome: string;
const open: Database.Database[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "nexus-transfer-"));
  home = path.join(root, ".nexus");
  aiHome = path.join(root, ".nexus-ai");
  mkdirSync(home, { recursive: true });
});
afterEach(() => {
  for (const db of open.splice(0)) if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

const env = () => ({ home, aiHome });
function seed(rel: string, content: string): void {
  const abs = path.join(home, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

/** A WAL-mode database left open, with committed rows still in the -wal file. */
function liveDb(rel: string, rows: string[]): Database.Database {
  const file = path.join(home, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
  const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
  for (const row of rows) insert.run(row);
  open.push(db);
  return db;
}

function rowsOf(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try { return (db.prepare("SELECT v FROM t ORDER BY rowid").all() as Array<{ v: string }>).map((r) => r.v); } finally { db.close(); }
}

/** Every file under `dir` with its sha256, for byte-identity checks. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const abs = path.join(d, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else out[path.relative(root, abs)] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

async function entriesOf(archive: string): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  await readTarGz(archive, (h) => { const parts: Buffer[] = []; return { write: (c) => void parts.push(c), end: () => { out[h.name] = Buffer.concat(parts); } }; });
  return out;
}

describe("categories", () => {
  it("marks credentials as sensitive and labels every category", () => {
    expect(CATEGORIES.find((c) => c.id === "credentials")?.sensitive).toBe(true);
    for (const c of CATEGORIES) expect(c.description.length).toBeGreaterThan(10);
  });
});

describe("exportData", () => {
  it("snapshots open WAL databases consistently and lists every entry in a final manifest", async () => {
    const db = liveDb("chat/explorer.db", ["hello", "world"]);
    expect(statSync(path.join(home, "chat", "explorer.db-wal")).size).toBeGreaterThan(0);
    const out = path.join(root, "out", "pack.tar.gz");
    const result = await exportData({ categories: ["chats"], outPath: out }, env());
    expect(result.manifest.schemaVersion).toBe(TRANSFER_SCHEMA_VERSION);
    const entries = await entriesOf(out);
    expect(Object.keys(entries)).toEqual(["chats/explorer.db", "manifest.json"]);
    const copy = path.join(root, "copy.db");
    writeFileSync(copy, entries["chats/explorer.db"]!);
    expect(rowsOf(copy)).toEqual(["hello", "world"]);
    const listed = JSON.parse(entries["manifest.json"]!.toString("utf8")).entries;
    expect(listed[0].sha256).toBe(createHash("sha256").update(entries["chats/explorer.db"]!).digest("hex"));
    db.close();
  });

  it("exports public settings only, never the serving secret", async () => {
    const settings = createSettingsRuntime({ home });
    settings.port.set("nexus.coding.editMode", "ask");
    settings.port.set("nexus.serving.token", "do-not-export-this-secret");
    const out = path.join(root, "out", "prefs.tar.gz");
    await exportData({ categories: ["preferences"], outPath: out }, env());
    const prefs = (await entriesOf(out))["preferences/settings.json"]!.toString("utf8");
    expect(JSON.parse(prefs)).toMatchObject({ "nexus.coding.editMode": "ask" });
    expect(prefs).not.toContain("do-not-export-this-secret");
    expect(readFileSync(out).includes(Buffer.from("do-not-export"))).toBe(false);
  });

  it("excludes credentials unless explicitly opted in", async () => {
    seed("credentials/tokens.json", "secret");
    const out = path.join(root, "out", "creds.tar.gz");
    expect((await exportData({ categories: ["credentials"], outPath: out }, env())).manifest.categories).toEqual([]);
    const opted = await exportData({ categories: ["credentials"], outPath: out, includeCredentials: true }, env());
    expect(opted.manifest.categories.map((c) => c.id)).toEqual(["credentials"]);
  });

  it("reports empty categories and leaves no partial file", async () => {
    const out = path.join(root, "out", "empty.tar.gz");
    const result = await exportData({ categories: ["generations"], outPath: out }, env());
    expect(result.empty).toEqual(["generations"]);
    expect(existsSync(`${out}.partial`)).toBe(false);
  });
});

describe("importData", () => {
  async function pack(categories: ReadonlyArray<"chats" | "agentic" | "preferences"> = ["chats", "agentic", "preferences"]): Promise<string> {
    liveDb("chat/explorer.db", ["from-export"]).close();
    seed("sessions.json", '{"sessions":["exported"]}');
    createSettingsRuntime({ home }).port.set("nexus.coding.editMode", "auto");
    const out = path.join(root, "out", "round.tar.gz");
    await exportData({ categories: [...categories], outPath: out }, env());
    return out;
  }

  it("previews by verifying the whole archive and writes nothing", async () => {
    const archive = await pack();
    const before = tree(home);
    const result = await importData({ archivePath: archive, dryRun: true }, env());
    expect([...result.applied].sort()).toEqual(["agentic", "chats", "preferences"]);
    expect(result.backupPath).toBeNull();
    expect(tree(home)).toEqual(before);
    expect(existsSync(path.join(home, "import-staging"))).toBe(false);
  });

  it("refuses an archive whose bytes no longer match the manifest, writing nothing", async () => {
    const archive = await pack();
    const raw = gunzipSync(readFileSync(archive));
    const at = raw.indexOf(Buffer.from('"exported"'));
    raw.write('"EXPORTED"', at, "utf8"); // same length; the tar header still checks out
    writeFileSync(archive, gzipSync(raw));
    const before = tree(home);
    await expect(importData({ archivePath: archive }, env())).rejects.toMatchObject({ code: "checksum-mismatch" });
    expect(tree(home)).toEqual(before);
    expect(existsSync(path.join(home, "import-staging"))).toBe(false);
  });

  it("refuses an archive from the previous schema", async () => {
    const archive = await pack();
    const raw = gunzipSync(readFileSync(archive));
    const at = raw.indexOf(Buffer.from('"schemaVersion": 2'));
    raw.write('"schemaVersion": 1', at, "utf8"); // same length: the tar header stays valid
    writeFileSync(archive, gzipSync(raw));
    await expect(importData({ archivePath: archive }, env())).rejects.toMatchObject({ code: "schema-mismatch" });
  });

  it("restores archived credentials only on an explicit opt-in", async () => {
    seed("credentials/tokens.json", "secret");
    const out = path.join(root, "out", "creds.tar.gz");
    await exportData({ categories: ["credentials"], outPath: out, includeCredentials: true }, env());
    const without = await importData({ archivePath: out, dryRun: true }, env());
    expect(without.applied).toEqual([]);
    expect(without.skipped).toEqual(["credentials"]);
    const withOptIn = await importData({ archivePath: out, dryRun: true, includeCredentials: true }, env());
    expect(withOptIn.applied).toEqual(["credentials"]);
  });

  // The archive and SQLite swaps use real disk, which was slower on Windows CI.
  it("restores preferences now and swaps the stores at the next start, readable across restart", { timeout: 10_000 }, async () => {
    const archive = await pack();
    // Local state diverges after the export.
    const live = liveDb("chat/explorer.db", ["local-only"]);
    live.close();
    seed("sessions.json", '{"sessions":["local"]}');
    createSettingsRuntime({ home }).port.set("nexus.coding.editMode", "ask");

    const result = await importData({ archivePath: archive }, env());
    expect(result.restartRequired).toBe(true);
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(createSettingsRuntime({ home }).port.get("nexus.coding.editMode")).toBe("auto");
    expect((await restoreStatus(env())).pending).toBe(true);
    // Before the restart, the live stores are untouched.
    expect(rowsOf(path.join(home, "chat", "explorer.db"))).toEqual(["from-export", "local-only"]);
    await expect(importData({ archivePath: archive }, env())).rejects.toMatchObject({ code: "restore-pending" });

    const outcome = applyPendingRestore(home, aiHome);
    expect(outcome?.status).toBe("restored");
    expect(rowsOf(path.join(home, "chat", "explorer.db"))).toEqual(["from-export"]);
    expect(readFileSync(path.join(home, "sessions.json"), "utf8")).toBe('{"sessions":["exported"]}');
    expect(existsSync(path.join(home, "import-staging", result.attemptId!))).toBe(false);
    const status = await restoreStatus(env());
    expect(status).toMatchObject({ pending: false, last: { status: "restored", attemptId: result.attemptId } });
    // A second start finds nothing to do.
    expect(applyPendingRestore(home, aiHome)).toBeNull();
  });

  it("rolls every move back when a swap fails, leaving the stores as they were", async () => {
    const archive = await pack(["chats", "agentic"]);
    liveDb("chat/explorer.db", ["local-only"]).close();
    seed("sessions.json", '{"sessions":["local"]}');
    await importData({ archivePath: archive }, env());
    const before = tree(home);
    let moves = 0;
    const outcome = applyPendingRestore(home, aiHome, {
      beforeMove: () => { if (++moves === 3) throw new Error("disk full"); },
    });
    expect(outcome).toMatchObject({ status: "rolled-back", error: "disk full" });
    const after = tree(home);
    for (const [file, digest] of Object.entries(before)) {
      if (file.includes("import-staging")) continue;
      expect(after[file], file).toBe(digest);
    }
    expect(rowsOf(path.join(home, "chat", "explorer.db"))).toEqual(["from-export", "local-only"]);
  });

  it("refuses a missing archive and an archive with no manifest", async () => {
    await expect(importData({ archivePath: path.join(root, "nope.tar.gz") }, env())).rejects.toBeInstanceOf(TransferError);
    const bogus = path.join(root, "bogus.tar.gz");
    writeFileSync(bogus, gzipSync(Buffer.alloc(1024)));
    await expect(importData({ archivePath: bogus }, env())).rejects.toThrow(/manifest/);
  });
});
