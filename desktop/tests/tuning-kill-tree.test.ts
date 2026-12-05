import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { killTree, tuningWorkerProcessOptions } from "../sidecar/src/tuning/killTree";

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe("tuning worker kill", () => {
  it("signals the whole POSIX process group", () => {
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const rootKill = vi.fn(() => true);
    try {
      killTree({ pid: 4242, kill: rootKill }, "linux");
      expect(signal).toHaveBeenCalledWith(-4242, "SIGTERM");
      expect(rootKill).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
    }
  });

  it("ends the worker's own children, like a venv launcher's real interpreter", async () => {
    // Parent prints its grandchild's pid, then both idle until killed.
    const script = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});console.log(c.pid);setInterval(()=>{},1000);";
    const parent = spawn(process.execPath, ["-e", script], { ...tuningWorkerProcessOptions, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const grandchild = await new Promise<number>((resolve) => parent.stdout.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim()))));
    expect(running(grandchild)).toBe(true);
    const closed = new Promise<void>((resolve) => parent.once("close", () => resolve()));
    killTree(parent);
    await closed;
    await expect.poll(() => running(grandchild), { timeout: 5000 }).toBe(false);
  });
});
