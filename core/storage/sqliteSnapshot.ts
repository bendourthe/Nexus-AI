/**
 * v2.17.0 T090 (DF-89) -- a consistent copy of a live SQLite database.
 *
 * Copying a database file while its owner has it open in WAL mode can miss
 * committed pages still in the `-wal` file, so the copy is stale or torn.
 * SQLite's online backup reads a consistent snapshot through a second
 * connection and writes a self-contained file (no `-wal`/`-shm` needed).
 */

import BetterSqlite from "better-sqlite3";

export async function snapshotSqlite(source: string, destination: string): Promise<void> {
  const db = new BetterSqlite(source, { fileMustExist: true });
  try {
    await db.backup(destination);
  } finally {
    db.close();
  }
}

/** The files SQLite keeps beside a database; a restored database replaces them all. */
export function sqliteCompanionFiles(database: string): readonly string[] {
  return [database, `${database}-wal`, `${database}-shm`, `${database}-journal`];
}

/** Open, check and close a restored database file; throws when it is not a sound SQLite file. */
export function assertSqliteIntegrity(file: string): void {
  const db = new BetterSqlite(file, { fileMustExist: true, readonly: true });
  try {
    const row = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const verdict = row ? String(Object.values(row)[0]) : "no result";
    if (verdict !== "ok") throw new Error(`SQLite integrity check failed: ${verdict}`);
  } finally {
    db.close();
  }
}
