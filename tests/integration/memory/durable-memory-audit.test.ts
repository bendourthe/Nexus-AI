import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryAuditStore } from "../../../modules/coding/storage/MemoryAuditStore.js";
import { MemoryStore } from "../../../modules/coding/storage/MemoryStore.js";
import type { MemoryAuditRow } from "../../../core/memory/MemoryAuditLog.js";
import { MemorySubsystem } from "../../../modules/coding/storage/MemorySubsystem.js";
import { WorkingMemoryStore } from "../../../modules/coding/storage/WorkingMemoryStore.js";
import { EpisodicMemory } from "../../../modules/coding/storage/EpisodicMemory.js";
import { GraphMemory } from "../../../modules/coding/storage/GraphMemory.js";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";

const owners = new Set<{ close(): void }>(), directories = new Set<string>();
function fixture(): { file: string; db: Database.Database; audit: MemoryAuditStore } {
  const dir = mkdtempSync(path.join(tmpdir(), "nexus-v217-audit-")); directories.add(dir);
  const file = path.join(dir, "memory.db"), db = new Database(file); owners.add(db);
  return { file, db, audit: new MemoryAuditStore(db) };
}
const row = (overrides: Partial<MemoryAuditRow> = {}): MemoryAuditRow => ({ timestamp: Date.now(), op: "write", tier: "semantic", entryId: "memory-id", sessionId: "session-id", hookKind: "lifecycle.tool.post", toolName: "read_file", textPreview: "private audit control", ...overrides });
afterEach(() => {
  for (const owner of owners) owner.close(); owners.clear();
  for (const dir of directories) {
    if (path.dirname(path.resolve(dir)) !== path.resolve(tmpdir()) || !path.basename(dir).startsWith("nexus-v217-audit-")) throw new Error("Unexpected audit test cleanup directory");
    rmSync(dir, { recursive: true, force: true });
  }
  directories.clear();
});

describe("durable memory audit owner", () => {
  it("persists all four layers and audits real retrieval and forget operations with lifecycle IDs", async () => {
    const { file, db } = fixture();
    const provenance = { sessionId: "lifecycle-session", hookKind: "lifecycle.tool.post", toolName: "read_file" };
    const working = new WorkingMemoryStore(db, { scopeId: "project-a" }, provenance);
    const episodic = new EpisodicMemory(db, null, { scopeId: "project-a" });
    const graph = new GraphMemory(db, { scopeId: "project-a" });
    const semantic = new MemoryStore(db, null, { scopeId: "project-a" });
    working.update(state => { state.currentTask = "audited working context"; });
    const source = { source: "tool_verified" as const, sourceSessionId: "lifecycle-session", sourceMessageId: "message", timestamp: Date.now(), confidence: 0.8 };
    const event = await episodic.record({ sessionId: "lifecycle-session", action: "read_file", context: "audited episodic context", outcome: null, timestamp: Date.now(), provenance: source, lifecycleProvenance: provenance, tags: [] });
    const memory = await semantic.save("audited semantic context", "fact", "lifecycle-session", { provenance });
    const relation = graph.upsertRelation("audited source", "concept", "audited target", "concept", "related_to", source, { provenance });
    working.listVisible(); episodic.searchKeyword("audited"); semantic.searchKeyword("audited"); graph.searchEntities("audited"); graph.getEntityRelations(relation.sourceId);
    const initial = semantic.queryAudit();
    for (const tier of ["working", "episodic", "semantic", "graph"] as const) {
      for (const op of ["write", "read"] as const) {
        expect(initial.some(value => value.tier === tier && value.op === op && value.hookKind === provenance.hookKind && value.toolName === provenance.toolName), `${tier}/${op}`).toBe(true);
      }
    }
    expect(semantic.queryAudit({ scopeId: null })).toEqual([]);
    await semantic.updateById(memory.id, "audited updated context");
    semantic.incrementCorroboration(memory.id);
    semantic.deleteById(memory.id); episodic.clear(); graph.prune(3, 0); working.update(state => { state.currentTask = null; }, true);
    for (const tier of ["working", "episodic", "semantic", "graph"] as const) expect(semantic.queryAudit({ tier, op: "delete" }).length, tier).toBeGreaterThan(0);
    expect(semantic.queryAudit({ op: "delete", tier: "episodic" })[0]?.entryId).toBe(event.id);
    owners.delete(db); db.close();
    const reopened = new MemorySubsystem({ dbPath: file, embeddingModel: null, scopeId: "project-a" }); owners.add(reopened);
    expect(reopened.isReady).toBe(true);
    expect(reopened.memoryStore?.queryAudit({ sessionId: "lifecycle-session" }).length).toBeGreaterThan(10);
    expect(reopened.memoryStore?.count()).toBe(0);
  });

  it("rolls back every layer and its audit on a rejected audit insert", async () => {
    const { file, db } = fixture();
    const subsystem = new MemorySubsystem({ dbPath: file, embeddingModel: null }); owners.add(subsystem);
    const memory = await subsystem.memoryStore!.save("existing rollback context", "fact");
    subsystem.workingMemory!.setCurrentTask("existing rollback task");
    const before = subsystem.memoryStore!.queryAudit();
    db.exec("CREATE TRIGGER reject_audit_insert BEFORE INSERT ON memory_audit_log BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
    expect(() => subsystem.workingMemory!.setCurrentTask("rejected task")).toThrow("audit unavailable");
    expect(() => subsystem.workingMemory!.getState()).toThrow("audit unavailable");
    await expect(subsystem.episodicMemory!.record({ sessionId: "s", action: "a", context: "rejected event", outcome: null, timestamp: Date.now(), provenance: { source: "tool_verified", sourceSessionId: "s", sourceMessageId: null, timestamp: Date.now(), confidence: 1 }, tags: [] })).rejects.toThrow("audit unavailable");
    expect(() => subsystem.graphMemory!.upsertEntity("rejected entity", "concept")).toThrow("audit unavailable");
    await expect(subsystem.memoryStore!.updateById(memory.id, "rejected update")).rejects.toThrow("audit unavailable");
    expect(() => subsystem.memoryStore!.deleteById(memory.id)).toThrow("audit unavailable");
    expect(() => subsystem.memoryStore!.searchKeyword("existing")).toThrow("audit unavailable");
    expect(subsystem.memoryStore!.readSearchSnapshot().entries[0]?.content).toBe("existing rollback context");
    expect(subsystem.memoryStore!.queryAudit()).toEqual(before);
    db.exec("DROP TRIGGER reject_audit_insert");
    expect(subsystem.workingMemory!.getState().currentTask).toBe("existing rollback task");
    expect(db.prepare("SELECT COUNT(*) AS count FROM graph_entities").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM episodic_events").get()).toEqual({ count: 0 });
  });

  it("queries the restarted live database through the actual CLI and retains explicit JSONL replay", async () => {
    const { file } = fixture();
    const store = new MemoryStore(file, null, { scopeId: "cli-project" });
    const saved = await store.save("CLI audited context", "fact", "cli-session"); store.close();
    const environment = { ...process.env, NEXUS_HOME: path.dirname(file) };
    const run = (args: string[]) => execFileSync(process.execPath, ["bin/nexus.mjs", "memory", "audit", ...args], { cwd: process.cwd(), env: environment, encoding: "utf8", windowsHide: true });
    const output = run(["--scope", "cli-project", "--session", "cli-session", "--tier", "semantic", "--op", "write", "--limit", "1", "--json"]);
    expect(JSON.parse(output)).toMatchObject({ entryId: saved.id, scopeId: "cli-project", sessionId: "cli-session" });
    expect(run(["--scope", "cli-project", "--format", "table"])).toContain("CLI audited context");
    expect(run(["--json"])).toBe("");
    const replay = path.join(path.dirname(file), "replay.jsonl"); writeFileSync(replay, output);
    expect(run(["--source", replay, "--scope", "cli-project", "--format", "jsonl"])).toBe(output);
    for (const args of [["--limit", "1junk"], ["--tier", "invalid"], ["--scope"], ["--format", "xml"]]) {
      const invalid = spawnSync(process.execPath, ["bin/nexus.mjs", "memory", "audit", ...args], { env: environment, encoding: "utf8", windowsHide: true });
      expect(invalid.status, args.join(" ")).toBe(2); expect(invalid.stdout).toBe(""); expect(invalid.stderr).toContain("nexus memory audit:");
    }
    const missing = path.join(path.dirname(file), "missing-home");
    const refused = spawnSync(process.execPath, ["bin/nexus.mjs", "memory", "audit", "--json"], { env: { ...environment, NEXUS_HOME: missing }, encoding: "utf8", windowsHide: true });
    expect(refused.status).toBe(2); expect(refused.stderr).toContain("live memory database not found"); expect(existsSync(missing)).toBe(false);
    const unavailable = spawnSync(process.execPath, ["--no-addons", "bin/nexus.mjs", "memory", "audit", "--json"], { env: environment, encoding: "utf8", windowsHide: true });
    expect(unavailable.status).toBe(2); expect(unavailable.stdout).toBe(""); expect(unavailable.stderr).toMatch(/addon|native|sqlite/i);
  }, 30_000);

  it("refuses corrupted working-state reads before recording a successful read", () => {
    const { db, audit } = fixture();
    const working = new WorkingMemoryStore(db);
    working.update(state => { state.currentTask = "valid task"; });
    const before = audit.query();
    db.prepare("UPDATE working_memory SET state = ?").run("{bad-json");
    expect(() => working.read()).toThrow(); expect(() => working.listVisible()).toThrow();
    expect(audit.query()).toEqual(before);
  });

  it("preserves unversioned pre-existing audit data for explicit recovery", () => {
    const { db, audit } = fixture(); audit.append(row());
    db.exec("DROP TABLE memory_audit_schema");
    expect(() => new MemoryAuditStore(db)).toThrow(/Unversioned/);
    expect(audit.query()).toHaveLength(1);
  });

  it("creates the versioned table idempotently and persists complete metadata across restart", () => {
    const { file, db, audit } = fixture();
    const input = row(); audit.append(input);
    owners.delete(db); db.close();
    const reopened = new Database(file); owners.add(reopened);
    const actual = new MemoryAuditStore(reopened);
    expect(actual.query()).toEqual([{ ...input, scopeId: null }]);
    expect(actual.size()).toBe(1);
    expect(new MemoryAuditStore(reopened).size()).toBe(1);
  });

  it("filters real rows by scope, time, operation, tier and session with stable limits", () => {
    const { audit } = fixture();
    audit.append(row({ timestamp: 10 }));
    audit.append(row({ timestamp: 20, op: "read", tier: "episodic", entryId: "second" }));
    audit.append(row({ timestamp: 30, sessionId: "other" }));
    audit.append(row({ timestamp: 40, scopeId: "foreign" }));
    expect(audit.query({ sinceMs: 15, untilMs: 25, op: "read", tier: "episodic", sessionId: "session-id" }).map(value => value.entryId)).toEqual(["second"]);
    expect(audit.query({ limit: 1 }).map(value => value.timestamp)).toEqual([10]);
    expect(audit.query()).toHaveLength(3);
    expect(audit.query({ scopeId: "foreign" })).toHaveLength(1);
  });

  it("redacts before truncation and refuses invalid metadata without adding a row", () => {
    const { audit } = fixture();
    const token = "ghp_" + "a".repeat(36);
    audit.append(row({ textPreview: "GitHub credential " + token + " tail" }));
    expect(audit.query()[0]?.textPreview).not.toContain(token);
    expect(audit.query()[0]?.textPreview.length).toBeLessThanOrEqual(120);
    expect(() => audit.append(row({ timestamp: Number.NaN }))).toThrow();
    expect(() => audit.query({ scopeId: String.fromCharCode(0) })).toThrow();
    expect(() => audit.query({ sinceMs: 20, untilMs: 10 })).toThrow();
    expect(audit.size()).toBe(1);
    expect(() => audit.clear()).toThrow(/append-only/);
  });

  it("writes the memory and audit row in the same canonical transaction", async () => {
    const { file } = fixture();
    const store = new MemoryStore(file, null); owners.add(store);
    const provenance = { sessionId: "actual-session", hookKind: "lifecycle.tool.post", toolName: "write_file" };
    const saved = await store.save("recorded memory", "fact", "actual-session", { provenance });
    expect(store.queryAudit({ sessionId: "actual-session" })).toMatchObject([{ op: "write", tier: "semantic", entryId: saved.id, sessionId: "actual-session", hookKind: "lifecycle.tool.post", toolName: "write_file", textPreview: "recorded memory", scopeId: null }]);
  });

  it("rolls back both memory and revision when the actual audit insert fails", async () => {
    const { file, db } = fixture();
    const store = new MemoryStore(file, null); owners.add(store);
    const before = store.readSearchSnapshot();
    db.exec("CREATE TRIGGER reject_audit_insert BEFORE INSERT ON memory_audit_log BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
    await expect(store.save("must not survive", "fact")).rejects.toThrow("audit unavailable");
    expect(store.readSearchSnapshot()).toEqual(before);
    expect(store.queryAudit()).toEqual([]);
  });

  it("refuses future or incomplete audit versions and preserves existing rows", () => {
    const { db, audit } = fixture(); audit.append(row());
    db.exec("UPDATE memory_audit_schema SET version = 2 WHERE id = 1");
    expect(() => new MemoryAuditStore(db)).toThrow(/unsupported/);
    expect(db.prepare("SELECT COUNT(*) AS count FROM memory_audit_log").get()).toEqual({ count: 1 });
  });
});
