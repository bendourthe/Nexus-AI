/**
 * v2.17.0 T007 (DF-12, DF-113) -- honest multi-root sandbox status.
 *
 * 1. The tool layer allows both selected roots and refuses everything outside
 *    them (real files, real headless tools).
 * 2. On Windows the sandbox reports "partial" with filesystem and network named
 *    as unenforced, never "confined".
 * 3. A real sandboxed spawn on this Windows host shows why: the OS does not stop
 *    a write outside the roots or a socket connection. Representative coding
 *    CLIs run inside the backend.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createHeadlessTools, type HeadlessTool } from "../../../modules/coding/runtime/headlessTools.js";
import { probeWindowsJob } from "../../../modules/coding/sandbox/backends/windowsJob.js";
import { deriveDefaultPolicy } from "../../../modules/coding/sandbox/policy.js";
import { inferSandboxMode, reportFromCapability } from "../../../modules/coding/sandbox/report.js";
import { describeSandbox, spawnSandboxed } from "../../../modules/coding/sandbox/spawnSandboxed.js";
import { WINDOWS_ENFORCEMENT_MATRIX } from "../../../modules/coding/sandbox/windowsMatrix.js";

const isWindows = process.platform === "win32";

function runSandboxed(command: string, cwd: string, roots: string[]): Promise<{ code: number | null; stdout: string; stderr: string; mode: string; summary: string }> {
  return new Promise((resolve) => {
    const { child, report } = spawnSandboxed({
      command,
      cwd,
      env: process.env,
      enabled: true,
      policy: deriveDefaultPolicy(cwd, { extraWritableRoots: roots.filter((root) => root !== cwd) }),
      log: { warn: () => undefined, info: () => undefined },
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ code, stdout, stderr, mode: report.mode, summary: report.summary }));
  });
}

describe("multi-root sandbox honesty (T007)", () => {
  let base: string;
  let rootA: string;
  let rootB: string;
  let outside: string;
  let sibling: string;
  let tools: Record<string, HeadlessTool>;
  const ctx = () => ({ workdir: rootA, workspaceRoots: [rootA, rootB] });

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-multiroot-")));
    rootA = path.join(base, "proj");
    rootB = path.join(base, "lib");
    outside = path.join(base, "outside");
    sibling = path.join(base, "proj-evil");
    for (const dir of [rootA, rootB, outside, sibling]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(rootA, "a.txt"), "in A");
    fs.writeFileSync(path.join(rootB, "b.txt"), "in B");
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside");
    fs.writeFileSync(path.join(sibling, "x.txt"), "sibling");
    tools = Object.fromEntries(createHeadlessTools({ guards: { confirm: async () => true } }).map((t) => [t.name, t]));
  });

  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("tool layer reads and writes in both selected roots", async () => {
    expect((await tools["read_file"]!.execute({ path: "a.txt" }, ctx())).output).toContain("in A");
    expect((await tools["read_file"]!.execute({ path: path.join(rootB, "b.txt") }, ctx())).output).toContain("in B");
    expect((await tools["write_file"]!.execute({ path: path.join(rootB, "new.txt"), content: "ok" }, ctx())).success).toBe(true);
    expect(fs.readFileSync(path.join(rootB, "new.txt"), "utf8")).toBe("ok");
    expect((await tools["list_directory"]!.execute({ path: rootB }, ctx())).success).toBe(true);
  });

  it.each([
    ["absolute outside path", () => path.join(outside, "secret.txt")],
    ["parent traversal", () => path.join("..", "outside", "secret.txt")],
    ["sibling with a shared prefix", () => path.join(sibling, "x.txt")],
    ["traversal out of the second root", () => path.join(rootB, "..", "outside", "secret.txt")],
  ])("tool layer refuses %s for read and write", async (_label, target) => {
    const read = await tools["read_file"]!.execute({ path: target() }, ctx());
    expect(read.success).toBe(false);
    expect(read.error).toMatch(/outside the selected workspace roots/);
    const write = await tools["write_file"]!.execute({ path: target(), content: "leak" }, ctx());
    expect(write.success).toBe(false);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("outside");
  });

  it.runIf(isWindows)("tool layer refuses a junction inside a root that points outside", async () => {
    fs.symlinkSync(outside, path.join(rootA, "link"), "junction");
    const read = await tools["read_file"]!.execute({ path: path.join("link", "secret.txt") }, ctx());
    expect(read.success).toBe(false);
    expect(read.error).toMatch(/outside the selected workspace roots/);
  });

  it("reports confined only when filesystem and network are both enforced", () => {
    const cap = { platform: "win32" as const, backendId: "x", available: true, detail: "d", unenforced: [] };
    expect(inferSandboxMode(true, { ...cap, enforced: ["process-limits", "restricted-token"] })).toBe("partial");
    expect(inferSandboxMode(true, { ...cap, enforced: ["filesystem", "process-limits"] })).toBe("partial");
    expect(inferSandboxMode(true, { ...cap, enforced: ["filesystem", "network"] })).toBe("confined");
    const rows = Object.fromEntries(WINDOWS_ENFORCEMENT_MATRIX.map((row) => [row.dimension, row.enforced]));
    expect(rows).toMatchObject({ filesystem: false, network: false });
  });

  it.runIf(isWindows)("the Windows backend on this host reports a loud partial status", () => {
    const capability = probeWindowsJob("win32");
    expect(capability.available).toBe(true);
    const report = reportFromCapability(true, capability);
    expect(report.mode).toBe("partial");
    expect(report.summary).toMatch(/^OS process sandbox: partial \(windows-job; unenforced: .*filesystem.*network/);
    expect(describeSandbox({ enabled: true }).mode).toBe("partial");
    expect(describeSandbox({ enabled: false }).summary).toContain("unconfined");
  });

  it.runIf(isWindows)("a real sandboxed spawn is not kernel-confined: outside write and local socket both succeed", async () => {
    const leak = path.join(outside, "leak.txt");
    const write = await runSandboxed(`echo leak> "${leak}"`, rootA, [rootA, rootB]);
    expect(write.mode).toBe("partial");
    expect(write.code).toBe(0);
    expect(fs.existsSync(leak)).toBe(true);

    const connections: string[] = [];
    const server = net.createServer((socket) => {
      connections.push(String(socket.remoteAddress));
      socket.on("error", () => undefined); // the child may reset the socket as it exits
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const connect = await runSandboxed(
        `node -e "require('net').connect(${port},'127.0.0.1',function(){this.end();process.exit(0)}).on('error',function(){process.exit(3)})"`,
        rootA,
        [rootA, rootB],
      );
      expect(connect.mode).toBe("partial");
      expect(connect.code).toBe(0);
      expect(connections.length).toBe(1);
    } finally {
      server.close();
    }
  }, 60_000);

  it.runIf(isWindows)("representative coding CLIs run inside the Windows backend", async () => {
    for (const cli of ["git --version", "node --version"]) {
      const direct = spawnSync(cli, { shell: true, windowsHide: true, encoding: "utf8" });
      if (direct.status !== 0) continue; // not installed on this host; nothing to compare
      const result = await runSandboxed(cli, rootA, [rootA, rootB]);
      expect(result.code, `${cli}: ${result.stderr}`).toBe(0);
      expect(result.stdout.trim()).toBe(direct.stdout.trim());
    }
  }, 60_000);
});
