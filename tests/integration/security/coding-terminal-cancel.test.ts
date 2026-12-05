import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHeadlessTools } from "../../../modules/coding/runtime/headlessTools";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("cancels a real shell and its owned child before the delayed file write", async () => {
  const root = mkdtempSync(join(tmpdir(), "nexus-terminal-cancel-")); roots.push(root);
  const fixture = join(root, "fixture.cjs");
  writeFileSync(fixture, [
    "const fs = require('node:fs');",
    "if (process.argv[2] === 'child') {",
    "  fs.writeFileSync('child.json', JSON.stringify({pid:process.pid,parent:process.ppid}));",
    "  setTimeout(() => fs.writeFileSync('late.txt','must not exist'), 1800);",
    "} else {",
    "  require('node:child_process').spawn(process.execPath, [__filename,'child'], {cwd:process.cwd(),windowsHide:true,stdio:'ignore'});",
    "  setInterval(() => {}, 1000);",
    "}",
  ].join(String.fromCharCode(10)));
  const abort = new AbortController();
  const tool = createHeadlessTools({ guards: { confirm: async () => true } }).find((candidate) => candidate.name === "run_terminal")!;
  const run = tool.execute({ command: "node fixture.cjs" }, { workdir: root, signal: abort.signal });
  let owned: { pid: number; parent: number } | undefined;
  try {
    for (let i = 0; i < 300 && !existsSync(join(root, "child.json")); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(join(root, "child.json"))).toBe(true);
    owned = JSON.parse(readFileSync(join(root, "child.json"), "utf8"));
    abort.abort();
    await run;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(existsSync(join(root, "late.txt"))).toBe(false);
    expect(() => process.kill(owned!.pid, 0)).toThrow();
  } finally {
    abort.abort();
    if (owned) for (const pid of [owned.pid, owned.parent]) { try { process.kill(pid); } catch { /* Already exited. */ } }
  }
}, 10_000);
