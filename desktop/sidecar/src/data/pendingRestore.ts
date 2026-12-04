// v2.17.0 T090 (DF-89) -- finish a verified data restore at startup.
//
// The running sidecar holds its SQLite stores open, so an import stages the
// verified files and records this plan instead of replacing them in place.
// The next sidecar start applies the plan before any store is opened: every
// existing target (and a database's -wal/-shm/-journal files) moves aside,
// the staged file or folder moves into place, and restored databases are
// integrity-checked. Any failure reverses every move in order, so the stores
// are either fully restored or exactly as they were. The plan is consumed in
// both cases and the outcome is written to last-restore.json.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { assertSqliteIntegrity, sqliteCompanionFiles } from "../../../../core/storage/sqliteSnapshot.js";

export const PENDING_RESTORE_FILE = "pending.json";
export const LAST_RESTORE_FILE = "last-restore.json";

export interface PendingRestoreOperation {
  readonly category: string;
  readonly kind: "sqlite" | "file" | "tree";
  /** Verified staged file or folder inside the attempt's staging folder. */
  readonly staged: string;
  readonly target: string;
}

export interface PendingRestore {
  readonly schemaVersion: 1;
  readonly attemptId: string;
  readonly createdAt: string;
  readonly stagingRoot: string;
  readonly backupPath: string;
  readonly categories: readonly string[];
  readonly operations: readonly PendingRestoreOperation[];
}

export interface RestoreOutcome {
  readonly status: "restored" | "rolled-back" | "refused";
  readonly attemptId: string | null;
  readonly categories: readonly string[];
  readonly backupPath: string | null;
  readonly finishedAt: string;
  readonly error?: string;
}

function inside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function validPlan(raw: unknown, home: string, aiHome: string): PendingRestore {
  const plan = raw as PendingRestore;
  const stagingParent = path.join(home, "import-staging");
  if (!plan || plan.schemaVersion !== 1 || typeof plan.attemptId !== "string" || !Array.isArray(plan.operations)) {
    throw new Error("the restore plan is malformed");
  }
  if (!inside(plan.stagingRoot, stagingParent)) throw new Error("the restore plan names a staging folder outside the import area");
  for (const op of plan.operations) {
    if (!["sqlite", "file", "tree"].includes(op.kind)) throw new Error("the restore plan has an unknown operation");
    if (!inside(op.staged, plan.stagingRoot)) throw new Error("the restore plan stages a file outside its staging folder");
    if (!inside(op.target, home) && !inside(op.target, aiHome) && path.resolve(op.target) !== path.resolve(aiHome)) {
      throw new Error("the restore plan targets a path outside Nexus data");
    }
    if (inside(op.target, stagingParent)) throw new Error("the restore plan targets the import area");
    if (!existsSync(op.staged)) throw new Error(`a staged file is missing: ${path.basename(op.staged)}`);
  }
  return plan;
}

function record(home: string, outcome: RestoreOutcome): RestoreOutcome {
  const dir = path.join(home, "import-staging");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, LAST_RESTORE_FILE), JSON.stringify(outcome, null, 2));
  return outcome;
}

/**
 * Apply a pending restore, if any. Synchronous on purpose: it must finish
 * before the sidecar opens a store. Returns null when nothing was pending.
 */
export function applyPendingRestore(home: string, aiHome: string, hooks: { beforeMove?: (from: string, to: string) => void } = {}): RestoreOutcome | null {
  const planFile = path.join(home, "import-staging", PENDING_RESTORE_FILE);
  if (!existsSync(planFile)) return null;
  let plan: PendingRestore;
  try {
    plan = validPlan(JSON.parse(readFileSync(planFile, "utf8")), home, aiHome);
  } catch (error) {
    rmSync(planFile, { force: true });
    return record(home, { status: "refused", attemptId: null, categories: [], backupPath: null, finishedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
  }
  const rollbackRoot = path.join(plan.stagingRoot, "rollback");
  const journal: Array<{ from: string; to: string }> = [];
  const move = (from: string, to: string): void => {
    hooks.beforeMove?.(from, to);
    mkdirSync(path.dirname(to), { recursive: true });
    renameSync(from, to);
    journal.push({ from, to });
  };
  try {
    plan.operations.forEach((op, index) => {
      const existing = op.kind === "sqlite" ? sqliteCompanionFiles(op.target) : [op.target];
      for (const file of existing) {
        if (existsSync(file)) move(file, path.join(rollbackRoot, String(index), path.basename(file)));
      }
      move(op.staged, op.target);
      if (op.kind === "sqlite") assertSqliteIntegrity(op.target);
    });
  } catch (error) {
    const failures: string[] = [];
    for (const step of journal.reverse()) {
      try {
        mkdirSync(path.dirname(step.from), { recursive: true });
        renameSync(step.to, step.from);
      } catch (undo) {
        failures.push(`${step.to}: ${undo instanceof Error ? undo.message : String(undo)}`);
      }
    }
    rmSync(planFile, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    if (failures.length === 0) rmSync(plan.stagingRoot, { recursive: true, force: true });
    return record(home, {
      status: "rolled-back",
      attemptId: plan.attemptId,
      categories: plan.categories,
      backupPath: plan.backupPath,
      finishedAt: new Date().toISOString(),
      error: failures.length ? `${message}; rollback incomplete, staged files kept at ${plan.stagingRoot}: ${failures.join("; ")}` : message,
    });
  }
  rmSync(planFile, { force: true });
  rmSync(plan.stagingRoot, { recursive: true, force: true });
  return record(home, { status: "restored", attemptId: plan.attemptId, categories: plan.categories, backupPath: plan.backupPath, finishedAt: new Date().toISOString() });
}

export function lastRestoreOutcome(home: string): RestoreOutcome | null {
  try {
    return JSON.parse(readFileSync(path.join(home, "import-staging", LAST_RESTORE_FILE), "utf8")) as RestoreOutcome;
  } catch {
    return null;
  }
}
