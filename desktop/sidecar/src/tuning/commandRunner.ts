import { spawn } from "node:child_process";
import type { CommandRunner } from "../../../../core/tuning/provisioner.js";

/** Commands are constructed by the existing pinned provisioner, never a shell. */
export const runTuningCommand: CommandRunner = async (argv) => {
  const executable = argv[0];
  if (!executable) return { returncode: 1, stdout: "", stderr: "tuning-command-missing" };
  return new Promise((resolve) => {
    const child = spawn(executable, [...argv.slice(1)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (data: Buffer) => { stdout = (stdout + data.toString("utf8")).slice(-8192); });
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString("utf8")).slice(-8192); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 15 * 60 * 1000);
    child.once("error", (error) => { clearTimeout(timer); resolve({ returncode: 1, stdout, stderr: error.message }); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ returncode: code ?? 1, stdout, stderr: timedOut ? "tuning-command-timeout" : stderr }); });
  });
};
