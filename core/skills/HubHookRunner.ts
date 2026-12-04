/**
 * v2.17.0 T041 (DF-59) -- run the Nexus-Hub hooks a workspace selected and the
 * user granted, as guarded processes, before a coding tool call executes.
 *
 * Three separate inputs decide whether a hook runs:
 *  1. Selection -- the workspace lists hook names in `.nexus/hooks.json`
 *     (`{ "preToolUse": ["git-guardrails"] }`). Selection alone runs nothing:
 *     a cloned repository can select, but it cannot grant.
 *  2. Grant -- `~/.nexus/hub-hook-grants.json`, written only by an explicit
 *     user action (`nexus hooks grant`). A grant binds the workspace, the hook
 *     file, its exact SHA-256, the interpreter and the arguments.
 *  3. Catalog -- the hook file must be an executable hook (`.ps1`, `.sh`,
 *     `.py`, not a `_`-prefixed helper or an instruction resource) that is a
 *     regular file directly inside the synced catalog's `hooks/` folder.
 *
 * A selected hook that is unknown, not granted, changed since the grant, a
 * link, outside the hooks folder or not an executable hook is refused before
 * any process starts, and the tool call is blocked (fail closed). A granted
 * hook runs with the workspace as working directory, an allowlisted
 * environment (no tokens or keys), the tool event on stdin, a time bound, an
 * output cap and cancellation; timeout, cancellation or overflow ends the
 * whole process tree. Exit 0 allows, exit 2 (or a JSON block/deny decision)
 * blocks with the hook's reason, and any other failure blocks.
 *
 * vscode-free so the desktop sidecar and the VS Code extension share it.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { catalogRoot as defaultCatalogRoot, nexusHome } from "../storage/paths.js";

export const HUB_HOOK_SELECTION_FILE = path.join(".nexus", "hooks.json");
export const HUB_HOOK_GRANTS_FILE = "hub-hook-grants.json";
export const HUB_HOOK_TIMEOUT_MS = 10_000;
export const HUB_HOOK_MAX_OUTPUT_BYTES = 64 * 1024;

const HOOK_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Side-effecting tools the gate runs for. Read-only tools are not gated, so a
 * hook process never delays a read, list or search.
 */
export const HUB_HOOK_GATED_TOOLS: ReadonlySet<string> = new Set([
  "run_terminal", "write_file", "create_file", "edit_file", "delete_file",
]);

/** Environment variables a hook may see; everything else is removed. */
const ENV_ALLOWLIST = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL", "TERM",
] as const;

export interface HubHookGrant {
  readonly workspace: string;
  readonly hook: string;
  readonly file: string;
  readonly sha256: string;
  readonly interpreter: string;
  readonly args: readonly string[];
  readonly grantedAt: string;
}

export interface HubHookEvent {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

export interface HubHookOutcome {
  readonly hook: string;
  readonly decision: "allow" | "block";
  readonly reason?: string;
  readonly exitCode?: number | null;
  readonly elapsedMs?: number;
}

export interface HubHookOptions {
  readonly catalogDir?: string;
  readonly grantsFile?: string;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function grantsPath(opts: HubHookOptions): string {
  return opts.grantsFile ?? path.join(nexusHome(), HUB_HOOK_GRANTS_FILE);
}

function hooksDir(opts: HubHookOptions): string {
  return path.join(opts.catalogDir ?? defaultCatalogRoot(), "hooks");
}

/** Read the hook names a workspace selected; null when it selected none. */
export function readHookSelection(workspace: string): string[] | null {
  const file = path.join(workspace, HUB_HOOK_SELECTION_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${file} cannot be read: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const list = (parsed as { preToolUse?: unknown }).preToolUse;
  if (list === undefined) return null;
  if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) {
    throw new Error(`${file}: "preToolUse" must be a list of hook names`);
  }
  return list as string[];
}

function readGrants(opts: HubHookOptions): HubHookGrant[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(grantsPath(opts), "utf8")) as { grants?: unknown };
    return Array.isArray(parsed.grants) ? (parsed.grants as HubHookGrant[]) : [];
  } catch {
    return [];
  }
}

function interpreterFor(file: string, platform: NodeJS.Platform): { interpreter: string; args: string[] } {
  if (file.endsWith(".ps1")) {
    return {
      interpreter: platform === "win32" ? "powershell.exe" : "pwsh",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"],
    };
  }
  if (file.endsWith(".py")) return { interpreter: platform === "win32" ? "python" : "python3", args: [] };
  return { interpreter: "bash", args: [] };
}

/**
 * Resolve a hook name to its executable file for this platform, refusing
 * anything that is not a regular executable hook directly in `hooks/`.
 */
export function resolveHookFile(name: string, opts: HubHookOptions = {}): string {
  if (!HOOK_NAME.test(name)) throw new Error(`"${name}" is not a hook name`);
  const dir = hooksDir(opts);
  const platform = opts.platform ?? process.platform;
  const order = platform === "win32" ? [".ps1", ".py", ".sh"] : [".sh", ".py", ".ps1"];
  for (const ext of order) {
    const file = path.join(dir, `${name}${ext}`);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`hook "${name}" is a link or not a regular file`);
    const real = fs.realpathSync(file);
    if (path.dirname(real) !== fs.realpathSync(dir)) throw new Error(`hook "${name}" is outside the catalog hooks folder`);
    return real;
  }
  throw new Error(`hook "${name}" is not in the catalog (${dir})`);
}

/** Explicit user action: grant a hook for one workspace, bound to its current bytes. */
export function grantHubHook(workspace: string, name: string, opts: HubHookOptions = {}): HubHookGrant {
  const root = fs.realpathSync(workspace);
  const file = resolveHookFile(name, opts);
  const { interpreter, args } = interpreterFor(file, opts.platform ?? process.platform);
  const grant: HubHookGrant = {
    workspace: root,
    hook: name,
    file,
    sha256: sha256(fs.readFileSync(file)),
    interpreter,
    args,
    grantedAt: new Date().toISOString(),
  };
  const grants = readGrants(opts).filter((g) => !(g.workspace === root && g.hook === name));
  grants.push(grant);
  const target = grantsPath(opts);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ grants }, null, 2));
  fs.renameSync(tmp, target);
  return grant;
}

/** Remove a grant. Returns true when one was removed. */
export function revokeHubHook(workspace: string, name: string, opts: HubHookOptions = {}): boolean {
  const root = fs.realpathSync(workspace);
  const before = readGrants(opts);
  const after = before.filter((g) => !(g.workspace === root && g.hook === name));
  if (after.length === before.length) return false;
  fs.writeFileSync(grantsPath(opts), JSON.stringify({ grants: after }, null, 2));
  return true;
}

function clampedEnv(workspace: string, hook: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env["CLAUDE_PROJECT_DIR"] = workspace;
  env["NEXUS_HOOK_EVENT"] = "PreToolUse";
  env["NEXUS_HOOK_NAME"] = hook;
  return env;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** Claude-Code-compatible tool event, plus the product's own names. */
function hookPayload(event: HubHookEvent, workspace: string): string {
  const a = event.args;
  const map: Record<string, { name: string; input: Record<string, unknown> }> = {
    run_terminal: { name: "Bash", input: { command: a["command"], description: a["description"] ?? "" } },
    write_file: { name: "Write", input: { file_path: a["path"], content: a["content"] } },
    create_file: { name: "Write", input: { file_path: a["path"], content: a["content"] } },
    edit_file: { name: "Edit", input: { file_path: a["path"], old_string: a["old_string"], new_string: a["new_string"] } },
    delete_file: { name: "Bash", input: { command: `rm ${String(a["path"] ?? "")}`, description: "Delete a file" } },
    read_file: { name: "Read", input: { file_path: a["path"] } },
  };
  const mapped = map[event.toolName] ?? { name: event.toolName, input: a };
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: mapped.name,
    tool_input: { ...a, ...mapped.input },
    nexus_tool_name: event.toolName,
    cwd: workspace,
  });
}

function decisionFromStdout(stdout: string): string | null {
  const text = stdout.trim();
  if (!text.startsWith("{")) return null;
  try {
    const doc = JSON.parse(text) as {
      decision?: string;
      reason?: string;
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    if (doc.decision === "block") return doc.reason ?? "blocked";
    if (doc.hookSpecificOutput?.permissionDecision === "deny") {
      return doc.hookSpecificOutput.permissionDecisionReason ?? "denied";
    }
  } catch {
    // Plain text output is not a decision.
  }
  return null;
}

/** Run one granted hook. Never throws; every failure is a block. */
export function runGrantedHook(
  grant: HubHookGrant,
  event: HubHookEvent,
  opts: HubHookOptions = {},
): Promise<HubHookOutcome> {
  const timeoutMs = opts.timeoutMs ?? HUB_HOOK_TIMEOUT_MS;
  const cap = opts.maxOutputBytes ?? HUB_HOOK_MAX_OUTPUT_BYTES;
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: Omit<HubHookOutcome, "hook" | "elapsedMs">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ hook: grant.hook, elapsedMs: Date.now() - started, ...outcome });
    };
    // Re-check the bytes immediately before launch: the grant covers these
    // exact bytes only.
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(grant.file);
    } catch (err) {
      resolve({ hook: grant.hook, decision: "block", reason: `hook "${grant.hook}" cannot be read: ${(err as Error).message}` });
      return;
    }
    if (sha256(bytes) !== grant.sha256) {
      resolve({ hook: grant.hook, decision: "block", reason: `hook "${grant.hook}" changed since it was granted; grant it again after review` });
      return;
    }
    if (opts.signal?.aborted) {
      resolve({ hook: grant.hook, decision: "block", reason: `hook "${grant.hook}" was cancelled` });
      return;
    }
    const child = spawn(grant.interpreter, [...grant.args, grant.file], {
      cwd: grant.workspace,
      env: clampedEnv(grant.workspace, grant.hook),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let size = 0;
    const onData = (which: "out" | "err") => (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap * 2) {
        killTree(child.pid);
        finish({ decision: "block", reason: `hook "${grant.hook}" produced more than ${cap * 2} bytes of output` });
        return;
      }
      if (which === "out") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", onData("out"));
    child.stderr.on("data", onData("err"));
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ decision: "block", reason: `hook "${grant.hook}" timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    const onAbort = (): void => {
      killTree(child.pid);
      finish({ decision: "block", reason: `hook "${grant.hook}" was cancelled` });
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => finish({ decision: "block", reason: `hook "${grant.hook}" could not start: ${err.message}` }));
    child.on("close", (code) => {
      const lastErr = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 500);
      if (code === 2) {
        finish({ decision: "block", exitCode: code, reason: `hook "${grant.hook}" blocked the call: ${lastErr || "no reason given"}` });
        return;
      }
      if (code !== 0) {
        finish({ decision: "block", exitCode: code, reason: `hook "${grant.hook}" failed (exit ${code}): ${lastErr || "no output"}` });
        return;
      }
      const jsonBlock = decisionFromStdout(stdout);
      if (jsonBlock) {
        finish({ decision: "block", exitCode: code, reason: `hook "${grant.hook}" blocked the call: ${jsonBlock}` });
        return;
      }
      finish({ decision: "allow", exitCode: code });
    });
    child.stdin.on("error", () => {
      // A hook that exits without reading stdin closes the pipe early.
    });
    child.stdin.end(hookPayload(event, grant.workspace));
  });
}

/**
 * PreToolUse gate shared by both channels. Returns null to allow the call, or
 * the refusal text. Costs one missing-file check when the workspace selected
 * no hooks.
 */
export async function hubHookRefusal(
  workspace: string,
  event: HubHookEvent,
  opts: HubHookOptions = {},
): Promise<string | null> {
  let selection: string[] | null;
  try {
    selection = readHookSelection(workspace);
  } catch (err) {
    return `Hub hook selection refused: ${(err as Error).message}`;
  }
  if (!selection || selection.length === 0) return null;
  let root: string;
  try {
    root = fs.realpathSync(workspace);
  } catch {
    return `Hub hooks refused: workspace ${workspace} is missing`;
  }
  const grants = readGrants(opts);
  for (const name of selection) {
    let file: string;
    try {
      file = resolveHookFile(name, opts);
    } catch (err) {
      return `Hub hook refused: ${(err as Error).message}`;
    }
    const grant = grants.find((g) => g.workspace === root && g.hook === name);
    if (!grant) return `Hub hook "${name}" is selected by this workspace but not granted; run: nexus hooks grant ${name} --workspace "${root}"`;
    if (grant.file !== file) return `Hub hook "${name}" now resolves to a different file than the one granted; grant it again after review`;
    const expected = interpreterFor(file, opts.platform ?? process.platform);
    if (grant.interpreter !== expected.interpreter || JSON.stringify(grant.args) !== JSON.stringify(expected.args)) {
      return `Hub hook "${name}" grant has an unexpected interpreter or arguments; grant it again`;
    }
    const outcome = await runGrantedHook(grant, event, opts);
    if (outcome.decision === "block") return outcome.reason ?? `hook "${name}" blocked the call`;
  }
  return null;
}
