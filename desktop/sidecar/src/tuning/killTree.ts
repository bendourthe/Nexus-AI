import { spawnSync, type ChildProcess } from "node:child_process";

/**
 * End a tuning worker and everything it started. On Windows a uv venv
 * `python.exe` is a launcher whose child is the real interpreter, so
 * `child.kill()` alone leaves the GPU process running.
 */
export function killTree(child: Pick<ChildProcess, "pid" | "kill">, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32" && child.pid !== undefined) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
  }
  child.kill();
}
