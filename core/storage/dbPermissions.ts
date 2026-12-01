import * as fs from "fs";

/**
 * Set POSIX mode 0600 on a SQLite database file so other users on the same
 * host cannot read it. No-op on Windows: permissions there are ACL-based and
 * are documented in SECURITY.md rather than enforced from Node.
 *
 * Shared by every pillar that opens its own SQLite file (v2.17.0 T052 moved
 * it into core so the Chat pillar no longer reaches into Coding storage).
 * A failed chmod is non-fatal: SQLite still opens the file, only the
 * permission posture is weaker. `onFailure` receives the path and error so
 * a pillar can log through its own logger; core itself never logs.
 */
export function secureDbPermissions(
  dbPath: string,
  onFailure?: (dbPath: string, err: unknown) => void,
): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch (err) {
    onFailure?.(dbPath, err);
  }
}
