import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMemoryTransfer, decodeTransferVector, MAX_MEMORY_TRANSFER_BYTES, parseMemoryTransfer, serializeMemoryTransfer, type MemoryTransferRow } from "../../../core/memory/MemoryTransfer.js";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import { MemoryStoreHybridAdapter } from "../../../modules/coding/storage/MemoryStoreHybridAdapter.js";
import type { Embedder } from "../../../core/memory/LocalEmbedder.js";

const roots: string[] = [], connections: Database.Database[] = [];
function temporary() { const root = mkdtempSync(path.join(tmpdir(), "nexus-transfer-")); roots.push(root); return root; }
function owner(root: string) {
  mkdirSync(root, { recursive: true });
  const db = new Database(path.join(root, "memory.db")); connections.push(db);
  return { db, store: new MemoryStore(db, null) };
}
afterEach(() => {
  for (const db of connections.splice(0)) if (db.open) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function vector(values: readonly number[]) { const bytes = Buffer.alloc(values.length * 8); values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8)); return bytes; }
function row(overrides: Partial<MemoryTransferRow> = {}): MemoryTransferRow {
  return { id: "transfer-row-1", tier: "semantic", type: "fact", sessionId: "old-session", content: "Historical orchard protocol",
    vectorB64: vector([0.123456789012345, -0.987654321098765]).toString("base64"), scopeId: "project-a",
    provenance: { sessionId: "old-session", hookKind: "lifecycle.tool.post", toolName: "read_file" },
    sourceProvenance: { source: "tool_verified", sourceSessionId: "old-session", sourceMessageId: "message-1", timestamp: 1700000000000, confidence: 1 },
    createdAt: 1700000000000, accessedAt: 1700000001000, accessCount: 2, corroborationCount: 7, relevanceDecay: 0.8, ...overrides };
}
const bundle = () => createMemoryTransfer([row()], "project-a");
function numericEmbedderControl(): Embedder {
  return { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async texts => texts.map(() => Float32Array.from([1, 0])) };
}

describe("bounded live memory transfer format", () => {
  it("declares partiality and preserves exact Float64 vector bytes", () => {
    const original = bundle(), parsed = parseMemoryTransfer(serializeMemoryTransfer(original));
    expect(parsed).toEqual(original);
    expect(parsed.header).toMatchObject({ partial: true, includedTiers: ["semantic"], excludedTiers: ["working", "episodic", "graph"], provenanceTrust: "unverified-assertions", vectorEncoding: "float64-le", vectorDimensions: 2 });
    expect(decodeTransferVector(parsed.rows[0]!.vectorB64)).toEqual(vector([0.123456789012345, -0.987654321098765]));
  });

  it.each(["not-base64", "AAAA", vector([NaN, 1]).toString("base64"), vector([Infinity, 1]).toString("base64"), vector([1e300, 1]).toString("base64")])("refuses invalid or non-finite vectors", bad => {
    expect(() => createMemoryTransfer([row({ vectorB64: bad })], "project-a")).toThrow();
  });

  it("accepts the maximum declared finite vector dimension without regex stack overflow", () => {
    const value = Buffer.alloc(65536 * 8).toString("base64");
    expect(decodeTransferVector(value)?.length).toBe(65536 * 8);
    expect(() => decodeTransferVector(Buffer.alloc(65537 * 8).toString("base64"))).toThrow(/dimensions/);
  });

  it("rejects unknown fields, cross-scope rows, duplicate IDs and mismatched header dimensions", () => {
    const value = bundle();
    for (const candidate of [
      { ...value, header: { ...value.header, schemaVersion: 2 } },
      { ...value, rows: [{ ...value.rows[0], trusted: true }] },
      { ...value, rows: [{ ...value.rows[0], scopeId: "project-b" }] },
      { ...value, header: { ...value.header, rowCount: 2 }, rows: [...value.rows, ...value.rows] },
      { ...value, header: { ...value.header, vectorDimensions: 3 } },
    ]) expect(() => serializeMemoryTransfer(candidate)).toThrow();
  });

  it("rejects oversized files and rows, and errors never echo malformed input", () => {
    expect(() => parseMemoryTransfer("x".repeat(MAX_MEMORY_TRANSFER_BYTES + 1))).toThrow(/32 MiB/);
    expect(() => createMemoryTransfer([row({ content: "x".repeat(65537) })], "project-a")).toThrow(/schema validation/);
    const marker = "untrusted-private-content-marker";
    try { parseMemoryTransfer(marker); throw new Error("Expected parse refusal"); }
    catch (error) { expect(error).toBeInstanceOf(Error); if (error instanceof Error) expect(error.message).not.toContain(marker); }
  });
});

describe("actual SQLite transfer owner", () => {
  it("exports only the exact scope and retains complete stored vector bytes", async () => {
    const { store, db } = owner(temporary());
    const selected = await store.save("Historical orchard protocol", "fact", "source-session", { scopeId: "project-a" });
    await store.save("Unrelated root orchard", "fact");
    await store.save("Unrelated project orchard", "fact", undefined, { scopeId: "project-b" });
    const bytes = vector([0.123456789012345, -0.987654321098765]);
    db.prepare("UPDATE memories SET embedding = ?,created_at = ? WHERE id = ?").run(bytes, 1700000000000, selected.id);
    const exported = store.exportMemoryTransfer("project-a");
    expect(exported.rows.map(value => value.id)).toEqual([selected.id]);
    expect(exported.rows[0]!.vectorB64).toBe(bytes.toString("base64"));
    expect(store.exportMemoryTransfer(null).rows).toHaveLength(1);
    expect(store.exportMemoryTransfer("project-a", 1800000000000).rows).toHaveLength(0);
  });

  it("imports atomically, preserves historical claims, resets effective trust and retrieves after restart", async () => {
    const root = temporary(), { store, db } = owner(root);
    const search = new MemoryStoreHybridAdapter(store, { embedder: numericEmbedderControl(), minCorpus: 0 });
    await search.initialized;
    const value = bundle(), preview = store.previewMemoryTransfer(value, "project-a"), revision = store.readSearchRevision({ scopeId: "project-a" });
    expect(store.importMemoryTransfer(value, { scopeId: "project-a", expectedVersion: preview.version, authorized: true })).toBe(1);
    expect(store.readSearchRevision({ scopeId: "project-a" })).not.toBe(revision);
    const persisted = store.listAll(10, { scopeId: "project-a" })[0]!;
    expect(persisted).toMatchObject({ id: row().id, createdAt: row().createdAt, accessedAt: row().accessedAt, scopeId: "project-a", corroborationCount: 1, provenance: { source: "llm_extracted", confidence: 0 }, lifecycleProvenance: { hookKind: "memory.import" } });
    expect(persisted.embedding).toEqual([0.123456789012345, -0.987654321098765]);
    const exported = store.exportMemoryTransfer("project-a").rows[0]!;
    expect(exported).toMatchObject({ provenance: row().provenance, sourceProvenance: row().sourceProvenance, claimedCorroborationCount: 7, corroborationCount: 1 });
    expect((await search.search("paraphrase without lexical overlap", 5, { scopeId: "project-a" }))[0]?.entry.id).toBe(row().id);
    db.close();
    const reopened = new MemoryStore(path.join(root, "memory.db"), null);
    try {
      expect(reopened.searchKeyword("orchard", 10, { scopeId: "project-a" })[0]?.entry.id).toBe(row().id);
      expect(reopened.count({ scopeId: "project-b" })).toBe(0);
      expect(reopened.exportMemoryTransfer("project-a").rows[0]!.vectorB64).toBe(row().vectorB64);
    } finally { reopened.close(); }
  });

  it("refuses authorization, cross-scope and global ID collisions without mutation", async () => {
    const { store, db } = owner(temporary()), value = bundle();
    const preview = store.previewMemoryTransfer(value, "project-a");
    expect(() => store.importMemoryTransfer(value, { scopeId: "project-a", expectedVersion: preview.version, authorized: false })).toThrow(/authorization/);
    expect(() => store.previewMemoryTransfer(value, "project-b")).toThrow(/destination scope/);
    expect(store.count({ scopeId: "project-a" })).toBe(0);
    await store.save("Existing other-project row", "fact", undefined, { scopeId: "project-b" });
    db.prepare("UPDATE memories SET id = ?").run(row().id);
    expect(() => store.previewMemoryTransfer(value, "project-a")).toThrow(/already exists/);
    expect(store.count({ scopeId: "project-a" })).toBe(0);
  });

  it("rolls back every row, revision and audit event on actual SQLite audit failure", () => {
    const { store, db } = owner(temporary());
    const value = createMemoryTransfer([row(), row({ id: "second-row" })], "project-a");
    const preview = store.previewMemoryTransfer(value, "project-a"), before = store.readSearchRevision({ scopeId: "project-a" });
    const audit = db.prepare("SELECT count(*) AS count FROM memory_audit_log").get();
    db.exec("CREATE TRIGGER reject_transfer_audit BEFORE INSERT ON memory_audit_log WHEN NEW.entry_id = 'second-row' BEGIN SELECT RAISE(ABORT, 'actual audit refusal'); END");
    expect(() => store.importMemoryTransfer(value, { scopeId: "project-a", expectedVersion: preview.version, authorized: true })).toThrow(/actual audit refusal/);
    expect(store.count({ scopeId: "project-a" })).toBe(0);
    expect(store.readSearchRevision({ scopeId: "project-a" })).toBe(before);
    expect(db.prepare("SELECT count(*) AS count FROM memory_audit_log").get()).toEqual(audit);
  });

  it("rejects every invalid batch before durable rows, audit history or revision changes", () => {
    const { store, db } = owner(temporary()), value = bundle();
    const preview = store.previewMemoryTransfer(value, "project-a"), before = store.readSearchRevision({ scopeId: "project-a" });
    const audit = db.prepare("SELECT count(*) AS count FROM memory_audit_log").get();
    for (const candidate of [
      { ...value, rows: [{ ...value.rows[0], vectorB64: vector([NaN, 1]).toString("base64") }] },
      { ...value, rows: [{ ...value.rows[0], scopeId: "project-b" }] },
      { ...value, rows: [{ ...value.rows[0], id: "" }] },
      { ...value, header: { ...value.header, rowCount: 2 }, rows: [...value.rows, ...value.rows] },
      { ...value, rows: [{ ...value.rows[0], provenance: { ...row().provenance, verified: true } }] },
    ]) expect(() => store.importMemoryTransfer(candidate, { scopeId: "project-a", expectedVersion: preview.version, authorized: true })).toThrow();
    expect(store.count({ scopeId: "project-a" })).toBe(0);
    expect(store.readSearchRevision({ scopeId: "project-a" })).toBe(before);
    expect(db.prepare("SELECT count(*) AS count FROM memory_audit_log").get()).toEqual(audit);
  });

  it("rejects an over-limit actual corpus without truncating or auditing a partial export", () => {
    const { store, db } = owner(temporary());
    const insert = db.prepare("INSERT INTO memories(id,content,type,created_at,accessed_at,scope_id) VALUES (?,'bounded corpus','fact',1,1,'project-a')");
    db.transaction(() => { for (let index = 0; index < 10001; index++) insert.run(`bounded-${index}`); })();
    const audit = db.prepare("SELECT count(*) AS count FROM memory_audit_log").get();
    expect(() => store.exportMemoryTransfer("project-a")).toThrow(/10000 rows/);
    expect(db.prepare("SELECT count(*) AS count FROM memory_audit_log").get()).toEqual(audit);
  });

  it("refuses stale revision and incompatible destination vector dimensions", async () => {
    const { store, db } = owner(temporary()), value = bundle();
    const preview = store.previewMemoryTransfer(value, "project-a");
    const other = await store.save("Concurrent committed mutation", "fact", undefined, { scopeId: "project-a" });
    expect(() => store.importMemoryTransfer(value, { scopeId: "project-a", expectedVersion: preview.version, authorized: true })).toThrow(/changed while/);
    db.prepare("UPDATE memories SET embedding = ? WHERE id = ?").run(vector([1, 2, 3]), other.id);
    expect(() => store.previewMemoryTransfer(value, "project-a")).toThrow(/dimensions differ/);
    expect(store.listAll(10, { scopeId: "project-a" }).map(entry => entry.id)).toEqual([other.id]);
  });
});

function cli(home: string, args: readonly string[]) {
  return spawnSync(process.execPath, [path.resolve("bin/nexus.mjs"), "memory", ...args], { cwd: process.cwd(), env: { ...process.env, NEXUS_HOME: home }, windowsHide: true, encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024 });
}

describe("actual standalone live CLI", () => {
  it("exports, previews without writes, authorizes import and reads committed rows after restart", async () => {
    const parent = temporary(), source = path.join(parent, "source"), dest = path.join(parent, "dest");
    const initial = owner(source), target = owner(dest);
    const cachedSearch = new MemoryStoreHybridAdapter(target.store, { embedder: numericEmbedderControl(), minCorpus: 0 });
    await cachedSearch.initialized;
    expect(await cachedSearch.search("separate-process cache control", 5, { scopeId: "project-a" })).toEqual([]);
    const saved = await initial.store.save("Actual CLI durable orchard", "fact", "cli-source", { scopeId: "project-a" });
    initial.db.prepare("UPDATE memories SET embedding = ? WHERE id = ?").run(vector([0.123456789012345, -0.987654321098765]), saved.id);
    const exported = path.join(source, "exports", "memory.jsonl"), incoming = path.join(dest, "exports", "incoming.jsonl");
    const first = cli(source, ["export", "--scope", "project-a", "--out", exported, "--json"]);
    expect(first.status, first.stderr).toBe(0);
    expect(parseMemoryTransfer(readFileSync(exported, "utf8")).rows[0]!.id).toBe(saved.id);
    const bytes = readFileSync(exported);
    expect(cli(source, ["export", "--scope", "project-a", "--out", exported]).status).toBe(2);
    expect(readFileSync(exported)).toEqual(bytes);
    mkdirSync(path.dirname(incoming), { recursive: true }); copyFileSync(exported, incoming);
    const preview = cli(dest, ["import", "--in", incoming, "--scope", "project-a", "--json"]);
    expect(preview.status, preview.stderr).toBe(0);
    const previewResult: unknown = JSON.parse(preview.stdout);
    expect(previewResult).toMatchObject({ dryRun: true, imported: 0, previewRows: 1, partial: true });
    expect(target.store.count({ scopeId: "project-a" })).toBe(0);
    expect(cli(dest, ["import", "--in", incoming, "--scope", "project-a", "--apply"]).status).toBe(2);
    const applied = cli(dest, ["import", "--in", incoming, "--scope", "project-a", "--apply", "--yes", "--json"]);
    expect(applied.status, applied.stderr).toBe(0);
    expect((await cachedSearch.search("separate-process cache control", 5, { scopeId: "project-a" }))[0]?.entry.id).toBe(saved.id);
    expect(target.store.searchKeyword("orchard", 10, { scopeId: "project-a" })[0]?.entry.id).toBe(saved.id);
    expect(cli(dest, ["import", "--in", incoming, "--scope", "project-a", "--apply", "--yes"]).status).toBe(2);
  }, 30000);

  it("rejects outside/symlink paths, malformed data and oversized files before live writes", () => {
    const home = temporary(), { store } = owner(home), outside = temporary();
    const file = path.join(home, "exports", "bad.jsonl"); mkdirSync(path.dirname(file));
    writeFileSync(file, "malformed-private-marker");
    const bad = cli(home, ["import", "--in", file, "--scope", "project-a", "--apply", "--yes"]);
    expect(bad.status).toBe(2); expect(bad.stderr).not.toContain("malformed-private-marker");
    const foreign = path.join(outside, "transfer.jsonl"); writeFileSync(foreign, serializeMemoryTransfer(bundle()));
    expect(cli(home, ["import", "--in", foreign, "--scope", "project-a", "--apply", "--yes"]).status).toBe(2);
    const junction = path.join(home, "exports", "escape"); symlinkSync(outside, junction, process.platform === "win32" ? "junction" : "dir");
    expect(cli(home, ["import", "--in", path.join(junction, "transfer.jsonl"), "--scope", "project-a", "--apply", "--yes"]).status).toBe(2);
    writeFileSync(file, Buffer.alloc(MAX_MEMORY_TRANSFER_BYTES + 1, 32));
    expect(cli(home, ["import", "--in", file, "--scope", "project-a", "--apply", "--yes"]).stderr).toContain("32 MiB");
    expect(store.count({ scopeId: "project-a" })).toBe(0);
  }, 30000);
});
