import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OperationJournal } from "../../../modules/coding/storage/OperationJournal.js";
import { sha256Hex } from "../../../modules/coding/tools/approvalIntegrity.js";

const tempDirs: string[] = [];

async function makeDbPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-op-journal-"));
  tempDirs.push(dir);
  return join(dir, "operations.db");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OperationJournal (v2.21.6 T017/T018)", () => {
  it("claims once per (projectId, operationId) and rejects duplicate claims while permitting distinct repeats", async () => {
    const dbPath = await makeDbPath();
    const journal = new OperationJournal(dbPath);
    try {
      const first = journal.claim({
        projectId: "proj-1",
        runId: "run-1",
        operationId: "op-1",
        toolName: "write_file",
        targetPath: "src/a.ts",
      });
      expect(first.claimed).toBe(true);

      // Duplicate claim for the same operation ID never succeeds.
      const dup = journal.claim({
        projectId: "proj-1",
        runId: "run-1",
        operationId: "op-1",
        toolName: "write_file",
        targetPath: "src/a.ts",
      });
      expect(dup.claimed).toBe(false);
      if (!dup.claimed) {
        expect(dup.existing.state).toBe("claimed");
      }

      // Distinct operation ID for the same target is an intentional repeat and succeeds.
      const repeat = journal.claim({
        projectId: "proj-1",
        runId: "run-1",
        operationId: "op-2",
        toolName: "write_file",
        targetPath: "src/a.ts",
      });
      expect(repeat.claimed).toBe(true);
    } finally {
      journal.close();
    }
  });

  it("reconciles interrupted file and terminal operations across restart without auto-rerunning uncertain commands", async () => {
    const dbPath = await makeDbPath();
    const expectedHash = sha256Hex("new file content");

    // Simulate process 1 claiming both a file write and a terminal command, then crashing before recordOutcome.
    const beforeCrash = new OperationJournal(dbPath);
    beforeCrash.claim({
      projectId: "proj-crash",
      runId: "run-1",
      operationId: "op-file",
      toolName: "write_file",
      targetPath: "src/a.ts",
      expectedResultSha256: expectedHash,
    });
    beforeCrash.claim({
      projectId: "proj-crash",
      runId: "run-1",
      operationId: "op-term",
      toolName: "run_terminal",
    });
    beforeCrash.close();

    // Process 2 reopens the journal on disk.
    const afterRestart = new OperationJournal(dbPath);
    try {
      const unresolved = afterRestart.listUnresolved("proj-crash");
      expect(unresolved.map((r) => r.operationId).sort()).toEqual(["op-file", "op-term"]);

      // File op with matching bytes on disk -> matched_state (state observed, not authorship).
      const matched = await afterRestart.reconcile("proj-crash", "op-file", async () => ({
        exists: true,
        sha256: expectedHash,
      }));
      expect(matched.status).toBe("matched_state");
      expect(matched.note).toMatch(/authorship not proven/i);

      // File op with missing/conflicting bytes -> needs_review.
      const conflict = await afterRestart.reconcile("proj-crash", "op-file", async () => ({
        exists: true,
        sha256: sha256Hex("different content"),
      }));
      expect(conflict.status).toBe("needs_review");

      // Terminal op -> always uncertain_terminal with Inspect, Abandon, Request new attempt.
      const terminal = await afterRestart.reconcile("proj-crash", "op-term");
      expect(terminal.status).toBe("uncertain_terminal");
      expect(terminal.actions).toEqual(["inspect", "abandon", "request_new_attempt"]);

      // Abandonment survives restart and clears unresolved list.
      afterRestart.abandon("proj-crash", "op-term");
      afterRestart.close();

      const third = new OperationJournal(dbPath);
      try {
        expect(third.get("proj-crash", "op-term")?.state).toBe("abandoned");
        expect(third.listUnresolved("proj-crash").map((r) => r.operationId)).toEqual(["op-file"]);
      } finally {
        third.close();
      }
    } finally {
      try {
        afterRestart.close();
      } catch {
        // already closed
      }
    }
  });

  it("fails closed on newer schema version mismatch", async () => {
    const dbPath = await makeDbPath();
    const raw = new Database(dbPath);
    raw.pragma("user_version = 99");
    raw.close();

    expect(() => new OperationJournal(dbPath)).toThrow(/schema version 99/i);
  });

  it("marks expired retry identities when claim TTL has elapsed", async () => {
    let now = 1_000;
    const journal = new OperationJournal(":memory:", { now: () => now });
    try {
      journal.claim({
        projectId: "proj-ttl",
        runId: "run-1",
        operationId: "op-exp",
        toolName: "run_terminal",
        ttlMs: 50,
      });
      now = 2_000;
      const retry = journal.claim({
        projectId: "proj-ttl",
        runId: "run-1",
        operationId: "op-exp",
        toolName: "run_terminal",
      });
      expect(retry.claimed).toBe(false);
      if (!retry.claimed) {
        expect(retry.expired).toBe(true);
      }
    } finally {
      journal.close();
    }
  });
});
