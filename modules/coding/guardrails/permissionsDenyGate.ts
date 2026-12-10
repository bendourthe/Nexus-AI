// v2.17.0 T006 (WN-24) -- one `.nexus/permissions.deny` gate for every channel.
//
// The VS Code registry, the default headless tools (CLI, optimizer, golden
// driver), the desktop sidecar and sub-agent child registries all call this
// module, so a rule denies the same call everywhere. The deny file is re-read
// from every current project root on each call, so edits and root changes take
// effect without a restart. An unreadable or malformed file denies the call
// rather than silently disabling the operator's rules.

import { readFile, realpath } from "node:fs/promises";
import * as path from "node:path";

import {
  evaluateDeny,
  findMalformedDenyLine,
  parsePermissionsDeny,
  type DenyList,
  type DenyRule,
} from "../../../core/storage/PermissionsDeny.js";
import {
  detectShellDialect,
  introspectShellCommand,
  normalizeTouchedPath,
  type PathOperation,
} from "./shellIntrospection.js";

/** A deny list plus the root it was read from (null for a list installed directly). */
export interface RootDenyList {
  readonly root: string | null;
  readonly list: DenyList;
}

export type DenyLoadResult =
  | { readonly ok: true; readonly lists: readonly RootDenyList[] }
  | { readonly ok: false; readonly message: string };

export type DenyFileReader = (filePath: string) => Promise<string>;

/** One rule subject derived from a call: the tool name a rule must name, and the text its pattern must match. */
export interface DenySubject {
  readonly tool: string;
  readonly subject: string;
  /** Set when the subject is a path a terminal command touches. */
  readonly touched?: { readonly raw: string; readonly operation: PathOperation };
}

export interface DenyRefusal {
  readonly rule: DenyRule;
  readonly root: string | null;
  readonly subject: DenySubject;
  readonly message: string;
}

const PATH_ARG_KEYS = new Set(["path", "sourcePath", "destinationPath", "cwd", "file", "directory", "dir", "target"]);
const PREFERRED_ARG_KEYS = ["command", "path", "sourcePath", "destinationPath", "url"];
const TOUCHED_TOOL: Readonly<Record<PathOperation, string | null>> = {
  write: "write_file",
  delete: "delete_file",
  read: "read_file",
  cwd: null,
};

/** Read and strictly parse the deny file of every root. Missing files are skipped. */
export async function loadPermissionsDenyForRoots(
  roots: readonly string[],
  reader: DenyFileReader = (filePath) => readFile(filePath, "utf8"),
): Promise<DenyLoadResult> {
  const lists: RootDenyList[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const resolved = path.resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let content: string;
    try {
      content = await reader(path.join(resolved, ".nexus", "permissions.deny"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return {
        ok: false,
        message:
          `could not read .nexus/permissions.deny in root "${resolved}" (${code ?? "unknown error"}). ` +
          `Fix the file's permissions or remove it, then retry.`,
      };
    }
    const malformed = findMalformedDenyLine(content);
    if (malformed !== null) {
      return {
        ok: false,
        message:
          `malformed .nexus/permissions.deny line ${malformed} in root "${resolved}": every rule must be ` +
          `"<tool>: <pattern>". Fix or remove that line, then retry.`,
      };
    }
    lists.push({ root: resolved, list: parsePermissionsDeny(content) });
  }
  return { ok: true, lists };
}

function slash(value: string): string {
  return value.replace(/\\/gu, "/");
}

/**
 * The path itself, its canonical form, and its root-relative form when it is
 * absolute and inside a root. The canonical form collapses `.`, `..` and empty
 * segments so a rule judges the file a path names, not its spelling (v2.17.0
 * T127, adversarial D2: `./docs/a.txt` and `sub/../docs/a.txt` slipped past
 * `docs/**`). The literal forms stay, so a refusal never weakens.
 */
function pathForms(value: string, roots: readonly string[]): string[] {
  const forms = [value];
  if (slash(value) !== value) forms.push(slash(value));
  if (!path.isAbsolute(value)) {
    const canonical = path.posix.normalize(slash(value)).replace(/^(?:\.\/)+/u, "");
    if (canonical && canonical !== "." && !forms.includes(canonical)) forms.push(canonical);
  }
  if (path.isAbsolute(value)) {
    for (const root of roots) {
      const relative = path.relative(path.resolve(root), path.resolve(value));
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) forms.push(slash(relative));
    }
  }
  return forms;
}

/**
 * Derive every subject a rule may match for one call. Every string or number
 * argument is a subject of the tool itself (paths for file tools, the command
 * for terminals, the URL for browsers, any argument of a dynamic tool), with
 * absolute paths also offered root-relative. A terminal command additionally
 * yields the paths it statically touches, as `write_file`, `delete_file` or
 * `read_file` subjects. An unparseable command yields no touched paths; its
 * command string is still matched and the permission tier still applies.
 */
export function resolveDenySubjects(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  roots: readonly string[] = [],
): DenySubject[] {
  const subjects: DenySubject[] = [];
  const seen = new Set<string>();
  const add = (subject: DenySubject): void => {
    const key = `${subject.tool}\u0000${subject.subject}`;
    if (seen.has(key)) return;
    seen.add(key);
    subjects.push(subject);
  };
  const keys = [
    ...PREFERRED_ARG_KEYS.filter((key) => key in args),
    ...Object.keys(args).filter((key) => !PREFERRED_ARG_KEYS.includes(key)),
  ];
  for (const key of keys) {
    const value = args[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = String(value);
    for (const form of PATH_ARG_KEYS.has(key) ? pathForms(text, roots) : [text]) add({ tool: toolName, subject: form });
  }
  add({ tool: toolName, subject: JSON.stringify(args) });

  const command = args["command"];
  if (toolName === "run_terminal" && typeof command === "string") {
    const introspection = introspectShellCommand(command, detectShellDialect());
    if (introspection.parsed) {
      for (const touched of introspection.paths) {
        const fileTool = TOUCHED_TOOL[touched.operation];
        if (fileTool === null) continue;
        for (const form of pathForms(normalizeTouchedPath(touched.raw), roots)) {
          add({ tool: fileTool, subject: form, touched: { raw: touched.raw, operation: touched.operation } });
        }
      }
    }
  }
  return subjects;
}

/** First rule (by list order, then subject order) that denies the call, or null. */
export function evaluatePermissionsDenyCall(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  lists: readonly RootDenyList[],
  roots: readonly string[] = [],
): DenyRefusal | null {
  if (lists.every((entry) => entry.list.rules.length === 0)) return null;
  const subjects = resolveDenySubjects(toolName, args, roots);
  for (const entry of lists) {
    for (const subject of subjects) {
      const evaluation = evaluateDeny(subject.tool, subject.subject, entry.list);
      if (!evaluation.denied || !evaluation.rule) continue;
      const rule = evaluation.rule;
      const where = entry.root ? ` in root "${entry.root}"` : "";
      const ruleText = `line ${rule.line} ("${rule.toolName}: ${rule.pattern}")${where}`;
      const message = subject.touched
        ? `Tool "${toolName}" touches path "${subject.touched.raw}" (${subject.touched.operation}), ` +
          `which is denied by .nexus/permissions.deny ${ruleText}. ` +
          `Usage: edit or remove the matching rule in .nexus/permissions.deny, or run a command that does not touch that path.`
        : `Tool "${toolName}" is denied by .nexus/permissions.deny ${ruleText}. ` +
          `Usage: edit or remove the matching rule in .nexus/permissions.deny, or invoke ${toolName} with arguments that do not match it.`;
      return { rule, root: entry.root, subject, message };
    }
  }
  return null;
}

/**
 * Load the current deny files of `roots` (plus any directly installed lists) and
 * return the refusal message for this call, or null when it may proceed.
 */
export async function permissionsDenyRefusal(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  roots: readonly string[],
  options: { readonly installed?: readonly DenyList[]; readonly reader?: DenyFileReader } = {},
): Promise<string | null> {
  const load = await loadPermissionsDenyForRoots(roots, options.reader);
  if (!load.ok) return `Tool "${toolName}" denied: ${load.message}`;
  const lists: RootDenyList[] = [
    ...(options.installed ?? []).map((list) => ({ root: null, list })),
    ...load.lists,
  ];
  if (lists.every(({ list }) => list.rules.length === 0)) return null;

  // Callers may pass a resolved file path under a workspace opened through an alias.
  // Keep both root spellings so existing relative and absolute rule matches still apply.
  let canonicalRoots: string[];
  try {
    canonicalRoots = await Promise.all(roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return root;
        throw error;
      }
    }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    return `Tool "${toolName}" denied: could not resolve workspace roots for .nexus/permissions.deny (${code}).`;
  }
  return evaluatePermissionsDenyCall(toolName, args, lists, [...new Set([...roots, ...canonicalRoots])])?.message ?? null;
}
