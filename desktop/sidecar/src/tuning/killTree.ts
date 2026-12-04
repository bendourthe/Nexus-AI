import { spawnSync, type ChildProcess } from "node:child_process";

// POSIX cancellation targets the process group created at spawn time.
export const tuningWorkerProcessOptions = { detached: process.platform !== "win32" } as const;

/**
 * End a tuning worker and everything it started. On Windows a uv venv
 * `python.exe` is a launcher whose child is the real interpreter, so
 * `child.kill()` alone leaves the GPU process running.
 */
export function killTree(child: Pick<ChildProcess, "pid" | "kill">, platform: NodeJS.Platform = process.platform): void {
  if (child.pid === undefined) {
    child.kill();
    return;
  }
  if (platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    child.kill();
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
