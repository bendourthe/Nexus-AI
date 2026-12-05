import * as fs from "node:fs";
import * as path from "node:path";

/** Shared filesystem boundary for explicit-root callers, without an editor dependency. */
export function resolveInsideRoots(userPath: string, roots: readonly string[], primaryRoot: string = roots[0] ?? ""): string {
  if (roots.length === 0 || !primaryRoot) throw new Error("At least one workspace root is required.");
  const rootReals = roots.map(safeRealpath);
  const primaryReal = safeRealpath(primaryRoot);
  const absolute = path.isAbsolute(userPath) ? userPath : path.resolve(primaryReal, userPath);
  const real = realpathThroughExistingAncestor(absolute);
  if (!rootReals.some(root => isInside(root, real))) throw new Error(`Path "${userPath}" resolves outside the workspace's selected roots.`);
  return real;
}

function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(normalizedRoot + path.sep);
}

function safeRealpath(value: string): string {
  try { return fs.realpathSync(value); }
  catch { return path.resolve(value); }
}

function realpathThroughExistingAncestor(absolute: string): string {
  const normalized = path.resolve(absolute);
  try { return fs.realpathSync(normalized); }
  catch { /* Resolve the deepest existing ancestor below. */ }
  const segments: string[] = [];
  let current = normalized;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) return normalized;
    segments.unshift(path.basename(current));
    current = parent;
    try { return path.join(fs.realpathSync(current), ...segments); }
    catch { /* Keep walking through nonexistent parents. */ }
  }
}
