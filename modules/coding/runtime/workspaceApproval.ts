// ---------------------------------------------------------------------------
// v2.17.0 T099: approval host for evaluation runs in a throwaway workspace.
//
// Since v2.17.0 (headlessGuards.ts) a headless host without an approval
// callback refuses every CONFIRM-or-above tool. Evaluation harnesses (the
// golden runner, optimizer rollouts and the fine-tuning gate) run each task in
// a disposable snapshot copy, so they opt in to this narrow approver instead:
// file tools are approved only for paths inside the active workdir, terminal
// commands only when the caller allows them and only with that workdir (or a
// folder inside it) as their working directory, and every other tool stays
// refused. Secret-path and blocked-action screening run before this callback,
// so they still refuse first.
// ---------------------------------------------------------------------------

import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import type { HeadlessConfirmFn } from "./headlessGuards.js";

/** CONFIRM-tier file tools an evaluation workspace may approve. */
const WORKSPACE_FILE_TOOLS = new Set(["write_file", "create_file", "edit_file", "delete_file"]);

function resolveInside(workdir: string, target: string, allowRoot: boolean): boolean {
  let root: string;
  try { root = realpathSync(workdir); } catch { return false; }
  let probe = path.resolve(root, target);
  const suffix: string[] = [];
  // A file that does not exist yet is judged by its nearest existing ancestor.
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    suffix.unshift(path.basename(probe));
    probe = parent;
  }
  let resolved: string;
  try { resolved = path.join(realpathSync(probe), ...suffix); } catch { return false; }
  const relative = path.relative(root, resolved);
  if (relative === "") return allowRoot;
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** True when `target` (relative to `workdir`) stays strictly inside `workdir` after resolving links. */
export function insideWorkdir(workdir: string, target: string): boolean {
  return resolveInside(workdir, target, false);
}

export interface WorkspaceApproval {
  readonly confirm: HeadlessConfirmFn;
  /** Approve calls for `workdir` while `run` is in flight; nothing is approved outside it. */
  during<T>(workdir: string, run: () => Promise<T>): Promise<T>;
}

export interface WorkspaceApprovalOptions {
  /** Approve `run_terminal` when its working directory is the active workdir or inside it. */
  readonly terminal?: boolean;
}

export function createWorkspaceApproval(options: WorkspaceApprovalOptions = {}): WorkspaceApproval {
  let active: { readonly workdir: string } | undefined;
  return {
    async confirm(toolName, _summary, _detail, args) {
      if (active === undefined) return false;
      if (WORKSPACE_FILE_TOOLS.has(toolName)) {
        const target = args?.["path"];
        return typeof target === "string" && target.length > 0 && insideWorkdir(active.workdir, target);
      }
      if (toolName === "run_terminal" && options.terminal === true) {
        const cwd = args?.["cwd"];
        if (cwd === undefined) return true;
        return typeof cwd === "string" && cwd.length > 0 && resolveInside(active.workdir, cwd, true);
      }
      return false;
    },
    async during(dir, run) {
      // A timed-out task's agent can end after the next task started; it must
      // clear only its own registration, never the running task's.
      const own = { workdir: dir };
      active = own;
      try { return await run(); } finally { if (active === own) active = undefined; }
    },
  };
}
