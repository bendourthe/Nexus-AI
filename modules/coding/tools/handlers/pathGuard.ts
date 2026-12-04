import * as vscode from "vscode";
import { resolveInsideRoots } from "../../../../core/storage/pathBoundary.js";

export function workspaceRoot(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error("No workspace folder is open.");
  }
  return folders[0]!.uri.fsPath;
}

/**
 * Resolve a path (absolute or workspace-relative) and assert it is inside the
 * given root (default: the current workspace root). Symlinks are followed via
 * realpathSync; for paths that do not exist on disk yet (e.g.
 * write_file/create_file targets), the deepest existing ancestor is realpath'd
 * and the missing tail is appended, so a symlink in the parent chain still
 * resolves through realpath. This closes the symlink leg of Attack Path A.
 *
 * v1.4.0 Phase 6 (A10): the optional `root` override lets a worktree-isolated
 * sub-agent re-base resolution onto its dedicated worktree directory instead of
 * the shared workspace root. The boundary check is unchanged -- the resolved
 * path must still live inside the supplied root -- so passing a worktree root
 * confines the sub-agent to that worktree rather than weakening the guard.
 */
export function resolveInsideWorkspace(userPath: string, root: string = workspaceRoot()): string {
  return resolveInsideWorkspaceRoots(userPath, [root], root);
}

export function resolveInsideWorkspaceRoots(
  userPath: string,
  roots: readonly string[],
  primaryRoot: string = roots[0] ?? workspaceRoot(),
): string {
  return resolveInsideRoots(userPath, roots, primaryRoot);
}

export function resolveWorkspacePathPair(
  sourcePath: string,
  destinationPath: string,
  roots: readonly string[],
  primaryRoot: string = roots[0] ?? workspaceRoot(),
): readonly [string, string] {
  return Object.freeze([
    resolveInsideWorkspaceRoots(sourcePath, roots, primaryRoot),
    resolveInsideWorkspaceRoots(destinationPath, roots, primaryRoot),
  ]);
}
