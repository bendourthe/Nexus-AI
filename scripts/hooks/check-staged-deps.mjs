#!/usr/bin/env node
// pre-commit hook (v2.17.0 T041, DF-237): enforce the dependency-cruiser
// boundary rules (core/** must not import modules/**, modules must not import
// each other, ...) before a commit, not only in CI. Runs only when a staged
// code file under src/, core/, modules/ or tests/ changed, so a docs-only
// commit stays instant. Error-severity violations fail the commit; warnings
// are printed and allowed, matching `npm run deps:check`.
//
// Usage: node scripts/hooks/check-staged-deps.mjs [staged-file ...]
//   With no arguments the staged list comes from `git diff --cached`.
//   NEXUS_DEPS_ROOT overrides the folder that is cruised (tests).
// Exit codes: 0 = allow, 1 = reject or internal failure.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { argv, env, execPath, exit, stderr } from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIG = join(REPO_ROOT, "configs", "dependency-cruiser.cjs");
const CRUISER = join(REPO_ROOT, "node_modules", "dependency-cruiser", "bin", "dependency-cruise.mjs");
const CODE_DIRS = ["src", "core", "modules", "tests"];
const CODE_FILE = /^(src|core|modules|tests)\/.+\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

const root = env["NEXUS_DEPS_ROOT"] ? resolve(env["NEXUS_DEPS_ROOT"]) : process.cwd();

function stagedFiles() {
  if (argv.length > 2) return argv.slice(2);
  const res = spawnSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    stderr.write(`check-staged-deps: cannot list staged files: ${res.stderr ?? ""}\n`);
    exit(1);
  }
  return res.stdout.split(/\r?\n/).filter(Boolean);
}

const relevant = stagedFiles().map((f) => f.replace(/\\/g, "/")).filter((f) => CODE_FILE.test(f));
if (relevant.length === 0) exit(0);

if (!existsSync(CRUISER)) {
  stderr.write("check-staged-deps: dependency-cruiser is not installed; run npm ci\n");
  exit(1);
}

const dirs = CODE_DIRS.filter((d) => existsSync(join(root, d)));
const res = spawnSync(execPath, [CRUISER, "--config", CONFIG, ...dirs], {
  cwd: root,
  encoding: "utf8",
  windowsHide: true,
  timeout: 120_000,
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) stderr.write(res.stderr);
if (res.error || res.status !== 0) {
  stderr.write(
    "BLOCKED: dependency boundary violation (configs/dependency-cruiser.cjs). Fix the import before committing.\n",
  );
  exit(1);
}
exit(0);
