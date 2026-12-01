import {
  createWorkspaceApproval,
  insideWorkdir,
  type WorkspaceApproval,
} from "../../../../modules/coding/runtime/workspaceApproval.js";

/** True when `target` (relative to `workdir`) stays inside `workdir` after resolving links. */
export { insideWorkdir };

/**
 * Approval host for the fine-tuning golden gate. Each task runs in a throwaway
 * snapshot folder; file edits there are approved, nothing outside it, and no
 * terminal, network or other tool. Secret-path and blocked-action screening
 * still run before this callback is reached. v2.17.0 T099: the check is shared
 * with the golden runner and optimizer rollouts in
 * modules/coding/runtime/workspaceApproval.ts; the gate keeps terminal off.
 */
export function createWorkspaceFileApproval(): WorkspaceApproval {
  return createWorkspaceApproval({ terminal: false });
}
