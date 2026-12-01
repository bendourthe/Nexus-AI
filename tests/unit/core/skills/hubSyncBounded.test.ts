/**
 * v2.17.0 T040 -- the Hub fetch helpers are time-bounded and do not block.
 * A hung child is ended (with its tree) at the bound; a failing child reports
 * its own last stderr line.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { runBounded, tarCommand } from "../../../../core/skills/NexusHubSyncer.js";

describe("tarCommand", () => {
  it("uses plain tar off Windows", () => {
    expect(tarCommand("linux", {})).toBe("tar");
  });

  it("uses the System32 bsdtar on Windows when it exists, else falls back to tar", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-tar-"));
    try {
      expect(tarCommand("win32", { SystemRoot: root })).toBe("tar");
      fs.mkdirSync(path.join(root, "System32"));
      fs.writeFileSync(path.join(root, "System32", "tar.exe"), "");
      expect(tarCommand("win32", { SystemRoot: root })).toBe(path.join(root, "System32", "tar.exe"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function alive(pid: number): boolean {
  if (process.platform === "win32") {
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

describe("runBounded", () => {
  it("ends a hung process at the time bound and rejects with the label", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bounded-"));
    const pidFile = path.join(dir, "pid");
    try {
      const script = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
      const started = Date.now();
      await expect(runBounded(process.execPath, ["-e", script], 1500, "hung step")).rejects.toThrow(
        /^hung step timed out after 1500 ms$/,
      );
      expect(Date.now() - started).toBeLessThan(10_000);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      for (let i = 0; i < 25 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 200));
      expect(alive(pid)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a failing command with its exit code and last stderr line", async () => {
    await expect(
      runBounded(process.execPath, ["-e", "process.stderr.write('fatal: Remote branch v0 not found\\n'); process.exit(128)"], 10_000, "git clone"),
    ).rejects.toThrow(/^git clone failed \(exit 128\): fatal: Remote branch v0 not found$/);
  });

  it("does not block the event loop while the child runs", async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    await runBounded(process.execPath, ["-e", "setTimeout(() => {}, 400)"], 10_000, "sleep");
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
  });
});
