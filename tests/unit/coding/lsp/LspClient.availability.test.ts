/**
 * v2.17.0 T039 -- missing and non-starting language servers (DF-255#1-2).
 *
 * Real child processes, no mocked launcher: an absent command is reported
 * once per language without a spawn, and a server that exits before
 * answering initialize (the shape of a rustup proxy without its component)
 * is reported as unavailable with its own stderr, never a silent fallback.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { LspClient, resolveLspCommand } from "../../../../core/coding/lsp/LspClient.js";

describe("resolveLspCommand", () => {
  it("finds a command on PATH, including a Windows .cmd shim through PATHEXT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-path-"));
    try {
      fs.writeFileSync(path.join(dir, "fake-ls.cmd"), "@echo off\r\n");
      const env = { PATH: dir, PATHEXT: ".EXE;.CMD" };
      expect(resolveLspCommand("fake-ls", env, "win32")).toBe(path.join(dir, "fake-ls.cmd"));
      expect(resolveLspCommand("absent-ls", env, "win32")).toBeNull();
      expect(resolveLspCommand(path.join(dir, "missing.exe"), env, "win32")).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("LspClient availability", () => {
  const file = path.join(os.tmpdir(), "lsp-avail", "a.ts");

  it("reports a missing server once per language, without starting anything", async () => {
    const warned: string[] = [];
    const client = new LspClient({
      servers: { typescript: { displayName: "nexus-absent-ls", command: "nexus-absent-ls-t039", args: [] } },
      onServerMissing: (lang) => warned.push(lang),
      requestTimeoutMs: 2000,
    });
    const t0 = Date.now();
    const first = await client.definition({ language: "typescript", filePath: file, line: 0, column: 0, fileContents: "" });
    const second = await client.references({ language: "typescript", filePath: file, line: 0, column: 0, fileContents: "" });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(first.ok).toBe(false);
    expect(first.ok ? "" : first.error).toMatch(/is not installed\. Install it with: npm install -g typescript-language-server/);
    expect(second.ok).toBe(false);
    expect(warned).toEqual(["typescript"]);
    expect(client.isServerAvailable("typescript")).toBe(false);
    await client.shutdown();
  });

  it("reports a server that exits before initialize as unavailable with its stderr", async () => {
    const warned: string[] = [];
    const client = new LspClient({
      servers: {
        rust: {
          displayName: "rust-analyzer",
          command: process.execPath,
          args: ["-e", "process.stderr.write(\"error: Unknown binary 'rust-analyzer.exe' in official toolchain\\n\"); process.exit(1)"],
        },
      },
      onServerMissing: (lang) => warned.push(lang),
      requestTimeoutMs: 5000,
    });
    const result = await client.definition({ language: "rust", filePath: path.join(os.tmpdir(), "lsp-avail", "lib.rs"), line: 0, column: 0, fileContents: "" });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/could not start: error: Unknown binary 'rust-analyzer\.exe'.*rustup component add rust-analyzer/);
    expect(warned).toEqual(["rust"]);
    await client.shutdown();
  });
});
