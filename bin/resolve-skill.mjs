#!/usr/bin/env node
// Locate readable installed procedures without copying or executing them.
// Run: node bin/resolve-skill.mjs --required --json (see --help).
import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const REQUIRED_SKILLS = Object.freeze([
  "project-refactor", "docs-layout-refactor", "known-gaps-tracker", "cicd-architect",
  "verification-before-completion", "dev-progress-tracker", "implementation-plan",
  "implement-phase", "plan-review", "review", "context-analysis", "code-quality",
  "testing-review", "security-review", "multi-agent-code-review", "final-report",
  "analyze-codebase", "functional-verification", "agent-execution-isolation",
]);

export function defaultSkillRoots(workspace = process.cwd(), home = os.homedir()) {
  return [path.join(workspace, ".agents/skills"), path.join(workspace, ".codex/skills"),
    path.join(workspace, "catalog/skills"), path.join(home, ".agents/skills"),
    path.join(home, ".codex/skills")];
}

async function candidate(filename) {
  try {
    const handle = await fs.open(filename, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0) return { error: "Skill must be a nonempty readable file", path: filename };
      await handle.read(Buffer.alloc(1), 0, 1, 0);
      return { path: filename, realPath: await fs.realpath(filename) };
    } finally { await handle.close(); }
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    return { error: `Cannot read skill (${error.code ?? "IO_ERROR"})`, path: filename };
  }
}

export async function resolveSkill(name, roots = defaultSkillRoots()) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`Invalid skill name: ${name}`);
  const searchedRoots = [];
  for (const root of [...new Set(roots.map(p => path.resolve(p)))]) {
    searchedRoots.push(root);
    const exact = await candidate(path.join(root, name, "SKILL.md"));
    if (exact) return { name, status: exact.error ? "unavailable" : "resolved", root, ...exact };
    let categories;
    try { categories = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      return { name, status: "unavailable", root, error: `Cannot enumerate skill root (${error.code ?? "IO_ERROR"})` };
    }
    const matches = [];
    for (const entry of categories.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const found = await candidate(path.join(root, entry.name, name, "SKILL.md"));
      if (found?.error) return { name, status: "unavailable", root, ...found };
      if (found && !matches.some(match => match.realPath === found.realPath)) matches.push(found);
    }
    if (matches.length > 1) return { name, status: "ambiguous", root, candidates: matches };
    if (matches.length === 1) return { name, status: "resolved", root, ...matches[0] };
  }
  return { name, status: "unavailable", searchedRoots, error: "Required skill is not installed in the searched roots" };
}

export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    root: { type: "string", multiple: true }, required: { type: "boolean" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    process.stdout.write("Usage: node bin/resolve-skill.mjs [--required] [--root DIRECTORY ...] [--json] NAME ...\nRead-only: locate procedures; never copy, install or execute skills.\n--required checks the six QG-4 procedures and named planning/review delegates.\nExplicit --root values replace workspace/user defaults; roots are ordered.\nAn exact NAME/SKILL.md wins over category/NAME/SKILL.md in each root.\nExit: 0 all resolved; 1 unavailable/ambiguous; 2 invalid arguments.\n");
    return 0;
  }
  const names = [...new Set([...(values.required ? REQUIRED_SKILLS : []), ...positionals])];
  if (!names.length) throw new Error("Provide skill names or --required; use --help for usage");
  const results = [];
  for (const name of names) results.push(await resolveSkill(name, values.root ?? defaultSkillRoots()));
  if (values.json) process.stdout.write(JSON.stringify({ schemaVersion: 1, results }, null, 2) + "\n");
  else for (const result of results) process.stdout.write(`${result.status}: ${result.name}${result.status === "resolved" ? ` ${result.path}` : ` (${result.error ?? "multiple category copies; supply a more specific --root"})`}\n`);
  return results.every(result => result.status === "resolved") ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  });
}
