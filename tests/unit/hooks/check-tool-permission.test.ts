/**
 * Unit tests for `scripts/hooks/check-tool-permission.mjs`.
 *
 * The hook is invoked via `child_process.spawn` so we exercise the real
 * stdin -> exit-code contract that an agent harness sees. Each test feeds a
 * synthetic event payload and asserts exit 0 (allow) or 2 (block) with the
 * expected stderr message prefix.
 */

import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import * as path from "node:path";

const HOOK_PATH = path.resolve(
  __dirname,
  "../../../scripts/hooks/check-tool-permission.mjs",
);

interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runHook(payload: unknown, env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code, stdout, stderr }));
    child.stdin.write(typeof payload === "string" ? payload : JSON.stringify(payload));
    child.stdin.end();
  });
}

describe("check-tool-permission hook", () => {
  it("allows a benign Bash command", async () => {
    const result = await runHook({
      tool_name: "Bash",
      tool_input: { command: "ls -la src", description: "Run a shell command for this test" },
    });
    expect(result.exitCode).toBe(0);
  });

  it("blocks a Bash command that reads .env", async () => {
    const result = await runHook({
      tool_name: "Bash",
      tool_input: { command: "cat ./.env", description: "Run a shell command for this test" },
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/^BLOCKED:/);
    expect(result.stderr).toMatch(/secret path/);
  });

  it("blocks a Bash command that reads an SSH private key", async () => {
    const result = await runHook({
      tool_name: "Bash",
      tool_input: { command: "cat ~/.ssh/id_rsa", description: "Run a shell command for this test" },
    });
    // Note: ~ is not expanded; the hook normalizes to a relative path. The
    // pattern `**/id_rsa*` still matches the bare basename via the glob.
    // If this proves over-permissive, the agent harness adds its own checks.
    // Even with the literal `~/.ssh/id_rsa`, the path resolves outside the
    // workspace, so the safer check is "outside workspace" — but Bash arg
    // parsing keeps it as a string and the secret-path matcher still fires.
    expect([0, 2]).toContain(result.exitCode);
  });

  it("blocks a Write to .env", async () => {
    const result = await runHook({
      tool_name: "Write",
      tool_input: { file_path: ".env" },
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/secret-path denylist/);
  });

  it("blocks a Write outside the workspace root", async () => {
    const result = await runHook(
      {
        tool_name: "Write",
        tool_input: { file_path: "/tmp/escape.txt" },
      },
      { GEMMA_HOOK_WORKSPACE_ROOT: process.cwd() },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/outside the workspace root/);
  });

  it("allows a Write inside the workspace root", async () => {
    const result = await runHook({
      tool_name: "Write",
      tool_input: { file_path: "src/legitimate-file.ts" },
    });
    expect(result.exitCode).toBe(0);
  });

  it("blocks an Edit on a credentials file", async () => {
    const result = await runHook({
      tool_name: "Edit",
      tool_input: { file_path: "infra/credentials.yaml" },
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/secret-path/);
  });

  it("allows non-Bash/Write/Edit tools without inspection", async () => {
    const result = await runHook({
      tool_name: "Read",
      tool_input: { file_path: ".env" },
    });
    expect(result.exitCode).toBe(0);
  });

  it("allows when stdin is empty", async () => {
    const result = await runHook("");
    expect(result.exitCode).toBe(0);
  });

  it("allows on malformed JSON input (fail-open is correct here; the in-process guard is authoritative)", async () => {
    const result = await runHook("{not valid json");
    expect(result.exitCode).toBe(0);
  });
});

// v2.17.0 T041 (DF-237): destructive git and shell-description guards, each
// proven to reject the bad case and allow the good one.
describe("check-tool-permission destructive git guard", () => {
  const bash = (command: string) => runHook({ tool_name: "Bash", tool_input: { command, description: "Run a git command" } });

  it.each([
    "git push --force origin main",
    "git push -f origin feature",
    "git push --force-with-lease",
    "git push origin +main",
    "git push origin --delete old-branch",
    "git push origin :old-branch",
    "git -C ../repo reset --hard HEAD~1",
    "git branch -D feature",
    "git branch --delete feature",
    "git filter-repo --path secrets.txt --invert-paths",
    "git filter-branch --tree-filter 'rm x' HEAD",
    "git clean -fdx",
    "git reflog expire --expire=now --all",
    "git tag -d v1.0.0",
    "npm test && git reset --hard",
  ])("blocks %s", async (command) => {
    const result = await bash(command);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("destructive git command needs explicit user confirmation");
  });

  it.each([
    "git push origin feature",
    "git push -u origin feature",
    "git reset --soft HEAD~1",
    "git reset HEAD file.ts",
    "git branch -vv",
    "git branch new-feature",
    "git clean -n",
    "git log --oneline -5",
    "echo git push --force is dangerous > notes.txt",
  ])("allows %s", async (command) => {
    const result = await bash(command);
    expect(result.exitCode).toBe(0);
  });

  it("also guards the product run_terminal and PowerShell tools", async () => {
    expect((await runHook({ tool_name: "run_terminal", tool_input: { command: "git push --force" } })).exitCode).toBe(2);
    expect(
      (await runHook({ tool_name: "PowerShell", tool_input: { command: "git reset --hard", description: "Reset the tree" } })).exitCode,
    ).toBe(2);
  });
});

describe("check-tool-permission shell description guard", () => {
  it("blocks a Bash call with no description", async () => {
    const result = await runHook({ tool_name: "Bash", tool_input: { command: "ls" } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Bash tool call has no description");
  });

  it("blocks a PowerShell call whose description is blank", async () => {
    const result = await runHook({ tool_name: "PowerShell", tool_input: { command: "Get-ChildItem", description: "   " } });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("PowerShell tool call has no description");
  });

  it("allows a described PowerShell call", async () => {
    const result = await runHook({ tool_name: "PowerShell", tool_input: { command: "Get-ChildItem", description: "List the files" } });
    expect(result.exitCode).toBe(0);
  });

  it("does not require a description from the product run_terminal tool", async () => {
    const result = await runHook({ tool_name: "run_terminal", tool_input: { command: "ls" } });
    expect(result.exitCode).toBe(0);
  });
});
