import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_AGENTS_FILE_BYTES,
  PromptBuilder,
  loadAncestorAgentsFiles,
  type AgentsWalkFs,
} from "../../../../modules/coding/chat/PromptBuilder.js";
import {
  filterSlashCommands,
  formatAgentsCommandOutput,
} from "../../../../desktop/src/modules/coding/slashCommands.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-agents-walk-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.21.11 Phase 1: ancestor AGENTS.md walk and /agents inspector", () => {
  it("loads ancestor AGENTS.md files in root-to-workspace precedence order", () => {
    const root = makeTempDir();
    const mid = path.join(root, "org");
    const leaf = path.join(mid, "repo");
    fs.mkdirSync(leaf, { recursive: true });

    fs.writeFileSync(path.join(root, "AGENTS.md"), "ROOT_RULE", "utf8");
    fs.writeFileSync(path.join(leaf, "AGENTS.md"), "LEAF_RULE", "utf8");

    const result = loadAncestorAgentsFiles(leaf, { stopAtDir: root });
    expect(result.loaded).toHaveLength(2);
    expect(result.skipped).toHaveLength(0);
    expect(result.loaded[0].path).toBe(path.join(root, "AGENTS.md"));
    expect(result.loaded[1].path).toBe(path.join(leaf, "AGENTS.md"));
    expect(result.mergedContent.indexOf("ROOT_RULE")).toBeLessThan(
      result.mergedContent.indexOf("LEAF_RULE"),
    );
    expect(result.totalBytes).toBe(Buffer.byteLength("ROOT_RULE") + Buffer.byteLength("LEAF_RULE"));
    expect(result.totalEstimatedTokens).toBeGreaterThan(0);
  });

  it("rejects symlinked AGENTS.md files via lstat without reading them", () => {
    const root = makeTempDir();
    const leaf = path.join(root, "repo");
    fs.mkdirSync(leaf, { recursive: true });
    const symlinkPath = path.join(leaf, "AGENTS.md");

    let readCalled = false;
    const mockFs: AgentsWalkFs = {
      lstatSync(filePath: string) {
        if (filePath === symlinkPath) {
          return { isSymbolicLink: () => true, isFile: () => false, size: 128 };
        }
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      readFileSync() {
        readCalled = true;
        return Buffer.from("SHOULD_NOT_BE_READ");
      },
    };

    const result = loadAncestorAgentsFiles(leaf, { stopAtDir: root, fsAdapter: mockFs });
    expect(readCalled).toBe(false);
    expect(result.loaded).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      path: symlinkPath,
      skippedReason: "symlink",
    });
  });

  it("skips files larger than 4 MiB with structured skip metadata instead of truncating", () => {
    const root = makeTempDir();
    const leaf = path.join(root, "repo");
    fs.mkdirSync(leaf, { recursive: true });
    const hugePath = path.join(leaf, "AGENTS.md");

    let readCalled = false;
    const mockFs: AgentsWalkFs = {
      lstatSync(filePath: string) {
        if (filePath === hugePath) {
          return { isSymbolicLink: () => false, isFile: () => true, size: MAX_AGENTS_FILE_BYTES + 1 };
        }
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      readFileSync() {
        readCalled = true;
        return Buffer.alloc(0);
      },
    };

    const result = loadAncestorAgentsFiles(leaf, { stopAtDir: root, fsAdapter: mockFs });
    expect(readCalled).toBe(false);
    expect(result.loaded).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      path: hugePath,
      bytes: MAX_AGENTS_FILE_BYTES + 1,
      skippedReason: "exceeds-size-cap",
    });
  });

  it("skips invalid UTF-8 files cleanly and preserves immutable snapshot on reload", () => {
    const root = makeTempDir();
    const badFile = path.join(root, "AGENTS.md");
    fs.writeFileSync(badFile, Buffer.from([0xff, 0xfe, 0xfd]));

    const builder = new PromptBuilder();
    const snap1 = builder.getAgentsSnapshot(root, { stopAtDir: root });
    expect(snap1.loaded).toHaveLength(0);
    expect(snap1.skipped).toHaveLength(1);
    expect(snap1.skipped[0].skippedReason).toBe("invalid-utf8");

    fs.writeFileSync(badFile, "VALID_AFTER_RELOAD", "utf8");
    // Prior snapshot stays immutable until explicit reload.
    expect(builder.getAgentsSnapshot(root, { stopAtDir: root })).toBe(snap1);

    const snap2 = builder.reloadAgentsSnapshot(root, { stopAtDir: root });
    expect(snap2.loaded).toHaveLength(1);
    expect(snap2.mergedContent).toContain("VALID_AFTER_RELOAD");
    expect(snap1.loaded).toHaveLength(0);
  });

  it("registers /agents in slash commands and formats token/skip output cleanly", () => {
    const matches = filterSlashCommands("/age");
    expect(matches.some((c) => c.name === "agents")).toBe(true);

    expect(formatAgentsCommandOutput("unknown", null)).toBe("Usage: /agents [reload]");
    expect(formatAgentsCommandOutput("", null)).toBe("No AGENTS.md files loaded.");

    const formatted = formatAgentsCommandOutput("reload", {
      loaded: [{ path: "/repo/AGENTS.md", bytes: 2048, estimatedTokens: 512 }],
      skipped: [{ path: "/repo/link/AGENTS.md", bytes: 64, estimatedTokens: 0, skippedReason: "symlink" }],
      totalBytes: 2048,
      totalEstimatedTokens: 512,
    });
    expect(formatted).toContain("Reloaded AGENTS.md instructions for subsequent turns.");
    expect(formatted).toContain("/repo/AGENTS.md (2.0 KiB, ~512 tokens)");
    expect(formatted).toContain("skipped: symlink");
  });
});
