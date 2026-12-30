/**
 * v2.21.6 Phase 3 (T018) -- durable project-scoped operation journal.
 *
 * Lives in `modules/coding/storage/` (the sole module allowed to open SQLite
 * databases per AGENTS.md). Records minimal non-secret identifiers, states,
 * timestamps, and optional expected file SHA-256 digests so interrupted
 * operations reconcile cleanly across process restarts without ever silently
 * re-executing an uncertain terminal command.
 */

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { secureDbPermissions } from "./dbPermissions.js";

const SCHEMA_VERSION = 1;
const DEFAULT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

export type OperationState = "claimed" | "completed" | "failed" | "abandoned";

export interface OperationRecord {
  readonly projectId: string;
  readonly runId: string;
  readonly operationId: string;
  readonly toolName: string;
  readonly state: OperationState;
  readonly targetPath: string | null;
  readonly expectedResultSha256: string | null;
  readonly resultSummary: string | null;
  readonly resultSuccess: boolean | null;
  readonly claimedAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export interface ClaimOperationInput {
  readonly projectId: string;
  readonly runId: string;
  readonly operationId: string;
  readonly toolName: string;
  readonly targetPath?: string | null;
  readonly expectedResultSha256?: string | null;
  readonly ttlMs?: number;
}

export type ClaimResult =
  | { readonly claimed: true; readonly record: OperationRecord }
  | { readonly claimed: false; readonly existing: OperationRecord; readonly expired: boolean };

export type RecoveryAction = "inspect" | "abandon" | "request_new_attempt";

export interface ReconciliationResult {
  readonly status:
    | "already_terminal"
    | "matched_state"
    | "needs_review"
    | "uncertain_terminal"
    | "abandoned";
  readonly note: string;
  readonly actions: readonly RecoveryAction[];
  readonly record: OperationRecord;
}

interface OperationRow {
  project_id: string;
  run_id: string;
  operation_id: string;
  tool_name: string;
  state: OperationState;
  target_path: string | null;
  expected_result_sha256: string | null;
  result_summary: string | null;
  result_success: number | null;
  claimed_at: number;
  updated_at: number;
  expires_at: number;
}

function rowToRecord(row: OperationRow): OperationRecord {
  return {
    projectId: row.project_id,
    runId: row.run_id,
    operationId: row.operation_id,
    toolName: row.tool_name,
    state: row.state,
    targetPath: row.target_path,
    expectedResultSha256: row.expected_result_sha256,
    resultSummary: row.result_summary,
    resultSuccess: row.result_success === null ? null : row.result_success === 1,
    claimedAt: row.claimed_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export class OperationJournal {
  private readonly _db: Database.Database;
  private readonly _now: () => number;

  constructor(dbPath: string, opts: { readonly now?: () => number } = {}) {
    this._now = opts.now ?? Date.now;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this._db = new Database(dbPath);
    if (dbPath !== ":memory:") {
      secureDbPermissions(dbPath);
    }
    this._db.pragma("journal_mode = WAL");
    this._db.pragma("synchronous = FULL");
    const currentVersion = this._db.pragma("user_version", { simple: true }) as number;
    if (currentVersion > SCHEMA_VERSION) {
      this._db.close();
      throw new Error(
        `OperationJournal schema version ${currentVersion} is newer than supported version ${SCHEMA_VERSION}.`,
      );
    }
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS operations (
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        state TEXT NOT NULL,
        target_path TEXT,
        expected_result_sha256 TEXT,
        result_summary TEXT,
        result_success INTEGER,
        claimed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, operation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_operations_project_run_state
        ON operations (project_id, run_id, state);
    `);
    if (currentVersion < SCHEMA_VERSION) {
      this._db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }
  }

  /**
   * Atomically claim an operation before dispatch. Serialized via SQLite's
   * IMMEDIATE transaction so competing clients cannot double-claim.
   */
  claim(input: ClaimOperationInput): ClaimResult {
    const now = this._now();
    const ttlMs = input.ttlMs ?? DEFAULT_CLAIM_TTL_MS;
    const tx = this._db.transaction((): ClaimResult => {
      const existingRow = this._db
        .prepare("SELECT * FROM operations WHERE project_id = ? AND operation_id = ?")
        .get(input.projectId, input.operationId) as OperationRow | undefined;
      if (existingRow) {
        const existing = rowToRecord(existingRow);
        return {
          claimed: false,
          existing,
          expired: existing.expiresAt <= now,
        };
      }
      const expiresAt = now + ttlMs;
      this._db
        .prepare(
          `INSERT INTO operations (
            project_id, run_id, operation_id, tool_name, state,
            target_path, expected_result_sha256, result_summary, result_success,
            claimed_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, 'claimed', ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          input.projectId,
          input.runId,
          input.operationId,
          input.toolName,
          input.targetPath ?? null,
          input.expectedResultSha256 ?? null,
          now,
          now,
          expiresAt,
        );
      return {
        claimed: true,
        record: {
          projectId: input.projectId,
          runId: input.runId,
          operationId: input.operationId,
          toolName: input.toolName,
          state: "claimed",
          targetPath: input.targetPath ?? null,
          expectedResultSha256: input.expectedResultSha256 ?? null,
          resultSummary: null,
          resultSuccess: null,
          claimedAt: now,
          updatedAt: now,
          expiresAt,
        },
      };
    });
    return tx.immediate();
  }

  recordOutcome(
    projectId: string,
    operationId: string,
    outcome: { readonly success: boolean; readonly summary: string },
  ): OperationRecord {
    const now = this._now();
    const state: OperationState = outcome.success ? "completed" : "failed";
    this._db
      .prepare(
        `UPDATE operations
         SET state = ?, result_summary = ?, result_success = ?, updated_at = ?
         WHERE project_id = ? AND operation_id = ?`,
      )
      .run(state, outcome.summary, outcome.success ? 1 : 0, now, projectId, operationId);
    const updated = this.get(projectId, operationId);
    if (!updated) {
      throw new Error(`Operation "${operationId}" not found in project "${projectId}".`);
    }
    return updated;
  }

  /**
   * Abandon an unresolved operation. Survives restart, performs no action,
   * keeps the prior outcome unverified, and permits unrelated work.
   */
  abandon(
    projectId: string,
    operationId: string,
    reason = "Abandoned by user; prior outcome remains unverified.",
  ): OperationRecord {
    const now = this._now();
    this._db
      .prepare(
        `UPDATE operations
         SET state = 'abandoned', result_summary = ?, result_success = 0, updated_at = ?
         WHERE project_id = ? AND operation_id = ?`,
      )
      .run(reason, now, projectId, operationId);
    const updated = this.get(projectId, operationId);
    if (!updated) {
      throw new Error(`Operation "${operationId}" not found in project "${projectId}".`);
    }
    return updated;
  }

  get(projectId: string, operationId: string): OperationRecord | undefined {
    const row = this._db
      .prepare("SELECT * FROM operations WHERE project_id = ? AND operation_id = ?")
      .get(projectId, operationId) as OperationRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  listUnresolved(projectId: string, runId?: string): OperationRecord[] {
    const rows = runId
      ? (this._db
          .prepare(
            "SELECT * FROM operations WHERE project_id = ? AND run_id = ? AND state = 'claimed' ORDER BY claimed_at ASC",
          )
          .all(projectId, runId) as OperationRow[])
      : (this._db
          .prepare(
            "SELECT * FROM operations WHERE project_id = ? AND state = 'claimed' ORDER BY claimed_at ASC",
          )
          .all(projectId) as OperationRow[]);
    return rows.map(rowToRecord);
  }

  /**
   * Reconcile an interrupted operation on resume. File operations read back
   * current bytes (establishing current state, not authorship); terminal
   * operations never auto-rerun and always require explicit review.
   */
  async reconcile(
    projectId: string,
    operationId: string,
    readCurrentFile?: (targetPath: string) => Promise<{ readonly exists: boolean; readonly sha256?: string }>,
  ): Promise<ReconciliationResult> {
    const record = this.get(projectId, operationId);
    if (!record) {
      throw new Error(`Operation "${operationId}" not found in project "${projectId}".`);
    }
    if (record.state === "completed" || record.state === "failed") {
      return {
        status: "already_terminal",
        note: `Operation already reached terminal state "${record.state}".`,
        actions: ["inspect"],
        record,
      };
    }
    if (record.state === "abandoned") {
      return {
        status: "abandoned",
        note: record.resultSummary ?? "Operation was abandoned; prior outcome remains unverified.",
        actions: ["inspect", "request_new_attempt"],
        record,
      };
    }
    if (record.toolName === "run_terminal") {
      return {
        status: "uncertain_terminal",
        note: "Interrupted terminal command has an unknown outcome and will not auto-rerun. Choose Inspect, Abandon, or Request new attempt (disclosing possible duplicate effect).",
        actions: ["inspect", "abandon", "request_new_attempt"],
        record,
      };
    }
    if (record.targetPath && record.expectedResultSha256 && readCurrentFile) {
      try {
        const current = await readCurrentFile(record.targetPath);
        if (current.exists && current.sha256 === record.expectedResultSha256) {
          return {
            status: "matched_state",
            note: "Current file bytes match the expected post-edit state (state observed; authorship not proven).",
            actions: ["inspect", "abandon", "request_new_attempt"],
            record,
          };
        }
      } catch {
        // Fall through to needs_review when target is inaccessible.
      }
    }
    return {
      status: "needs_review",
      note: "Interrupted file operation has missing, conflicting, or inaccessible state; review before retrying.",
      actions: ["inspect", "abandon", "request_new_attempt"],
      record,
    };
  }

  close(): void {
    this._db.close();
  }
}
