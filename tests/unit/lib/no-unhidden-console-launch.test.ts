import { describe, expect, it } from "vitest";
// @ts-expect-error -- JavaScript rule without declarations.
import { appliesTo, scan } from "../../../lib/checks/no-unhidden-console-launch.mjs";

const moduleName = "node:child_" + "process";
const call = "spa" + "wn";
const start = "Start-" + "Process app";
const marker = "nexus: " + "console-window-ok";
const header = 'import { ' + call + ' } from "' + moduleName + '";\n';
const hidden = "{ windowsHide: true }";

describe("no-unhidden-console-launch", () => {
  it.each([
    header + call,
    'import * as tools from "' + moduleName + '"; tools.' + call,
    'const tools = require("' + moduleName + '"); tools.' + call,
    'import { execFile as run } from "' + moduleName + '"; run',
    'const { execSync: run } = require("' + moduleName + '"); run',
    'require("' + moduleName + '").' + call,
  ])("requires the option on %s", (prefix) => {
    const open = prefix + '("app", args(),\n';
    expect(scan("bin/tool.mjs", open + "{ windowsHide: false })")).toHaveLength(1);
    expect(scan("bin/tool.mjs", open + hidden + ")")).toEqual([]);
    expect(scan("bin/tool.mjs", open + "\n".repeat(24) + hidden + ")")).toHaveLength(1);
  });

  it("ends the window at the closing parenthesis", () => {
    const safe = call + '("app", [], ' + hidden + ');';
    const unsafe = call + '("app");';
    expect(scan("x.ts", header + safe + unsafe)).toHaveLength(1);
    expect(scan("x.ts", header + unsafe + safe)).toHaveLength(1);
    expect(scan("x.ts", header + safe + safe)).toEqual([]);
    expect(scan("x.ts", header + call + '("app");\n' + hidden)).toHaveLength(1);
    expect(scan("x.ts", header + "// " + call + '("app");')).toEqual([]);
  });

  it("requires a reason for a visible window", () => {
    expect(scan("x.ps1", start + " # " + marker)).toHaveLength(1);
    expect(scan("x.ps1", start + " # " + marker + " show app")).toEqual([]);
    expect(scan("x.ts", header + call + '("app"); // ' + marker + " show app")).toEqual([]);
  });

  it("recognizes both PowerShell options and process start info", () => {
    expect(scan("x.ps1", start)).toHaveLength(1);
    expect(scan("x.ps1", start + " -NoNewWindow")).toEqual([]);
    expect(scan("x.ps1", start + " -WindowStyle Hidden")).toEqual([]);
    const psi = "$psi = New-Object System.Diagnostics.Process" + "StartInfo";
    const other = psi.replace("$psi", "$other");
    expect(scan("x.ps1", psi + "\n$psi.CreateNoWindow = $true\n" + other)).toHaveLength(1);
    expect(scan("x.ps1", psi + "\n$other.CreateNoWindow = $true")).toHaveLength(1);
    expect(scan("x.ps1", "# " + psi)).toEqual([]);
    expect(scan("x.ps1", psi)).toHaveLength(1);
    expect(scan("x.ps1", psi + "\n# $psi.CreateNoWindow = $true")).toHaveLength(1);
    expect(scan("x.ps1", psi + "\n$psi.CreateNoWindow = $true")).toEqual([]);
  });

  it("includes CLI sources and excludes documentation and build artifacts", () => {
    expect(appliesTo("bin/test.mjs")).toBe(true);
    for (const dir of ["docs", "guides", ".venv-test", "site-packages", "__pycache__", "build", "target", ".tmp"]) {
      expect(appliesTo("a\\" + dir + "\\tool.js")).toBe(false);
    }
  });
});
