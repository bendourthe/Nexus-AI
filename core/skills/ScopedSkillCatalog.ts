/**
 * v2.17.0 T045 (DF-195, DF-218, DF-249) -- path-scoped skills for both
 * surfaces, reloaded when the active Hub catalog changes.
 *
 * A skill whose SKILL.md frontmatter declares a `pathScope` is activated
 * automatically while the agent's focus path matches it (include/exclude
 * globs, `matchPathScope`), and its body is placed in the system prompt
 * before each inference. Skills without a `pathScope` are not auto-activated;
 * they stay explicit commands.
 *
 * Roots stay isolated: each root has its own namespace (`nexus-hub/<name>`,
 * `user/<name>`), a user skill never replaces a Hub skill or the reverse, and
 * nothing outside a root is read (links are skipped). `reload()` re-reads the
 * roots and swaps the whole snapshot at once, so a concurrent `select()` sees
 * either the old or the new catalog, never a mix. `select()` is pure per call,
 * so concurrent runs and child agents with different focus paths do not share
 * state.
 *
 * `SkillsReloader` drives `reload()` from the ACTIVE pointer
 * (`nexus-hub-version.json`), so a sync-apply reaches a running app.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { matchPathScope, type SkillPathScope } from "./SkillCatalog.js";
import type { ReloadableCatalog } from "./SkillsReloader.js";

export type ScopedSkillSource = "builtin" | "nexus-hub" | "user";

export interface ScopedSkillRoot {
  readonly source: ScopedSkillSource;
  readonly dir: string;
}

export interface ScopedSkill {
  /** Namespaced id, `<source>/<name>`. */
  readonly id: string;
  readonly name: string;
  readonly source: ScopedSkillSource;
  readonly scope: SkillPathScope;
  readonly body: string;
  readonly file: string;
}

export interface ScopedSkillSelection {
  readonly ids: readonly string[];
  /** System-prompt section, empty when nothing matches. */
  readonly text: string;
}

/** Cap on one skill body placed in the prompt, so a large file cannot crowd out the task. */
export const SCOPED_SKILL_BODY_MAX_CHARS = 16_000;
const MAX_DEPTH = 6;

function flowArray(raw: string | undefined): string[] {
  if (!raw) return [];
  let inner = raw.trim();
  if (inner.startsWith("[") && inner.endsWith("]")) inner = inner.slice(1, -1);
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter((s) => s.length > 0);
}

/**
 * Read `name` and the path scope from a SKILL.md. Accepts the flat form the
 * SkillLoader uses (`pathScope.include: [a, b]`) and the nested YAML form
 * (`pathScope:` then indented `include: [a, b]`). Returns null without a scope.
 */
export function parseScopedSkill(content: string): { name: string; scope: SkillPathScope; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return null;
  const meta: Record<string, string> = {};
  let parent: string | null = null;
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indented = /^\s+/.test(line);
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!indented) {
      parent = value === "" ? key : null;
      meta[key] = value;
    } else if (parent) {
      meta[`${parent}.${key}`] = value;
    }
  }
  const name = meta["name"];
  const include = flowArray(meta["pathScope.include"]);
  const exclude = flowArray(meta["pathScope.exclude"]);
  if (!name || (include.length === 0 && exclude.length === 0)) return null;
  const scope: SkillPathScope = {
    ...(include.length > 0 ? { include } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
  };
  return { name, scope, body: (match[2] ?? "").trim() };
}

function collect(root: ScopedSkillRoot, dir: string, depth: number, out: ScopedSkill[], seen: Set<string>): void {
  if (depth > MAX_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collect(root, full, depth + 1, out, seen);
    } else if (ent.isFile() && ent.name === "SKILL.md") {
      let parsed: ReturnType<typeof parseScopedSkill>;
      try {
        parsed = parseScopedSkill(fs.readFileSync(full, "utf8"));
      } catch {
        continue;
      }
      if (!parsed) continue;
      const id = `${root.source}/${parsed.name}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name: parsed.name, source: root.source, scope: parsed.scope, body: parsed.body, file: full });
    }
  }
}

export class ScopedSkillCatalog implements ReloadableCatalog {
  private _skills: readonly ScopedSkill[] = [];
  private _loadedAt = 0;

  constructor(private readonly _roots: readonly ScopedSkillRoot[]) {
    this.reload();
  }

  /** Re-read every root and swap the snapshot atomically. */
  reload(): void {
    const next: ScopedSkill[] = [];
    for (const root of this._roots) {
      const seen = new Set<string>();
      collect(root, root.dir, 0, next, seen);
    }
    next.sort((a, b) => a.id.localeCompare(b.id));
    this._skills = Object.freeze(next);
    this._loadedAt = Date.now();
  }

  get loadedAt(): number {
    return this._loadedAt;
  }

  list(): readonly ScopedSkill[] {
    return this._skills;
  }

  /**
   * Skills whose scope matches `focusPath` (repo-relative; null means the
   * workspace root), with the prompt section that carries their bodies.
   */
  select(focusPath: string | null): ScopedSkillSelection {
    const snapshot = this._skills;
    const active = snapshot.filter((s) => matchPathScope(s.scope, focusPath));
    if (active.length === 0) return { ids: [], text: "" };
    const parts = active.map((s) => {
      const body = s.body.length > SCOPED_SKILL_BODY_MAX_CHARS ? `${s.body.slice(0, SCOPED_SKILL_BODY_MAX_CHARS)}\n[truncated]` : s.body;
      return `## ${s.id}\n${body}`;
    });
    const where = focusPath ? `\`${focusPath}\`` : "the workspace root";
    return {
      ids: active.map((s) => s.id),
      text: `# Path-scoped skills (active for ${where})\n${parts.join("\n\n")}`,
    };
  }
}

/**
 * Track the agent's focus from its tool calls: the last path argument of a
 * file tool, made repo-relative. Paths outside the workspace are ignored.
 */
export function focusFromToolCall(workspace: string, args: Record<string, unknown>): string | null {
  const raw = args["path"] ?? args["file_path"];
  if (typeof raw !== "string" || raw.length === 0) return null;
  const abs = path.isAbsolute(raw) ? raw : path.join(workspace, raw);
  const rel = path.relative(workspace, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, "/");
}
