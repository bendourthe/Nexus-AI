/**
 * v2.17.0 T038 -- `upsertFile` returns the affected file's own id on the
 * update path. Before the fix it returned `lastInsertRowid`, which the update
 * path does not reset, so a re-indexed file was written under another row.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteGraphStore } from "../../../../core/codegraph/store/index.js";

describe("SqliteGraphStore.upsertFile id", () => {
  it("returns the existing row id when the path is upserted again", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-upsert-"));
    const store = new SqliteGraphStore({ dbPath: path.join(dir, "g.db") });
    try {
      const a = store.upsertFile({ path: "a.ts", language: "typescript", lastIndexedAt: 1, contentHash: "1" });
      const b = store.upsertFile({ path: "b.ts", language: "typescript", lastIndexedAt: 1, contentHash: "1" });
      // A later insert on the connection, as the scanner makes for symbols.
      store.upsertSymbol({ fileId: a, name: "x", kind: "function", lineStart: 1, lineEnd: 2, signatureText: "x" });
      const again = store.upsertFile({ path: "b.ts", language: "typescript", lastIndexedAt: 2, contentHash: "2" });
      expect(again).toBe(b);
      expect(store.findFileByPath("b.ts")?.contentHash).toBe("2");
      expect(store.listSymbolsForFile(a).map((s) => s.name)).toEqual(["x"]);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
