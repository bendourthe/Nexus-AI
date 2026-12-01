/**
 * v1.2.0 Phase 5.3 -- shared `.nexusignore` parser.
 *
 * Provides a single source of truth for `.nexusignore` parsing across the
 * codebase. Pre-Phase-5, the codegraph scanner (`core/codegraph/scanner/
 * RepoScanner.ts`) shipped its own inline ignore parser; this module
 * generalises that surface so memory ingest, the Phase 6 file-watcher
 * abstraction, and the sub-agent Read / Glob tools can apply the same
 * exclusions consistently.
 *
 * Syntax mirrors `.gitignore` (the subset the regex-based path scanner
 * already supports):
 *
 *   - Blank lines and `#` comments are skipped.
 *   - `name/` -> directory exclusion (recursively excludes anything
 *     containing a path segment with that name).
 *   - `name` (no slash, no wildcard) -> directory-name match (same as
 *     `name/` in this subset).
 *   - `/path/to/thing` -> literal path-from-root.
 *   - `*.ext` -> file-extension suffix.
 *   - `path/with/slash` -> literal sub-path match.
 *   - `!pattern` -> negation (v2.17.0 T042): re-includes a path an earlier
 *     rule excluded, unless a parent directory is excluded.
 *   - `*`, `?` within one segment, `**` across segments, `[...]` classes;
 *     a pattern with a leading or inner `/` is anchored at the root and
 *     also excludes everything below a matching directory.
 *
 * The parser and matcher are pure. `loadIgnoreSet` is the one function that
 * reads `.gitignore` / `.nexusignore` from disk, shared by the codegraph
 * scanner, the file watcher and the watched rescanner.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface IgnorePatterns {
  /** Directory or file basenames that are excluded wherever they appear. */
  readonly directoryNames: ReadonlySet<string>;
  /** Repo-root-relative literal paths that are excluded. */
  readonly literalPaths: ReadonlySet<string>;
  /** File-extension suffixes (`.ext`) that are excluded. */
  readonly suffixPatterns: readonly string[];
  /**
   * v2.17.0 T042 (DF-250): every pattern in file order with `.gitignore`
   * semantics -- negation, `*` / `**` / `?` / `[...]` wildcards, anchoring
   * and directory-only rules. `matchesIgnore` decides from these; the three
   * fields above are kept for existing readers.
   */
  readonly rules?: readonly IgnoreRule[];
}

export interface IgnoreRule {
  readonly pattern: string;
  readonly negate: boolean;
  readonly directoryOnly: boolean;
  readonly regex: RegExp;
}

/**
 * Default exclusions baked into Nexus regardless of whether `.nexusignore`
 * exists in the repo. Matches the set already filtered by Phase 3's
 * codegraph scanner and the existing test infra.
 */
export const NEXUS_IGNORE_DEFAULTS: readonly string[] = [
  "node_modules",
  ".git",
  ".nexus",
  ".gemma-code",
  "dist",
  "out",
  "build",
  ".turbo",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".vite",
  ".parcel-cache",
  "coverage",
  ".nyc_output",
  "*.tsbuildinfo",
  "*.coverage",
  "project-sandboxes",
];

const EMPTY_PATTERNS: IgnorePatterns = Object.freeze({
  directoryNames: Object.freeze(new Set<string>()) as ReadonlySet<string>,
  literalPaths: Object.freeze(new Set<string>()) as ReadonlySet<string>,
  suffixPatterns: Object.freeze([]) as readonly string[],
});

/**
 * Parse a `.nexusignore` (or `.gitignore`) file body into the structured
 * form used by `matchesIgnore`. Returns the empty `IgnorePatterns` value
 * for an empty / null body so callers can blindly compose results.
 *
 * Multiple files can be merged via `mergeIgnorePatterns` -- the typical
 * pattern is to parse `.gitignore`, then `.nexusignore`, then merge them
 * together with the user's extra excludes.
 */
export function parseIgnoreFile(content: string | null | undefined): IgnorePatterns {
  if (!content) return EMPTY_PATTERNS;
  const directoryNames = new Set<string>();
  const literalPaths = new Set<string>();
  const suffixPatterns: string[] = [];
  const rules: IgnoreRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#")) continue;
    const rule = compileRule(line);
    if (rule) rules.push(rule);
    // The legacy summary fields keep their pre-T042 meaning (no negation).
    if (line.startsWith("!")) continue;
    addPattern(line, directoryNames, literalPaths, suffixPatterns);
  }

  return Object.freeze({
    directoryNames: Object.freeze(directoryNames),
    literalPaths: Object.freeze(literalPaths),
    suffixPatterns: Object.freeze(suffixPatterns),
    rules: Object.freeze(rules),
  });
}

/**
 * Compile one `.gitignore` line. `!` negates, a trailing `/` matches
 * directories only, a leading or inner `/` anchors the pattern at the root,
 * `*` and `?` stay within one path segment, `**` spans segments, `[...]` is
 * a character class (`[!...]` negated) and `\` escapes the next character.
 * An unanchored pattern matches the last segment at any depth.
 */
function compileRule(line: string): IgnoreRule | null {
  let p = line;
  const negate = p.startsWith("!");
  if (negate) p = p.slice(1);
  if (p.startsWith("\\!") || p.startsWith("\\#")) p = p.slice(1);
  const directoryOnly = p.endsWith("/");
  if (directoryOnly) p = p.slice(0, -1);
  if (p.length === 0) return null;
  const anchored = p.startsWith("/") || p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  let body = "";
  for (let i = 0; i < p.length; i += 1) {
    const c = p[i]!;
    if (c === "\\" && i + 1 < p.length) {
      body += escapeRegex(p[++i]!);
    } else if (c === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        if (p[i + 1] === "/") {
          i += 1;
          body += "(?:.*/)?";
        } else {
          body += ".*";
        }
      } else {
        body += "[^/]*";
      }
    } else if (c === "?") {
      body += "[^/]";
    } else if (c === "[") {
      const end = p.indexOf("]", i + 2);
      if (end < 0) {
        body += "\\[";
      } else {
        let cls = p.slice(i + 1, end);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        body += `[${cls.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else {
      body += escapeRegex(c);
    }
  }
  const regex = new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`);
  return { pattern: line, negate, directoryOnly, regex };
}

function escapeRegex(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
}

/** Rules of a pattern set; a hand-built set without `rules` is compiled from its summary fields. */
function rulesOf(patterns: IgnorePatterns): readonly IgnoreRule[] {
  if (patterns.rules) return patterns.rules;
  const lines = [
    ...[...patterns.directoryNames].map((d) => d),
    ...[...patterns.literalPaths].map((l) => `/${l}`),
    ...patterns.suffixPatterns.map((s) => `*${s}`),
  ];
  return lines.map(compileRule).filter((r): r is IgnoreRule => r !== null);
}

/** Last matching rule wins; no match means not ignored. */
function decide(relPath: string, isDirectory: boolean, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    if (rule.regex.test(relPath)) ignored = !rule.negate;
  }
  return ignored;
}

/**
 * v2.17.0 T042: is this repo-relative directory ignored? A directory under an
 * ignored directory is ignored too (git never re-includes below an excluded
 * parent). Walkers use this to skip a whole subtree.
 */
export function isIgnoredDirectory(relativeDir: string, patterns: IgnorePatterns): boolean {
  const normalised = relativeDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalised) return false;
  const rules = rulesOf(patterns);
  const parts = normalised.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    if (decide(parts.slice(0, i).join("/"), true, rules)) return true;
  }
  return false;
}

/**
 * Merge two pattern sets (e.g. `.gitignore` + `.nexusignore`, or with
 * the user's extra excludes). Returns a new frozen `IgnorePatterns`.
 */
export function mergeIgnorePatterns(
  ...sets: readonly IgnorePatterns[]
): IgnorePatterns {
  const directoryNames = new Set<string>();
  const literalPaths = new Set<string>();
  const suffixPatterns: string[] = [];
  const rules: IgnoreRule[] = [];
  for (const s of sets) {
    for (const d of s.directoryNames) directoryNames.add(d);
    for (const p of s.literalPaths) literalPaths.add(p);
    for (const sfx of s.suffixPatterns) suffixPatterns.push(sfx);
    // Order matters: a later set's negation can re-include an earlier match.
    rules.push(...rulesOf(s));
  }
  return Object.freeze({
    directoryNames: Object.freeze(directoryNames),
    literalPaths: Object.freeze(literalPaths),
    suffixPatterns: Object.freeze(suffixPatterns),
    rules: Object.freeze(rules),
  });
}

/**
 * Build the default ignore set (the `NEXUS_IGNORE_DEFAULTS` patterns
 * parsed into structured form). Used as the seed value before merging
 * with the user's `.nexusignore`.
 */
export function defaultIgnorePatterns(): IgnorePatterns {
  return parseIgnoreFile(NEXUS_IGNORE_DEFAULTS.join("\n"));
}

/**
 * Test whether a repo-root-relative path is ignored by the supplied
 * pattern set. Paths are normalised to forward slashes; absolute paths
 * are not supported (the caller relativises first).
 */
export function matchesIgnore(
  relativePath: string,
  patterns: IgnorePatterns,
): boolean {
  if (!relativePath) return false;
  const normalised = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalised) return false;
  // v2.17.0 T042 (DF-250): `.gitignore` semantics. Any ignored ancestor
  // directory ignores the path (negation cannot re-include below it); then the
  // last rule matching the path itself decides.
  const rules = rulesOf(patterns);
  const parts = normalised.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    if (decide(parts.slice(0, i).join("/"), true, rules)) return true;
  }
  return decide(normalised, false, rules);
}

/**
 * v2.17.0 T042 (DF-250/DF-254): the one ignore loader the codegraph scanner,
 * the file watcher and the watched rescanner share. Reads `.gitignore` then
 * `.nexusignore` at `rootPath` (a missing file contributes nothing) on top of
 * `defaults`, then `extraExcludes`. Later sources override earlier ones, so a
 * `.nexusignore` negation can re-include a file `.gitignore` excluded.
 */
export function loadIgnoreSet(
  rootPath: string,
  opts: { readonly defaults?: readonly string[]; readonly extraExcludes?: readonly string[] } = {},
): IgnorePatterns {
  const sets: IgnorePatterns[] = [parseIgnoreFile((opts.defaults ?? NEXUS_IGNORE_DEFAULTS).join("\n"))];
  for (const name of [".gitignore", ".nexusignore"]) {
    let body: string;
    try {
      body = fs.readFileSync(path.join(rootPath, name), "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") continue;
      throw new Error(`${name} at ${rootPath} cannot be read: ${(err as Error).message}`);
    }
    sets.push(parseIgnoreFile(body));
  }
  if (opts.extraExcludes && opts.extraExcludes.length > 0) {
    sets.push(parseIgnoreFile(opts.extraExcludes.join("\n")));
  }
  return mergeIgnorePatterns(...sets);
}

function addPattern(
  pattern: string,
  directoryNames: Set<string>,
  literalPaths: Set<string>,
  suffixPatterns: string[],
): void {
  if (pattern.endsWith("/")) {
    directoryNames.add(pattern.slice(0, -1).replace(/^\//, ""));
    return;
  }
  if (pattern.startsWith("*.")) {
    suffixPatterns.push(pattern.slice(1));
    return;
  }
  if (pattern.startsWith("/")) {
    literalPaths.add(pattern.slice(1));
    return;
  }
  if (!pattern.includes("/") && !pattern.includes("*")) {
    directoryNames.add(pattern);
    return;
  }
  literalPaths.add(pattern);
}
