/**
 * v2.17.0 T041 (DF-59) -- selected, granted Hub hooks run as guarded
 * processes through the real headless tool dispatch. Real interpreter
 * processes (PowerShell on Windows, bash elsewhere); nothing is mocked.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  grantHubHook,
  hubHookRefusal,
  resolveHookFile,
} from "../../../../core/skills/HubHookRunner.js";
import { createHeadlessTools } from "../../../../modules/coding/runtime/headlessTools.js";

const WIN = process.platform === "win32";

/** Each hook has a PowerShell and a POSIX body; the runner picks one per platform. */
const HOOKS: Record<string, { ps1: string; sh: string }> = {
  "record-call": {
    ps1: [
      "$in = [Console]::In.ReadToEnd() | ConvertFrom-Json",
      "Set-Content -Path (Join-Path (Get-Location) 'hook-ran.txt') -Value ('{0}|{1}|{2}' -f $in.tool_name, $env:NEXUS_TEST_SECRET, $env:CLAUDE_PROJECT_DIR)",
      "exit 0",
    ].join("\n"),
    sh: [
      "in=$(cat)",
      "tool=$(printf '%s' \"$in\" | sed -n 's/.*\"tool_name\":\"\\([^\"]*\\)\".*/\\1/p')",
      "printf '%s|%s|%s\\n' \"$tool\" \"$NEXUS_TEST_SECRET\" \"$CLAUDE_PROJECT_DIR\" > hook-ran.txt",
      "exit 0",
    ].join("\n"),
  },
  "deny-all": {
    ps1: "[Console]::Error.WriteLine('policy forbids this write'); exit 2",
    sh: "echo 'policy forbids this write' >&2; exit 2",
  },
  "json-deny": {
    ps1: "Write-Output '{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"json says no\"}}'; exit 0",
    sh: "echo '{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"json says no\"}}'; exit 0",
  },
  crash: {
    ps1: "[Console]::Error.WriteLine('internal error'); exit 3",
    sh: "echo 'internal error' >&2; exit 3",
  },
  slow: {
    ps1: [
      "$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -WindowStyle Hidden -PassThru",
      "Set-Content -Path (Join-Path (Get-Location) 'child.pid') -Value $p.Id",
      "Start-Sleep 60",
    ].join("\n"),
    sh: "sleep 60 &\necho $! > child.pid\nsleep 60",
  },
  flood: {
    ps1: "$s = 'x' * 4096; for ($i = 0; $i -lt 200; $i++) { [Console]::Out.Write($s) }; exit 0",
    sh: "head -c 819200 /dev/zero | tr '\\0' x; exit 0",
  },
};

function alive(pid: number): boolean {
  if (WIN) {
    const out = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
    return out.includes(`"${pid}"`);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 30 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 200));
  return !alive(pid);
}

let base: string;
let catalogDir: string;
let workspace: string;
let grantsFile: string;

function select(...names: string[]): void {
  fs.mkdirSync(path.join(workspace, ".nexus"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".nexus", "hooks.json"), JSON.stringify({ preToolUse: names }));
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-hooks-")));
  catalogDir = path.join(base, "catalog");
  workspace = path.join(base, "workspace");
  grantsFile = path.join(base, "home", "hub-hook-grants.json");
  const hooks = path.join(catalogDir, "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  for (const [name, body] of Object.entries(HOOKS)) {
    fs.writeFileSync(path.join(hooks, `${name}.ps1`), body.ps1);
    fs.writeFileSync(path.join(hooks, `${name}.sh`), body.sh);
  }
  fs.writeFileSync(path.join(hooks, "_notify_common.ps1"), "Write-Output 'helper'");
  fs.writeFileSync(path.join(hooks, "_notify_common.sh"), "echo helper");
  process.env["NEXUS_TEST_SECRET"] = "must-not-leak";
});

afterEach(() => {
  delete process.env["NEXUS_TEST_SECRET"];
  fs.rmSync(base, { recursive: true, force: true });
});

const opts = () => ({ catalogDir, grantsFile });
const write = { toolName: "write_file", args: { path: "out.txt", content: "x" } };

describe("Hub hook gate", () => {
  it("allows when the workspace selected no hooks", async () => {
    expect(await hubHookRefusal(workspace, write, opts())).toBeNull();
  });

  it("runs a granted hook with a clamped environment and the workspace as cwd", async () => {
    select("record-call");
    grantHubHook(workspace, "record-call", opts());
    expect(await hubHookRefusal(workspace, write, opts())).toBeNull();
    const [tool, secret, projectDir] = fs.readFileSync(path.join(workspace, "hook-ran.txt"), "utf8").trim().split("|");
    expect(tool).toBe("Write");
    expect(secret).toBe("");
    expect(projectDir).toBe(workspace);
  }, 60_000);

  it("blocks with the hook's reason on exit 2 and on a JSON deny decision", async () => {
    select("deny-all");
    grantHubHook(workspace, "deny-all", opts());
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/hook "deny-all" blocked the call: policy forbids this write/);
    select("json-deny");
    grantHubHook(workspace, "json-deny", opts());
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/hook "json-deny" blocked the call: json says no/);
  }, 60_000);

  it("blocks when a hook fails", async () => {
    select("crash");
    grantHubHook(workspace, "crash", opts());
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/hook "crash" failed \(exit 3\): internal error/);
  }, 60_000);

  it("ends the whole process tree on timeout", async () => {
    select("slow");
    grantHubHook(workspace, "slow", opts());
    const started = Date.now();
    expect(await hubHookRefusal(workspace, write, { ...opts(), timeoutMs: 4_000 })).toMatch(/hook "slow" timed out after 4000 ms/);
    expect(Date.now() - started).toBeLessThan(20_000);
    const pid = Number(fs.readFileSync(path.join(workspace, "child.pid"), "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    expect(await waitDead(pid)).toBe(true);
  }, 60_000);

  it("ends the whole process tree on cancellation", async () => {
    select("slow");
    grantHubHook(workspace, "slow", opts());
    const ac = new AbortController();
    const pending = hubHookRefusal(workspace, write, { ...opts(), signal: ac.signal });
    const pidFile = path.join(workspace, "child.pid");
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    expect(await pending).toMatch(/hook "slow" was cancelled/);
    expect(await waitDead(Number(fs.readFileSync(pidFile, "utf8").trim()))).toBe(true);
  }, 60_000);

  it("blocks a hook whose output exceeds the cap", async () => {
    select("flood");
    grantHubHook(workspace, "flood", opts());
    expect(await hubHookRefusal(workspace, write, { ...opts(), maxOutputBytes: 64 * 1024 })).toMatch(/hook "flood" produced more than/);
  }, 60_000);

  it("refuses a selected hook that is not granted, without running it", async () => {
    select("record-call");
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/selected by this workspace but not granted; run: nexus hooks grant record-call/);
    expect(fs.existsSync(path.join(workspace, "hook-ran.txt"))).toBe(false);
  });

  it("refuses a hook whose bytes changed after the grant, without running it", async () => {
    select("record-call");
    grantHubHook(workspace, "record-call", opts());
    const file = resolveHookFile("record-call", opts());
    fs.appendFileSync(file, "\n# tampered\n");
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/hook "record-call" changed since it was granted/);
    expect(fs.existsSync(path.join(workspace, "hook-ran.txt"))).toBe(false);
  });

  it("refuses helper resources, traversal names and unknown hooks", async () => {
    for (const name of ["_notify_common", "../record-call", "no-such-hook"]) {
      select(name);
      expect(await hubHookRefusal(workspace, write, opts())).toMatch(/^Hub hook refused: /);
    }
    expect(() => grantHubHook(workspace, "_notify_common", opts())).toThrow(/is not a hook name/);
  });

  it("refuses a hook file that is a link", async () => {
    const hooks = path.join(catalogDir, "hooks");
    const ext = WIN ? ".ps1" : ".sh";
    const target = path.join(base, `outside${ext}`);
    fs.writeFileSync(target, HOOKS["record-call"]![WIN ? "ps1" : "sh"]);
    try {
      fs.symlinkSync(target, path.join(hooks, `linked${ext}`));
    } catch {
      return; // symlink creation needs a privilege this host lacks; covered on POSIX.
    }
    select("linked");
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/hook "linked" is a link or not a regular file/);
  });

  it("a grant for another workspace does not apply here", async () => {
    const other = path.join(base, "other");
    fs.mkdirSync(other);
    grantHubHook(other, "record-call", opts());
    select("record-call");
    expect(await hubHookRefusal(workspace, write, opts())).toMatch(/not granted/);
  });
});

describe("Hub hook gate through the headless tool dispatch", () => {
  // The sidecar dispatch uses the default catalog (~/.nexus-ai/catalog) and
  // grants (~/.nexus/hub-hook-grants.json); point the home folder at a fixture.
  const homeKey = WIN ? "USERPROFILE" : "HOME";
  let prevHome: string | undefined;
  let home: string;

  beforeEach(() => {
    prevHome = process.env[homeKey];
    home = path.join(base, "fakehome");
    const hooks = path.join(home, ".nexus-ai", "catalog", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.cpSync(path.join(catalogDir, "hooks"), hooks, { recursive: true });
    process.env[homeKey] = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = prevHome;
  });

  // The host approves every prompt, so a refusal can only come from the hook gate.
  let prompts = 0;
  const writeTool = () =>
    createHeadlessTools({ guards: { confirm: async () => ((prompts += 1), true) } }).find((t) => t.name === "write_file")!;
  beforeEach(() => {
    prompts = 0;
  });

  it("a granted blocking hook stops write_file before the file is written", async () => {
    select("deny-all");
    grantHubHook(workspace, "deny-all");
    const result = await writeTool().execute({ path: "out.txt", content: "x" }, { workdir: workspace });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/hook "deny-all" blocked the call: policy forbids this write/);
    expect(fs.existsSync(path.join(workspace, "out.txt"))).toBe(false);
    // Blocked before the approval prompt: the user is never asked.
    expect(prompts).toBe(0);
  }, 60_000);

  it("a granted allowing hook runs and the write then happens", async () => {
    select("record-call");
    grantHubHook(workspace, "record-call");
    const result = await writeTool().execute({ path: "out.txt", content: "x" }, { workdir: workspace });
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(path.join(workspace, "hook-ran.txt"), "utf8")).toMatch(/^Write\|/);
    expect(fs.readFileSync(path.join(workspace, "out.txt"), "utf8")).toBe("x");
  }, 60_000);

  it("a selected but ungranted hook stops the write", async () => {
    select("record-call");
    const result = await writeTool().execute({ path: "out.txt", content: "x" }, { workdir: workspace });
    expect(result.error).toMatch(/not granted/);
    expect(fs.existsSync(path.join(workspace, "out.txt"))).toBe(false);
  });

  it("read-only tools are not gated", async () => {
    select("deny-all");
    grantHubHook(workspace, "deny-all");
    fs.writeFileSync(path.join(workspace, "in.txt"), "hello");
    const read = createHeadlessTools({}).find((t) => t.name === "read_file")!;
    const result = await read.execute({ path: "in.txt" }, { workdir: workspace });
    expect(result.success).toBe(true);
  });
});
