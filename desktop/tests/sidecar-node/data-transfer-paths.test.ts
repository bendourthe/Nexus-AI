// @vitest-environment node
/**
 * v2.17.0 T086 (DF-54, DF-64, DF-71): the transfer runtime only writes to or
 * reads from a full path. A bare name used to resolve against the sidecar's
 * working folder, which the user never chose.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TransferError, exportData, importData } from "../../sidecar/src/data/transferRuntime.js";
import * as paths from "../../../core/storage/paths.js";

let home: string;
let cwd: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "nexus-transfer-paths-"));
  vi.spyOn(paths, "nexusHome").mockReturnValue(home);
  vi.spyOn(paths, "nexusAiHome").mockReturnValue(path.join(home, "nexus-ai"));
  cwd = process.cwd();
  process.chdir(home);
});

afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("transfer paths (T086)", () => {
  it("refuses a bare export name before writing anything", async () => {
    const before = readdirSync(home);
    const attempt = exportData({ categories: ["preferences"], outPath: "nexus-export-2026.tar.gz" });
    await expect(attempt).rejects.toBeInstanceOf(TransferError);
    await expect(attempt).rejects.toMatchObject({ code: "relative-path" });
    expect(readdirSync(home)).toEqual(before);
    expect(existsSync(path.join(home, "nexus-export-2026.tar.gz.partial"))).toBe(false);
  });

  it("refuses a relative import archive before reading it", async () => {
    await expect(importData({ archivePath: "in.tar.gz", dryRun: true })).rejects.toMatchObject({
      code: "relative-path",
      message: expect.stringContaining("full path"),
    });
  });

  it("still exports to a full path", async () => {
    const out = path.join(home, "exports", "nexus.tar.gz");
    const result = await exportData({ categories: ["preferences"], outPath: out });
    expect(result.path).toBe(out);
    expect(existsSync(out)).toBe(true);
  });
});
