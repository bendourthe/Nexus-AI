#!/usr/bin/env node
/**
 * v1.0.0 Phase 10.2 -- top-level `nexus` CLI.
 *
 * Subcommands shipped in Phase 10:
 *   nexus skills sync [--tag <tag>] [--apply]
 *   nexus skills list [--namespace <ns>]
 *   nexus skills install <namespace>/<name> --from <url> [--sha256 <digest>]
 *   nexus skills remove <namespace>/<name>
 *
 * Pass-through (existing CLIs from earlier phases):
 *   nexus check ...        -> bin/nexus-check.mjs
 *   nexus image ...        -> bin/nexus-image.mjs
 *   nexus video ...        -> bin/nexus-video.mjs
 *
 * The skills sync core logic lives in `core/skills/NexusHubSyncer.ts` so it
 * is unit-testable without spawning a CLI process. Only the argv parsing
 * and console-rendering surface lives in this file.
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath, join as joinPath, isAbsolute } from "node:path";
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, openSync, readSync, closeSync, fstatSync, fsyncSync, linkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createMetricsCollector, loadGoldenOptions } from "./goldenRunMetrics.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Mirrors core/cli/jsonCli.ts (isJsonOutputFlag / renderJsonValue / renderJsonLines).
// bin/nexus.mjs runs as plain Node and cannot import the TypeScript source.
function wantsJsonOutput(flags) {
  return flags.json === true || flags.json === "true";
}
function writeJsonValue(stdout, value) {
  stdout.write(JSON.stringify(value) + "\n");
}
function writeJsonLines(stdout, rows) {
  for (const row of rows) stdout.write(JSON.stringify(row) + "\n");
}

const HELP = `nexus -- Nexus desktop CLI

Usage:
  nexus code run --enabled --source <code> [--language javascript|query] [--data <JSON>] [--json]
  nexus skills sync [--tag <tag>] [--apply]
  nexus skills list [--namespace <ns>]
  nexus skills install <namespace>/<name> --from <url> [--sha256 <digest>]
  nexus skills remove <namespace>/<name>
  nexus hooks list [--workspace <dir>]
  nexus hooks grant <hook> [--workspace <dir>]
  nexus hooks revoke <hook> [--workspace <dir>]
  nexus skills audit [--context-tokens <N>] [--budget-percent <N>] [--months <N>] [--skills-root <dir>] [--sessions-root <dir>] [--by-root builtin|user|devai-hub] [--deep-logs] [--json]
  nexus skills optimize <id> [--apply] [--yes] [--model <name>] [--max-rounds <N>] [--skills-root <dir>] [--json]
  nexus skills frontier <id> [--apply] [--yes] [--model <name>] [--max-candidates <N>] [--skills-root <dir>] [--json]
  nexus memory audit [--since <ISO>] [--until <ISO>] [--tier <t>] [--scope <id>] [--session <id>] [--op <op>] [--limit <N>] [--format table|json|jsonl] [--source <replay.jsonl>]
  nexus memory export --out <file> [--scope <id>] [--tier semantic] [--since <ISO>] [--source <replay.jsonl>]
  nexus memory import --in <file> (--scope <id> | --root) [--apply [--yes]]
  nexus memory import --replay --in <file> [--out <file>]
  nexus memory decay --now
  nexus memory compress --file <path> [--session <id>] [--model <name>] [--dry-run]
  nexus doctor [--migration-report] [--json] [--home <dir>] [--legacy-home <dir>] [--skills-root <dir>] [--stale-days <N>]
  nexus trace export --trace <id> --out <file> --db <path> [--title <t>]
  nexus golden run [--task <id>] [--mode dry|live] [--model <name>]
                   [--options <file.json>] [--metrics <out.json>] [--tool-format <name>]
  nexus session new --json <body> [--token t] [--host 127.0.0.1] [--port 11500]
  nexus session send --json <body>
  nexus session list
  nexus models list
  nexus generate queue --json <body>
  nexus generate status --id <jobId>
  nexus context [--json] [--token t] [--host 127.0.0.1] [--port 11500]
  nexus logs [--lines N] [--json] [--token t] [--host 127.0.0.1] [--port 11500]
  nexus media inspect <path> [--json] [--token t] [--host 127.0.0.1] [--port 11500]
  nexus image-edit access|status|describe|apply|render|release --json <body>
                                        edit a persisted Image Studio image; access needs
                                        approval in the Nexus Ask inbox
  nexus capture access --caller <id> --run <id>
                                        ask for window-capture access; a human approves
                                        it in the Nexus Ask inbox
  nexus capture status --request <id> --caller <id> --run <id>
  nexus capture release --caller <id> --run <id> --grant <id>
  nexus screenshot --caller <id> --run <id> --grant <id> [--out <file>] [--json] [--token t] [--host 127.0.0.1] [--port 11500]
  nexus capture [--route <path>] --caller <id> --run <id> --grant <id> [--out <file>] [--json] [--token t] [--host 127.0.0.1] [--port 11500]
  nexus check [...]                     deterministic source-code checks
  nexus image [...]                     image-pipeline helpers
  nexus video [...]                     video-pipeline helpers

Output:
  --json   stdout is one JSON value, or JSON Lines for a collection. See docs/reference/cli/contract.md.

Reference:
  docs/reference/cli/README.md    one page per command group

Exit codes:
  0  success
  1  validation error (e.g. injection scan blocked the sync) or sidecar/auth error
  2  invalid invocation / JSON schema error
`;

export function parseArgs(argv) {
  const args = {
    command: null,
    subcommand: null,
    positional: [],
    flags: {},
    help: false,
    unknown: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        args.flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        args.flags[a.slice(2)] = argv[++i];
      } else {
        args.flags[a.slice(2)] = true;
      }
      continue;
    }
    if (args.command === null) args.command = a;
    else if (args.subcommand === null) args.subcommand = a;
    else args.positional.push(a);
  }
  return args;
}

// v2.17.0 T041 (DF-59): Hub hook grants. A workspace selects hooks in
// .nexus/hooks.json; only this explicit user command grants one, bound to the
// hook file's current bytes.
async function loadHubHookRunner() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "skills", "HubHookRunner.js");
  if (!existsSync(compiled)) {
    throw new Error("HubHookRunner build artifact missing. Run `npm run build` before invoking `nexus hooks` from source.");
  }
  return import(pathToFileURL(compiled).href);
}

async function runHooksCommand(args) {
  const mod = await loadHubHookRunner();
  const workspace = resolvePath(typeof args.flags.workspace === "string" ? args.flags.workspace : process.cwd());
  const name = args.positional[0];
  // --json: one JSON value on stdout (docs/reference/cli/contract.md).
  const json = args.flags.json === true;
  if (args.subcommand === "list") {
    const selected = mod.readHookSelection(workspace) ?? [];
    process.stdout.write(json
      ? `${JSON.stringify({ workspace, selected })}\n`
      : `selected in ${workspace}: ${selected.length ? selected.join(", ") : "(none)"}\n`);
    return 0;
  }
  if ((args.subcommand === "grant" || args.subcommand === "revoke") && typeof name === "string") {
    if (args.subcommand === "grant") {
      const grant = mod.grantHubHook(workspace, name);
      process.stdout.write(json
        ? `${JSON.stringify({ hook: grant.hook, workspace: grant.workspace, file: grant.file, sha256: grant.sha256 })}\n`
        : `granted ${grant.hook} for ${grant.workspace}\n  file ${grant.file}\n  sha256 ${grant.sha256}\n`);
      return 0;
    }
    const removed = mod.revokeHubHook(workspace, name);
    process.stdout.write(json
      ? `${JSON.stringify({ hook: name, workspace, removed })}\n`
      : removed ? `revoked ${name} for ${workspace}\n` : `no grant for ${name} in ${workspace}\n`);
    return 0;
  }
  process.stderr.write(`nexus hooks: expected list, grant <hook> or revoke <hook>.\n${HELP}`);
  return 2;
}

async function loadSyncer() {
  // Try the compiled bundle first; fall back to importing the TS source via
  // a registered loader is not available in plain Node, so we require the
  // built artifact when this CLI is invoked from a packaged install.
  const compiled = resolvePath(__dirname, "..", "out", "core", "skills", "NexusHubSyncer.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "NexusHubSyncer build artifact missing. Run `npm run build` before invoking `nexus skills sync` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

export async function runSkillsSync(flags, stdout = process.stdout, stderr = process.stderr) {
  const mod = await loadSyncer();
  const syncer = new mod.NexusHubSyncer({});
  const result = await syncer.sync({
    tag: typeof flags.tag === "string" ? flags.tag : undefined,
    apply: flags.apply === true || flags.apply === "true",
  });
  const json = wantsJsonOutput(flags);
  if (result.alreadyUpToDate) {
    if (json) {
      writeJsonValue(stdout, {
        tag: result.tag,
        alreadyUpToDate: true,
        applied: false,
        diff: null,
        quarantined: [],
      });
    } else {
      stdout.write(`nexus skills sync: already up to date at ${result.tag}\n`);
    }
    return 0;
  }
  if (!json) {
    stdout.write(`nexus skills sync: fetched ${result.tag}\n`);
    stdout.write(`  diff: ${mod.summarizeDiff(result.diff)}\n`);
  }
  const quarantined = result.quarantined ?? [];
  if (quarantined.length > 0) {
    stderr.write(
      `nexus skills sync: quarantined ${quarantined.length} skill(s); remaining catalog still applied when --apply is set\n`,
    );
    for (const rel of quarantined) {
      stderr.write(`  quarantine: ${rel}\n`);
    }
  } else if (result.scan.decision === "warn") {
    stderr.write(
      `nexus skills sync: ${result.scan.findings.length} warning(s) from injection scanner\n`,
    );
  }
  const mv = result.manifestVerification;
  // v2.17.0 T040: a mismatch now fails the sync inside NexusHubSyncer, so a
  // result that reaches here was verified (or the release has no manifest).
  if (mv.present && !json) {
    stdout.write(`  verified ${mv.checked} file(s) against MANIFEST.sha256\n`);
  }
  if (!json) {
    if (result.applied) {
      stdout.write(`nexus skills sync: applied ${result.tag} -> ${result.activeDir}\n`);
    } else {
      stdout.write(
        `nexus skills sync: preview written to ${result.tmpDir}. Re-run with --apply to activate.\n`,
      );
    }
  }
  if (
    (flags.apply === true || flags.apply === "true") &&
    !result.applied &&
    !result.alreadyUpToDate
  ) {
    stderr.write("nexus skills sync: apply failed closed\n");
    return 1;
  }
  if (json) {
    writeJsonValue(stdout, {
      tag: result.tag,
      alreadyUpToDate: false,
      applied: Boolean(result.applied),
      diff: mod.summarizeDiff(result.diff),
      quarantined,
      activeDir: result.activeDir ?? null,
      tmpDir: result.tmpDir ?? null,
    });
  }
  return 0;
}

export async function runSkillsList(flags = {}, stdout = process.stdout, stderr = process.stderr) {
  const namespace = typeof flags.namespace === "string" ? flags.namespace : null;
  if (namespace && !["builtin", "user", "nexus-hub"].includes(namespace)) {
    stderr.write("nexus skills list: namespace must be builtin, user or nexus-hub.\n");
    return 2;
  }
  const catalog = buildLiveCatalog(flags, await loadSkillCatalogModule());
  const rows = catalog.list().filter((skill) => !namespace || skill.provenance.source === namespace);
  if (wantsJsonOutput(flags)) {
    writeJsonLines(stdout, rows.map((skill) => ({
      name: skill.id.replace(/^(user|nexus-hub)\//, ""),
      namespace: skill.provenance.source,
      contentHash: skill.provenance.contentHash,
    })));
  } else {
    for (const skill of rows) stdout.write("  " + skill.id + "\t" + skill.provenance.contentHash.slice(0, 12) + "\n");
    if (!rows.length) stdout.write("No skills found in the selected namespace.\n");
  }
  return 0;
}

// v1.1.0 Phase 8.3 -- real install/remove implementations replace the
// v1.0.0 stubs. Heavy logic lives in `core/skills/SkillInstaller.ts` and
// `core/skills/installAllowlist.ts`; the CLI just parses argv and
// renders results.

async function loadSkillInstaller() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "skills", "SkillInstaller.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "SkillInstaller build artifact missing. Run `npm run build` before invoking `nexus skills install/remove` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

export async function runSkillsInstall(args, stdout = process.stdout, stderr = process.stderr) {
  const positional = args.positional ?? [];
  // `nexus skills install <ns>/<name> ...` -- first positional after the
  // "install" subcommand is the spec.
  const specRaw = positional[0];
  if (!specRaw) {
    stderr.write("nexus skills install: missing <namespace>/<name> argument.\n");
    return 2;
  }
  const fromUrl = typeof args.flags.from === "string" ? args.flags.from : "";
  if (!fromUrl) {
    stderr.write("nexus skills install: --from <url> is required.\n");
    return 2;
  }
  const overwrite = args.flags.overwrite === true || args.flags.overwrite === "true";

  const mod = await loadSkillInstaller();
  const spec = mod.parseSkillSpec(specRaw);
  if (!spec) {
    stderr.write(
      `nexus skills install: invalid spec '${specRaw}'. Expected '<namespace>/<name>'.\n`,
    );
    return 2;
  }
  const result = await mod.installSkill(spec, {
    url: fromUrl,
    overwrite,
    skillsRoot: joinPath(nexusHomeDir(), "skills"),
    expectedSha256: typeof args.flags.sha256 === "string" ? args.flags.sha256 : undefined,
  });
  if (result.ok) {
    if (wantsJsonOutput(args.flags)) {
      writeJsonValue(stdout, {
        ok: true,
        writtenTo: result.writtenTo,
        contentHash: result.contentHash ?? null,
      });
    } else {
      stdout.write(`nexus skills install: wrote ${result.writtenTo}\n`);
      if (result.contentHash) {
        stdout.write(`  sha256: ${result.contentHash}\n`);
      }
    }
    if (result.scan && result.scan.decision === "warn") {
      stderr.write(
        `nexus skills install: ${result.scan.findings.length} scanner warning(s) recorded (install allowed).\n`,
      );
      for (const f of result.scan.findings) {
        stderr.write(`  [${f.severity}] ${f.source}:${f.line} ${f.ruleId}: ${f.message}\n`);
      }
    }
    return 0;
  }
  stderr.write(`nexus skills install: ${result.reason ?? "failed"}: ${result.message ?? ""}\n`);
  if (result.scan && result.scan.findings.length > 0) {
    for (const f of result.scan.findings) {
      stderr.write(`  [${f.severity}] ${f.source}:${f.line} ${f.ruleId}: ${f.message}\n`);
    }
  }
  // Use exit code 1 for validation / scanner / fetch failures (semantically
  // "blocked"), 2 only for clearly malformed invocations.
  return result.reason === "invalid-spec" || result.reason === "wrong-namespace" ? 2 : 1;
}

export async function runSkillsRemove(args, stdout = process.stdout, stderr = process.stderr) {
  const positional = args.positional ?? [];
  const specRaw = positional[0];
  if (!specRaw) {
    stderr.write("nexus skills remove: missing <namespace>/<name> argument.\n");
    return 2;
  }
  const mod = await loadSkillInstaller();
  const spec = mod.parseSkillSpec(specRaw);
  if (!spec) {
    stderr.write(
      `nexus skills remove: invalid spec '${specRaw}'. Expected '<namespace>/<name>'.\n`,
    );
    return 2;
  }
  const result = mod.removeSkill(spec, { skillsRoot: joinPath(nexusHomeDir(), "skills") });
  if (result.ok) {
    if (wantsJsonOutput(args.flags)) {
      writeJsonValue(stdout, { ok: true, removed: result.removed });
    } else {
      stdout.write(`nexus skills remove: deleted ${result.removed}\n`);
    }
    return 0;
  }
  stderr.write(`nexus skills remove: ${result.reason ?? "failed"}: ${result.message ?? ""}\n`);
  return result.reason === "invalid-spec" || result.reason === "wrong-namespace"
    ? 2
    : 1;
}

// ---------------------------------------------------------------------------
// v1.3.0 Phase 3 (adoption-skill-cleaner T009) -- `nexus skills audit`.
//
// The audit composition logic lives in `core/skills/SkillAuditor.ts` so it is
// unit-testable without a CLI process. This surface only locates the live
// skill roots on disk, builds an in-memory catalog from them, and renders the
// report. Audit is strictly read-only (insight I-12): it never writes to
// `~/.nexus/` or mutates any persisted state.
// ---------------------------------------------------------------------------

async function loadSkillAuditor() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "skills", "SkillAuditor.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "SkillAuditor build artifact missing. Run `npm run build` before invoking `nexus skills audit` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadSkillCatalogModule() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "skills", "SkillCatalog.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "SkillCatalog build artifact missing. Run `npm run build` before invoking `nexus skills audit` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadModelRegistryModule() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "registry", "ModelRegistry.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "ModelRegistry build artifact missing. Run `npm run build` before invoking `nexus skills audit` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

/**
 * Minimal SKILL.md frontmatter parser (name + description). Mirrors the
 * single-line YAML subset that `modules/coding/skills/SkillLoader.ts` already consumes;
 * intentionally dependency-free since this runs in the plain-JS CLI.
 */
function parseSkillFrontmatter(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!m) return null;
  const meta = {};
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) meta[key] = val;
  }
  return { meta, body: (m[2] ?? "").trim() };
}

/** Recursively collect every `SKILL.md` path under `dir` (symlinks skipped). */
function walkSkillFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = joinPath(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkSkillFiles(full, out);
      continue;
    }
    if (entry.isFile() && entry.name === "SKILL.md") out.push(full);
  }
}

/**
 * Resolve the skill roots to audit. With `--skills-root <dir>` only that
 * directory is scanned (source `user`); otherwise the default trio is used:
 * the bundled built-in catalog, the user skills dir, and the active DevAI-Hub
 * tag (when one is pinned).
 */
function skillRootsFor(flags) {
  const override = typeof flags["skills-root"] === "string" ? flags["skills-root"] : null;
  if (override) return [{ dir: override, source: "user" }];

  const roots = [{ dir: resolvePath(__dirname, "..", "modules", "coding", "skills", "catalog"), source: "builtin" }];
  roots.push({ dir: joinPath(nexusHomeDir(), "skills", "user"), source: "user" });
  const hubRoot = joinPath(process.env.NEXUS_AI_HOME || joinPath(homedir(), ".nexus-ai"), "catalog");
  try {
    const manifest = JSON.parse(readFileSync(joinPath(hubRoot, "nexus-hub-version.json"), "utf8"));
    const relative = manifest.layout?.skills ?? "skills";
    // Treat malformed catalog metadata as unavailable, never as a path grant.
    if (typeof relative === "string" && !isAbsolute(relative) && !relative.split(/[\\/]/).includes("..")) {
      roots.push({ dir: joinPath(hubRoot, relative), source: "nexus-hub" });
    }
  } catch {
    // A missing Hub snapshot does not hide installed user or built-in skills.
  }
  return roots;
}

/** Build an in-memory catalog from the live on-disk skill roots. */
function buildLiveCatalog(flags, catalogMod) {
  const skills = [];
  for (const { dir, source } of skillRootsFor(flags)) {
    const files = [];
    walkSkillFiles(dir, files);
    for (const file of files) {
      let content;
      try {
        content = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const parsed = parseSkillFrontmatter(content);
      if (!parsed || !parsed.meta.name) continue;
      const name = parsed.meta.name;
      const description = parsed.meta.description ?? "";
      const contentHash = createHash("sha256").update(content).digest("hex");
      skills.push({
        id: catalogMod.canonicalSkillId(source, source === "user" ? dirname(file).split(/[\\/]/).pop() : name),
        displayName: name,
        path: file,
        provenance: { source, contentHash },
        frontmatter: { name, description },
        body: parsed.body,
      });
    }
  }
  return new catalogMod.InMemorySkillCatalog(skills);
}

export async function runSkillsAudit(flags, stdout = process.stdout, stderr = process.stderr) {
  const [auditorMod, catalogMod, registryMod] = await Promise.all([
    loadSkillAuditor(),
    loadSkillCatalogModule(),
    loadModelRegistryModule(),
  ]);

  const catalog = buildLiveCatalog(flags, catalogMod);
  if (catalog.list().length === 0) {
    stderr.write(
      "nexus skills audit: no skills loaded. Check the catalog root or run `nexus skills sync`.\n",
    );
    return 1;
  }

  const registry = new registryMod.InMemoryModelRegistry();
  registry.setActiveModel("gemma4:e4b");

  const opts = { catalog, modelRegistry: registry };
  if (typeof flags["context-tokens"] === "string") {
    const n = Number.parseInt(flags["context-tokens"], 10);
    if (Number.isFinite(n) && n > 0) opts.contextTokens = n;
  }
  if (typeof flags["budget-percent"] === "string") {
    const n = Number.parseFloat(flags["budget-percent"]);
    if (Number.isFinite(n) && n >= 0) opts.budgetPercent = n;
  }
  if (typeof flags.months === "string") {
    const n = Number.parseInt(flags.months, 10);
    if (Number.isFinite(n) && n > 0) opts.months = n;
  }

  // v1.3.0 Phase 6 (T018) -- P3 backlog flags.
  // `--by-root <name>` scopes every report section to one provenance source.
  if (typeof flags["by-root"] === "string") {
    const root = flags["by-root"];
    // v2.17.0 T050: catalog records say "nexus-hub"; "devai-hub" is the legacy alias.
    if (root !== "builtin" && root !== "user" && root !== "nexus-hub" && root !== "devai-hub") {
      stderr.write(
        `nexus skills audit: --by-root must be one of builtin, user, nexus-hub (got "${root}").\n`,
      );
      return 1;
    }
    opts.byRoot = root === "devai-hub" ? "nexus-hub" : root;
  }
  // `--deep-logs` extends the usage scan into the sessions archive + gz logs.
  if (flags["deep-logs"] === true || flags["deep-logs"] === "true") opts.deepLogs = true;

  // v1.3.0 Phase 4 (T013) -- wire the usage scan end-to-end. The Unused report
  // scans the session logs for the primary skill root (the `--skills-root`
  // override when given, otherwise the bundled built-in catalog, which holds
  // the bulk of the catalog). When `--by-root` is set, scan the matching root
  // so the Unused evidence aligns with the scoped report. `--sessions-root`
  // overrides the log root (used by tests for a hermetic scan); it otherwise
  // defaults to `~/.nexus/sessions/` inside `scanUsage`. Audit stays read-only.
  // v2.17.0 T050 (DF-261): the Unused scan spans every loaded root by
  // deriving its universe from the catalog itself; only an explicit
  // --skills-root still narrows it to that one folder.
  if (typeof flags["skills-root"] === "string") opts.skillsRoot = flags["skills-root"];
  else opts.scanLoadedRoots = true;
  if (typeof flags["sessions-root"] === "string") opts.sessionsRoot = flags["sessions-root"];

  const report = await auditorMod.auditSkills(opts);
  if (flags.json === true || flags.json === "true") {
    stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    stdout.write(auditorMod.formatAuditReport(report));
  }
  return 0;
}

// ---------------------------------------------------------------------------
// v1.4.0 Phase 5 (A6) -- `nexus doctor` stale-state inventory.
//
// The inventory logic lives in `core/diagnostics/DoctorReport.ts` so it is
// unit-testable without a CLI process. This surface only resolves the live
// paths (nexus home, legacy gemma home, skill roots), runs the read-only
// inventory, and renders. Doctor is read-only by contract (it never writes,
// moves, or deletes anything); `--migration-report` only widens how much
// per-entry detail the renderer surfaces.
// ---------------------------------------------------------------------------

async function loadDoctorReport() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "diagnostics", "DoctorReport.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "DoctorReport build artifact missing. Run `npm run build` before invoking `nexus doctor` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

/** Resolve the legacy `~/.gemma-code/` root, honoring NEXUS_HOME-style overrides. */
function legacyGemmaHomeDir() {
  return joinPath(homedir(), ".gemma-code");
}

export async function runDoctor(flags, stdout = process.stdout, stderr = process.stderr) {
  const mod = await loadDoctorReport();

  const home = typeof flags.home === "string" ? flags.home : nexusHomeDir();
  const legacyHome =
    typeof flags["legacy-home"] === "string" ? flags["legacy-home"] : legacyGemmaHomeDir();
  // Reuse the audit's skill-root resolver so duplicate-skill detection spans
  // the same builtin / user / devai-hub trio (or the --skills-root override).
  const skillRoots = skillRootsFor(flags);

  const inputs = {
    nexusHome: home,
    legacyGemmaHome: legacyHome,
    skillRoots,
    migrationReport: flags["migration-report"] === true || flags["migration-report"] === "true",
  };
  if (typeof flags["stale-days"] === "string") {
    const n = Number.parseInt(flags["stale-days"], 10);
    if (Number.isFinite(n) && n >= 0) inputs.staleCacheDays = n;
  }

  const report = mod.buildDoctorReport(inputs);
  if (flags.json === true || flags.json === "true") {
    stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    stdout.write(mod.formatDoctorReport(report));
  }
  // Doctor is diagnostic, not a gate: it always exits 0 (a clean report and a
  // report full of warnings both succeed). Errors loading the artifact throw.
  return 0;
}

// ---------------------------------------------------------------------------
// v1.6.0 Phase 2 (A4) -- `nexus trace export` standalone trace viewer.
//
// The serialization logic lives in
// `modules/coding/observability/TraceHtmlExport.ts` so it is unit-tested
// without spawning a CLI process. This surface only opens the local trace
// store, fetches the requested trace, serializes it to a self-contained HTML
// file, and writes it. Local-only: it reads a SQLite trace DB and writes one
// HTML file; no network, no telemetry.
// ---------------------------------------------------------------------------

async function loadCompiled(relParts, label) {
  const compiled = resolvePath(__dirname, "..", "out", ...relParts);
  if (!existsSync(compiled)) {
    throw new Error(
      `${label} build artifact missing. Run \`npm run build\` before invoking \`nexus trace export\` from source.`,
    );
  }
  return import(pathToFileURL(compiled).href);
}

export async function runCodeAction(flags, stdout = process.stdout, stderr = process.stderr) {
  const invalid = (message) => { stderr.write(`nexus code run: ${message}\n`); return 2; };
  if (flags.enabled !== true && flags.enabled !== "true") return invalid("explicit --enabled opt-in is required.");
  if (typeof flags.source !== "string" || !flags.source.trim()) return invalid("--source is required.");
  if (flags.language !== undefined && !["javascript", "query"].includes(flags.language)) return invalid("--language must be javascript or query.");
  const { runCodeAsAction } = await loadCompiled(["core", "project", "codeAsAction.js"], "code-as-action");
  let data;
  try {
    data = flags.data === undefined ? {} : JSON.parse(String(flags.data));
  } catch {
    return invalid("--data must contain a JSON object.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return invalid("--data must contain a JSON object.");
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    const result = await runCodeAsAction({
      source: typeof flags.source === "string" ? flags.source : "",
      enabled: flags.enabled === true || flags.enabled === "true",
      language: flags.language ?? "javascript", data, signal: controller.signal,
    });
    if (!result.ok) {
      stderr.write(`nexus code run: ${result.output ?? `execution refused (${result.deny})`}\n`);
      return result.deny === "invalid" ? 2 : 1;
    }
    if (wantsJsonOutput(flags)) writeJsonValue(stdout, result);
    else stdout.write(`${result.output ?? "null"}\n`);
    return 0;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

// ---------------------------------------------------------------------------
// v1.12.0 Phase 2 (adoption-ecosystem-2026-07 L1 / EM005) -- `nexus skills
// optimize` surfaces the v1.7.0 bounded-edit skill optimizer through the CLI.
//
// It loads the compiled composition root (HeadlessOptimizerFactory), builds a
// live skill catalog off disk, loads the target skill, splits the golden corpus
// into the optimizer-visible train/validation splits (the test split is never
// reachable), and runs the loop against the local Ollama backend. The
// human-approval-before-overwrite gate is carried intact: the default (no
// `--apply`) uses the deny-all gate (proposes but never writes); `--apply`
// prompts per accepted edit via readline; `--apply --yes` auto-approves for
// automation. Local-only; no outbound call beyond the local Ollama backend.
// ---------------------------------------------------------------------------

/** An interactive readline approval gate: prints the proposed edit and asks y/N per overwrite. */
function makeReadlineApprovalGate(input, output) {
  return {
    async requestApproval(request) {
      output.write(`\n--- proposed edit to ${request.skillId} ---\n`);
      output.write(`file: ${request.skillPath}\n`);
      output.write(`${request.diff}\n`);
      const rl = createInterface({ input, output });
      try {
        const answer = await new Promise((resolve) => {
          rl.question("Apply this edit? [y/N] ", resolve);
        });
        return /^y(es)?$/i.test(String(answer).trim());
      } finally {
        rl.close();
      }
    },
  };
}

export async function runSkillsOptimize(args, stdout = process.stdout, stderr = process.stderr) {
  const flags = args.flags;
  const skillId =
    (Array.isArray(args.positional) && args.positional[0]) ||
    (typeof flags.skill === "string" ? flags.skill : null);
  if (!skillId) {
    stderr.write("nexus skills optimize: a skill id is required (nexus skills optimize <id> [--apply])\n");
    return 2;
  }
  const apply = flags.apply === true;
  const autoYes = flags.yes === true;
  const model = typeof flags.model === "string" ? flags.model : "gemma4:e4b";
  const maxRoundsRaw = Number(flags["max-rounds"]);
  const maxRounds = Number.isFinite(maxRoundsRaw) && maxRoundsRaw >= 1 ? Math.floor(maxRoundsRaw) : 3;

  const [catalogMod, splitMod, factoryMod, bufferMod, storeMod, llmMod] = await Promise.all([
    loadSkillCatalogModule(),
    loadCompiled(["modules", "coding", "evaluation", "goldenSplit.js"], "goldenSplit"),
    loadCompiled(["modules", "coding", "skilloptimizer", "HeadlessOptimizerFactory.js"], "HeadlessOptimizerFactory"),
    loadCompiled(["core", "memory", "RejectedEditBuffer.js"], "RejectedEditBuffer"),
    loadCompiled(["core", "memory", "ArtifactStore.js"], "ArtifactStore"),
    loadCompiled(["modules", "coding", "llm", "OllamaClient.js"], "OllamaClient"),
  ]);

  const catalog = buildLiveCatalog(flags, catalogMod);
  let target;
  try {
    target = await catalog.load(skillId);
  } catch {
    stderr.write(`nexus skills optimize: unknown skill id "${skillId}" (run \`nexus skills audit\` to list ids)\n`);
    return 2;
  }

  const tasksDir = resolvePath(__dirname, "..", "tests", "golden", "tasks");
  let visible;
  try {
    visible = splitMod.loadOptimizerVisibleTasks(tasksDir);
  } catch (err) {
    stderr.write(`nexus skills optimize: failed to load golden tasks: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const train = visible.filter((t) => t.split === "train");
  const validation = visible.filter((t) => t.split === "validation");
  if (train.length === 0 || validation.length === 0) {
    stderr.write(
      `nexus skills optimize: need both train and validation golden tasks (found ${train.length} train / ${validation.length} validation)\n`,
    );
    return 1;
  }

  const snapshotRoot = resolvePath(__dirname, "..", "tests", "golden", "snapshots");
  const catalogRoot = dirname(target.path);
  const optDir = joinPath(nexusHomeDir(), "skilloptimizer");
  mkdirSync(optDir, { recursive: true });
  const store = new storeMod.ArtifactStore(joinPath(optDir, "artifacts"));
  const buffer = new bufferMod.RejectedEditBuffer(store, joinPath(optDir, "rejected-index.json"));

  let approvalGate;
  if (!apply) approvalGate = factoryMod.autoDenyApprovalGate;
  else if (autoYes) approvalGate = factoryMod.autoApproveApprovalGate;
  else approvalGate = makeReadlineApprovalGate(process.stdin, stdout);

  const optimizer = factoryMod.createHeadlessSkillOptimizer({
    llm: llmMod.createOllamaClient(),
    model,
    snapshotRoot,
    catalogRoot,
    buffer,
    approvalGate,
    config: { maxRounds, learningRate: { maxOps: 3, maxChangedChars: 400 } },
  });

  const modeLabel = !apply ? "dry-run" : autoYes ? "apply --yes" : "apply (will prompt)";
  const optimizeBanner = `nexus skills optimize: ${skillId} [${modeLabel}] model=${model} rounds<=${maxRounds} (${train.length} train / ${validation.length} validation)\n`;
  if (wantsJsonOutput(flags)) stderr.write(optimizeBanner);
  else stdout.write(optimizeBanner);

  let result;
  try {
    result = await optimizer.optimize({ target, train, validation });
  } catch (err) {
    stderr.write(`nexus skills optimize: run failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, result);
    return 0;
  }
  for (const r of result.rounds) {
    stdout.write(`  round ${r.round}: ${r.outcome} - ${r.reason}\n`);
  }
  stdout.write(
    `nexus skills optimize: ${result.appliedCount} applied, ${result.acceptedCount} accepted, ${result.rejectedCount} rejected (stop: ${result.stopReason})\n`,
  );
  if (!apply && result.acceptedCount > 0) {
    stdout.write("  dry-run: no files written; re-run with --apply to review and apply each edit\n");
  }
  return 0;
}

// ---------------------------------------------------------------------------
// v1.12.0 Phase 2 (adoption-ecosystem-2026-07 L1 / EM.P2.B) -- `nexus skills
// frontier` surfaces the v1.7.0 GEPA/EvoSkill Pareto-frontier candidate manager.
//
// Produces candidates (seeded from failing train tasks), scores each across the
// diverse task set via the rollout body-override, keeps the non-dominated
// (Pareto) set under a hard candidate cap, and surfaces the winner for approval
// -- never auto-merging. Same guardrail model as `skills optimize`: dry-run
// default (deny gate: ranks but never promotes), `--apply` prompts per winner,
// `--apply --yes` auto-approves. Local-only.
// ---------------------------------------------------------------------------

export async function runSkillsFrontier(args, stdout = process.stdout, stderr = process.stderr) {
  const flags = args.flags;
  const skillId =
    (Array.isArray(args.positional) && args.positional[0]) ||
    (typeof flags.skill === "string" ? flags.skill : null);
  if (!skillId) {
    stderr.write("nexus skills frontier: a skill id is required (nexus skills frontier <id> [--apply])\n");
    return 2;
  }
  const apply = flags.apply === true;
  const autoYes = flags.yes === true;
  const model = typeof flags.model === "string" ? flags.model : "gemma4:e4b";
  const maxCandRaw = Number(flags["max-candidates"]);
  const maxCandidates = Number.isFinite(maxCandRaw) && maxCandRaw >= 1 ? Math.floor(maxCandRaw) : 3;

  const [catalogMod, splitMod, factoryMod, llmMod] = await Promise.all([
    loadSkillCatalogModule(),
    loadCompiled(["modules", "coding", "evaluation", "goldenSplit.js"], "goldenSplit"),
    loadCompiled(["modules", "coding", "skilloptimizer", "HeadlessOptimizerFactory.js"], "HeadlessOptimizerFactory"),
    loadCompiled(["modules", "coding", "llm", "OllamaClient.js"], "OllamaClient"),
  ]);

  const catalog = buildLiveCatalog(flags, catalogMod);
  let target;
  try {
    target = await catalog.load(skillId);
  } catch {
    stderr.write(`nexus skills frontier: unknown skill id "${skillId}" (run \`nexus skills audit\` to list ids)\n`);
    return 2;
  }

  const tasksDir = resolvePath(__dirname, "..", "tests", "golden", "tasks");
  let visible;
  try {
    visible = splitMod.loadOptimizerVisibleTasks(tasksDir);
  } catch (err) {
    stderr.write(`nexus skills frontier: failed to load golden tasks: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const train = visible.filter((t) => t.split === "train");
  const validation = visible.filter((t) => t.split === "validation");
  if (train.length === 0 || validation.length === 0) {
    stderr.write(
      `nexus skills frontier: need both train and validation golden tasks (found ${train.length} train / ${validation.length} validation)\n`,
    );
    return 1;
  }

  let approvalGate;
  if (!apply) approvalGate = factoryMod.autoDenyApprovalGate;
  else if (autoYes) approvalGate = factoryMod.autoApproveApprovalGate;
  else approvalGate = makeReadlineApprovalGate(process.stdin, stdout);

  const modeLabel = !apply ? "dry-run" : autoYes ? "apply --yes" : "apply (will prompt)";
  const frontierBanner = `nexus skills frontier: ${skillId} [${modeLabel}] model=${model} candidates<=${maxCandidates} (${train.length} train / ${validation.length} validation)\n`;
  if (wantsJsonOutput(flags)) stderr.write(frontierBanner);
  else stdout.write(frontierBanner);

  let result;
  try {
    const frontier = await factoryMod.createHeadlessCandidateFrontier({
      llm: llmMod.createOllamaClient(),
      model,
      snapshotRoot: resolvePath(__dirname, "..", "tests", "golden", "snapshots"),
      skill: { id: target.id, path: target.path, body: target.body },
      train,
      validation,
      approvalGate,
      maxCandidates,
      budget: { maxOps: 3, maxChangedChars: 400 },
      workspaceRoot: resolvePath(__dirname, ".."),
    });
    result = await frontier.evolve();
  } catch (err) {
    stderr.write(`nexus skills frontier: run failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, result);
    return 0;
  }
  stdout.write(
    `nexus skills frontier: ${result.evaluated.length} evaluated, ${result.population.length} retained, ${result.frontier.length} on the Pareto frontier${result.winnerId ? `, winner ${result.winnerId}` : ""} (approved: ${result.approved}, promoted: ${result.promoted})\n`,
  );
  if (!apply && result.winnerId) {
    stdout.write("  dry-run: nothing promoted; re-run with --apply to review and merge the winner\n");
  }
  return 0;
}

// ---------------------------------------------------------------------------
// v1.7.0 SO001.P1.B -- `nexus golden run` live golden-task runner.
//
// Loads the compiled TS-native GoldenTaskRunner (Phase 1) + the vscode-free
// HeadlessAgentDriver (SO001.P1.A) and runs the golden corpus. `--mode dry`
// (default) evaluates each task's snapshot against its success_criteria with
// no agent (offline, CI-safe); `--mode live` drives the real headless agent
// against a fresh snapshot copy via the local Ollama backend. Local-only.
// ---------------------------------------------------------------------------

export async function runGoldenRun(flags, stdout = process.stdout, stderr = process.stderr) {
  const mode = flags.mode === "live" ? "live" : "dry";
  const tasksDir = resolvePath(__dirname, "..", "tests", "golden", "tasks");
  const snapshotRoot = resolvePath(__dirname, "..", "tests", "golden", "snapshots");

  // v2.14.0 T013: optional sampler options, per-turn metrics and a codec
  // override for trial models. Each is validated before any task runs, and before the compiled
  // runner loads, so a bad flag exits 2 even without a build.
  if (flags.metrics === true || flags.options === true || flags["tool-format"] === true) {
    stderr.write("nexus golden run: --options, --metrics and --tool-format need a value.\n");
    return 2;
  }
  let llmOptions;
  if (typeof flags.options === "string") {
    try {
      llmOptions = loadGoldenOptions(flags.options);
    } catch (err) {
      stderr.write(`nexus golden run: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
  }
  const toolFormat = typeof flags["tool-format"] === "string" ? flags["tool-format"] : undefined;
  if (toolFormat !== undefined) {
    const formats = await loadCompiled(["modules", "coding", "llm", "ToolCallFormat.js"], "ToolCallFormat");
    if (!formats.TOOL_FORMAT_NAMES.includes(toolFormat)) {
      stderr.write(`nexus golden run: unknown --tool-format "${toolFormat}".\n`);
      return 2;
    }
  }
  const metricsPath = typeof flags.metrics === "string" ? flags.metrics : undefined;

  const [runnerMod, loaderMod] = await Promise.all([
    loadCompiled(["modules", "coding", "evaluation", "GoldenTaskRunner.js"], "GoldenTaskRunner"),
    loadCompiled(["modules", "coding", "evaluation", "goldenTaskLoader.js"], "goldenTaskLoader"),
  ]);

  let tasks;
  try {
    tasks = loaderMod.loadAllGoldenTasks(tasksDir);
  } catch (err) {
    stderr.write(
      `nexus golden run: failed to load tasks from ${tasksDir}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
  if (typeof flags.task === "string") {
    tasks = tasks.filter((t) => t.id === flags.task);
    if (tasks.length === 0) {
      stderr.write(`nexus golden run: no task with id "${flags.task}".\n`);
      return 1;
    }
  }


  const options = { mode, snapshotRoot, initGit: false };
  const model = typeof flags.model === "string" ? flags.model : "gemma4:e4b";
  let metrics = null;
  if (mode === "live") {
    const [driverMod, llmMod] = await Promise.all([
      loadCompiled(["modules", "coding", "runtime", "HeadlessAgentDriver.js"], "HeadlessAgentDriver"),
      // v2.14.0 T013: the vscode-free client. `OllamaClient.js` imports the
      // extension's settings module, so a live run outside VS Code failed with
      // "Cannot find module 'vscode'" before any task ran.
      loadCompiled(["modules", "coding", "llm", "headlessOllamaClient.js"], "headlessOllamaClient"),
    ]);
    const llm = llmMod.createHeadlessOllamaClient();
    if (metricsPath) metrics = createMetricsCollector({ model, baseUrl: llmMod.resolveHeadlessOllamaUrl() });
    options.driver = new driverMod.HeadlessAgentDriver({
      llm: metrics ? metrics.wrapLlm(llm) : llm,
      model,
      ...(llmOptions ? { llmOptions } : {}),
      ...(toolFormat ? { toolFormat } : {}),
      ...(metrics ? { onEvent: (event) => metrics.onEvent(event) } : {}),
      // v2.17.0 T099: each task runs in a throwaway snapshot copy, so file
      // edits and terminal commands inside that copy are approved; everything
      // else stays refused (no approval host can prompt here).
      workspaceApproval: { terminal: true },
    });
  }

  let passed = 0;
  const rows = [];
  for (const spec of tasks) {
    metrics?.beginTask(spec.id);
    let result;
    try {
      const run = () => runnerMod.runGoldenTask(spec, options);
      result = await (metrics ? metrics.runAttempt(run) : run());
    } finally {
      metrics?.endTask(result ?? { passed: false, failures: ["Golden task aborted before a result"] });
    }
    if (result.passed) passed += 1;
    rows.push({ id: spec.id, passed: result.passed, failures: result.failures });
    if (!wantsJsonOutput(flags)) {
      const detail = result.failures.length > 0 ? ` -- ${result.failures[0]}` : "";
      stdout.write(`${result.passed ? "PASS" : "FAIL"} ${spec.id}${detail}\n`);
    }
  }
  if (metricsPath) {
    const report = metrics
      ? metrics.report({ model, mode, options: llmOptions ?? null, toolFormat: toolFormat ?? null, passed, total: tasks.length })
      : { schemaVersion: 1, model, mode, status: "not_measured", reason: "metrics need --mode live", tasks: [] };
    writeFileSync(metricsPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (wantsJsonOutput(flags)) {
    writeJsonLines(stdout, rows);
    stderr.write(`nexus golden run: ${passed}/${tasks.length} passed (${mode} mode)\n`);
  } else {
    stdout.write(`nexus golden run: ${passed}/${tasks.length} passed (${mode} mode)\n`);
  }
  return passed === tasks.length ? 0 : 1;
}

export async function runTraceExport(flags, stdout = process.stdout, stderr = process.stderr) {
  const traceId = typeof flags.trace === "string" ? flags.trace : null;
  const out = typeof flags.out === "string" ? flags.out : null;
  const db = typeof flags.db === "string" ? flags.db : null;
  if (!traceId) {
    stderr.write("nexus trace export: --trace <id> is required.\n");
    return 2;
  }
  if (!out) {
    stderr.write("nexus trace export: --out <file> is required.\n");
    return 2;
  }
  if (!db) {
    stderr.write(
      "nexus trace export: --db <path> is required (the SQLite trace store; the desktop app stores it under its global storage dir).\n",
    );
    return 2;
  }
  if (!existsSync(db)) {
    stderr.write(`nexus trace export: trace database not found: ${db}\n`);
    return 2;
  }

  // Use the vscode-free reader (not TraceStore): TraceStore pulls in the
  // vscode-coupled logger via secureDbPermissions and cannot load in a plain
  // Node CLI. The reader opens the SQLite store read-only.
  const [{ readExportableTrace }, { serializeTraceToHtml }] = await Promise.all([
    loadCompiled(["modules", "coding", "observability", "TraceDbReader.js"], "TraceDbReader"),
    loadCompiled(["modules", "coding", "observability", "TraceHtmlExport.js"], "TraceHtmlExport"),
  ]);

  const trace = readExportableTrace(db, traceId);
  if (!trace) {
    stderr.write(`nexus trace export: no trace with id "${traceId}" in ${db}\n`);
    return 1;
  }
  const options = {};
  if (typeof flags.title === "string") options.title = flags.title;
  const html = serializeTraceToHtml(trace, options);
  const absolute = isAbsolute(out) ? out : resolvePath(process.cwd(), out);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, html, "utf8");
  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, { ok: true, spanCount: trace.spanCount, path: absolute });
  } else {
    stdout.write(`nexus trace export: wrote ${trace.spanCount} span(s) to ${absolute}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// v1.1.0 Phase 6 -- `nexus memory` subcommand surface.
//
// The CLI keeps the heavy lifting in `core/memory/MemoryAudit.ts`,
// `core/memory/MemoryExport.ts`, and `core/memory/DecaySweep.ts` so the
// formatters / parsers can be unit-tested without spawning a process.
//
// Audit/export/import default to the canonical persistent owner. Explicit
// --source (audit/export) and --replay (import) retain captured JSONL replay
// without silently replacing a missing live database. Decay still uses its
// documented captured corpus; it has a separate implementation owner.
// ---------------------------------------------------------------------------

const EXPORTS_DIRNAME = "exports";

function nexusHomeDir() {
  const override = process.env["NEXUS_HOME"];
  if (override && override.length > 0) return override;
  return joinPath(homedir(), ".nexus");
}

function exportsRoot() {
  return joinPath(nexusHomeDir(), EXPORTS_DIRNAME);
}

async function loadMemoryAudit() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "memory", "MemoryAudit.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "MemoryAudit build artifact missing. Run `npm run build` before invoking `nexus memory audit` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadMemoryAuditLog() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "memory", "MemoryAuditLog.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "MemoryAuditLog build artifact missing. Run `npm run build` before invoking the memory CLI from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadMemoryExport() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "memory", "MemoryExport.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "MemoryExport build artifact missing. Run `npm run build` before invoking `nexus memory export` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadDecaySweep() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "memory", "DecaySweep.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "DecaySweep build artifact missing. Run `npm run build` before invoking `nexus memory decay` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadFileCompressor() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "memory", "FileCompressor.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "FileCompressor build artifact missing. Run `npm run build` before invoking `nexus memory compress` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

async function loadLocalEmbedder() {
  const compiled = resolvePath(__dirname, "..", "out", "core", "memory", "LocalEmbedder.js");
  if (!existsSync(compiled)) {
    throw new Error(
      "LocalEmbedder build artifact missing. Run `npm run build` before invoking `nexus memory compress` from source.",
    );
  }
  return import(pathToFileURL(compiled).href);
}

/**
 * Read a JSONL file and return the rows as a plain array. Lines that fail
 * to parse are reported on stderr but do not abort the read (matches the
 * tolerance the import sink applies in MemoryExport.importFromJsonl).
 */
function readJsonl(path, stderr = process.stderr) {
  const raw = readFileSync(path, "utf8");
  const out = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.trim().length === 0) continue;
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      stderr.write(
        `nexus memory: malformed JSONL on line ${i + 1} of ${path}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  return out;
}

export async function runMemoryAudit(flags, stdout = process.stdout, stderr = process.stderr) {
  try {
  const sourcePath = typeof flags.source === "string" ? flags.source : null;
  if (flags.source !== undefined && !sourcePath) throw new Error("--source requires an explicit replay path");
  if (sourcePath && !existsSync(sourcePath)) {
    stderr.write(`nexus memory audit: source not found: ${sourcePath}\n`);
    return 2;
  }
  const [{ formatAuditTable, formatAuditJsonl, parseSinceFlag }, { InMemoryAuditLog, MemoryAuditFilterSchema, normalizeMemoryAuditRow }] =
    await Promise.all([loadMemoryAudit(), loadMemoryAuditLog()]);
  const filter = {};
  for (const key of ["since", "until", "tier", "scope", "session", "op", "limit", "format"]) {
    if (flags[key] !== undefined && typeof flags[key] !== "string") throw new Error(`--${key} requires a value`);
  }
  if (typeof flags.since === "string") {
    const sinceMs = parseSinceFlag(flags.since);
    if (sinceMs === null) {
      stderr.write(`nexus memory audit: unparseable --since value "${flags.since}"\n`);
      return 2;
    }
    filter.sinceMs = sinceMs;
  }
  if (typeof flags.until === "string") {
    const untilMs = parseSinceFlag(flags.until);
    if (untilMs === null) throw new Error("unparseable --until value");
    filter.untilMs = untilMs;
  }
  if (typeof flags.tier === "string") filter.tier = flags.tier;
  if (typeof flags.session === "string") filter.sessionId = flags.session;
  if (typeof flags.op === "string") filter.op = flags.op;
  if (typeof flags.scope === "string") filter.scopeId = flags.scope;
  if (typeof flags.limit === "string") {
    if (!/^[1-9][0-9]*$/.test(flags.limit)) throw new Error("--limit must be a positive integer");
    filter.limit = Number(flags.limit);
  }
  const checkedFilter = MemoryAuditFilterSchema.parse(filter);
  const explicitFormat = typeof flags.format === "string" ? flags.format : null;
  if (explicitFormat && !["table", "json", "jsonl"].includes(explicitFormat)) throw new Error("--format must be table, json or jsonl");
  let filtered;
  if (sourcePath) {
    const rows = readJsonl(sourcePath, stderr).map(normalizeMemoryAuditRow);
    const log = new InMemoryAuditLog(Math.max(rows.length, 1));
    for (const row of rows) log.append(row);
    filtered = log.query({ ...checkedFilter, scopeId: checkedFilter.scopeId ?? null });
  } else {
    const dbPath = joinPath(nexusHomeDir(), "memory.db");
    if (!existsSync(dbPath)) throw new Error(`live memory database not found: ${dbPath}. Open Nexus to initialize memory, or use --source for explicit JSONL replay`);
    const compiled = resolvePath(__dirname, "..", "out", "modules", "coding", "storage", "MemoryStore.js");
    if (!existsSync(compiled)) throw new Error("MemoryStore build artifact missing. Run npm run build before querying live memory");
    const { MemoryStore } = await import(pathToFileURL(compiled).href);
    const store = new MemoryStore(dbPath, null);
    try { filtered = store.queryAudit(checkedFilter); } finally { store.close(); }
  }
  const json = wantsJsonOutput(flags);
  if (json && explicitFormat && explicitFormat !== "json" && explicitFormat !== "jsonl") {
    stderr.write(`nexus memory audit: --format ${explicitFormat} overrides --json\n`);
    stdout.write(formatAuditTable(filtered) + (filtered.length > 0 ? "\n" : ""));
    return 0;
  }
  if (json || explicitFormat === "json" || explicitFormat === "jsonl") {
    stdout.write(formatAuditJsonl(filtered));
  } else {
    stdout.write(formatAuditTable(filtered) + (filtered.length > 0 ? "\n" : ""));
  }
  return 0;
  } catch (error) {
    stderr.write(`nexus memory audit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

async function loadMemoryTransferModule(relative) {
  const compiled = resolvePath(__dirname, "..", "out", ...relative.split("/"));
  if (!existsSync(compiled)) throw new Error("Memory transfer build artifact missing. Run npm run build before using live transfer");
  return import(pathToFileURL(compiled).href);
}

async function memoryTransferPath(value) {
  if (typeof value !== "string" || !value || value.includes(String.fromCharCode(0))) throw new Error("Transfer requires an explicit file path");
  const { resolveInsideRoots } = await loadMemoryTransferModule("core/storage/pathBoundary.js");
  const absolute = isAbsolute(value) ? value : resolvePath(process.cwd(), value);
  try { return resolveInsideRoots(absolute, [exportsRoot()]); }
  catch { throw new Error("Memory transfer path traversal guard: file must resolve inside the profile exports directory"); }
}

function readBoundedMemoryText(file, maximum) {
  const fd = openSync(file, "r");
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Memory transfer input must be a regular file");
    const buffer = Buffer.alloc(maximum + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (!read) break;
      total += read;
    }
    if (total > maximum) throw new Error("Memory transfer input exceeds 32 MiB");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total)); }
    catch { throw new Error("Memory transfer input is not valid UTF-8"); }
  } finally { closeSync(fd); }
}

function writeMemoryTransferFile(file, text, maximum) {
  if (Buffer.byteLength(text, "utf8") > maximum) throw new Error("Memory transfer output exceeds 32 MiB");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = joinPath(dirname(file), `.memory-transfer-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try { writeFileSync(fd, text, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
    linkSync(temporary, file);
  } finally { if (created) unlinkSync(temporary); }
}

function memoryTransferScope(flags, validate, required) {
  if (flags.root !== undefined && flags.root !== true) throw new Error("--root is a boolean flag");
  if (flags.scope !== undefined && typeof flags.scope !== "string") throw new Error("--scope requires an explicit ID");
  if (flags.root === true && flags.scope !== undefined) throw new Error("Choose --scope or --root, not both");
  if (required && flags.root !== true && flags.scope === undefined) throw new Error("Memory import requires an explicit destination: --scope <id> or --root");
  return validate(flags.scope ?? null);
}

async function openLiveMemoryTransferStore() {
  const dbPath = joinPath(nexusHomeDir(), "memory.db");
  if (!existsSync(dbPath)) throw new Error(`live memory database not found: ${dbPath}. Open Nexus to initialize memory`);
  const { MemoryStore } = await loadMemoryTransferModule("modules/coding/storage/MemoryStore.js");
  return new MemoryStore(dbPath, null);
}

export async function runMemoryExport(flags, stdout = process.stdout, stderr = process.stderr) {
  try {
    if (flags.source !== undefined) {
      if (typeof flags.source !== "string") throw new Error("--source requires an explicit replay path");
      return await runMemoryReplayExport(flags, stdout, stderr);
    }
    const transfer = await loadMemoryTransferModule("core/memory/MemoryTransfer.js");
    const scopeId = memoryTransferScope(flags, transfer.validateTransferScope, false);
    const absolute = await memoryTransferPath(flags.out);
    if (flags.tier !== undefined && flags.tier !== "semantic") throw new Error("Live transfer includes semantic memory only; working, episodic and graph are excluded");
    let since;
    if (flags.since !== undefined) {
      if (typeof flags.since !== "string" || !Number.isSafeInteger(Date.parse(flags.since)) || Date.parse(flags.since) < 0) throw new Error("unparseable --since value");
      since = Date.parse(flags.since);
    }
    const store = await openLiveMemoryTransferStore();
    let bundle;
    try { bundle = store.exportMemoryTransfer(scopeId, since); } finally { store.close(); }
    writeMemoryTransferFile(absolute, transfer.serializeMemoryTransfer(bundle), transfer.MAX_MEMORY_TRANSFER_BYTES);
    const result = { ok: true, mode: "live", rowCount: bundle.rows.length, path: absolute, partial: true, includedTiers: bundle.header.includedTiers, excludedTiers: bundle.header.excludedTiers, scopeId };
    if (wantsJsonOutput(flags)) writeJsonValue(stdout, result);
    else stdout.write(`nexus memory export: wrote ${result.rowCount} semantic row(s) to ${absolute}; partial export excludes working, episodic and graph\n`);
    return 0;
  } catch (error) { stderr.write(`nexus memory export: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
}

export async function runMemoryImport(flags, stdout = process.stdout, stderr = process.stderr) {
  try {
    if (flags.replay !== undefined) {
      if (flags.replay !== true || flags.apply !== undefined || flags.yes !== undefined) throw new Error("--replay is forensic-only and cannot authorize live writes");
      return await runMemoryReplayImport(flags, stdout, stderr);
    }
    if (flags.out !== undefined || flags.source !== undefined) throw new Error("Live import does not write a replay file; use --replay for forensic replay");
    for (const key of ["apply", "yes"]) if (flags[key] !== undefined && flags[key] !== true) throw new Error(`--${key} is a boolean flag`);
    if (flags.yes && !flags.apply) throw new Error("--yes requires --apply");
    const transfer = await loadMemoryTransferModule("core/memory/MemoryTransfer.js");
    const scopeId = memoryTransferScope(flags, transfer.validateTransferScope, true);
    const file = await memoryTransferPath(flags.in);
    const bundle = transfer.parseMemoryTransfer(readBoundedMemoryText(file, transfer.MAX_MEMORY_TRANSFER_BYTES));
    if (bundle.header.scopeId !== scopeId) throw new Error("Transfer scope differs from the explicit destination scope");
    const store = await openLiveMemoryTransferStore();
    try {
      const preview = store.previewMemoryTransfer(bundle, scopeId);
      let authorized = false;
      if (flags.apply) {
        if (flags.yes) authorized = true;
        else {
          if (!process.stdin.isTTY) throw new Error("Interactive import confirmation requires a terminal; use --apply --yes for explicit unattended authorization");
          const rl = createInterface({ input: process.stdin, output: stderr });
          try {
            const answer = await new Promise(resolve => rl.question(`Import ${preview.rowCount} semantic rows into ${scopeId ?? "root"}? Existing IDs are preserved, imported claims remain unverified, and other layers are excluded. Apply? [y/N] `, resolve));
            authorized = /^y(es)?$/i.test(String(answer).trim());
          } finally { rl.close(); }
        }
      }
      const imported = authorized ? store.importMemoryTransfer(bundle, { scopeId, expectedVersion: preview.version, authorized }) : 0;
      const result = { mode: "live", dryRun: !authorized, imported, previewRows: preview.rowCount, skipped: 0, errors: 0, scopeId, partial: true, includedTiers: preview.includedTiers, excludedTiers: preview.excludedTiers, provenanceTrust: "unverified-assertions" };
      if (wantsJsonOutput(flags)) writeJsonValue(stdout, result);
      else stdout.write(`nexus memory import: ${authorized ? `imported ${imported}` : `previewed ${preview.rowCount}; no writes`} semantic row(s); working, episodic and graph excluded\n`);
      return 0;
    } finally { store.close(); }
  } catch (error) { stderr.write(`nexus memory import: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
}

function memoryReplayRows(text) {
  return text.split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
    try { return JSON.parse(line); } catch { throw new Error(`Invalid JSON on replay line ${index + 1}`); }
  });
}

async function runMemoryReplayExport(flags, stdout = process.stdout, stderr = process.stderr) {
  const out = typeof flags.out === "string" ? flags.out : null;
  if (!out) {
    stderr.write("nexus memory export: --out <file> is required.\n");
    return 2;
  }
  const source = typeof flags.source === "string" ? flags.source : null;
  if (!source) {
    stderr.write(
      "nexus memory export: replay requires --source <jsonl>.\n",
    );
    return 2;
  }

  const [{ exportToJsonl }, { MAX_MEMORY_TRANSFER_BYTES }] = await Promise.all([loadMemoryExport(), loadMemoryTransferModule("core/memory/MemoryTransfer.js")]);
  const absolute = await memoryTransferPath(out);
  const rows = memoryReplayRows(readBoundedMemoryText(await memoryTransferPath(source), MAX_MEMORY_TRANSFER_BYTES));
  const filter = {};
  if (typeof flags.tier === "string") {
    filter.tiers = flags.tier.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  }
  if (typeof flags.scope === "string") filter.scopeId = flags.scope;
  if (typeof flags.since === "string") {
    const ms = Date.parse(flags.since);
    if (Number.isFinite(ms)) filter.sinceMs = ms;
  }

  const inMemorySource = {
    list(f) {
      const tiers = f.tiers ? new Set(f.tiers) : null;
      const out = [];
      for (const row of rows) {
        if (tiers && !tiers.has(row.tier)) continue;
        if (f.scopeId !== undefined && row.scopeId !== f.scopeId) continue;
        if (f.sinceMs !== undefined && (row.createdAt ?? 0) < f.sinceMs) continue;
        out.push(row);
      }
      return out;
    },
  };

  const result = exportToJsonl(inMemorySource, filter);
  writeMemoryTransferFile(absolute, result.text, MAX_MEMORY_TRANSFER_BYTES);
  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, { ok: true, mode: "replay", liveMemoryRead: false, rowCount: result.rowCount, path: absolute });
  } else {
    stdout.write(`nexus memory export: replayed ${result.rowCount} captured row(s) to ${absolute}; live memory was not read\n`);
  }
  return 0;
}

async function runMemoryReplayImport(flags, stdout = process.stdout, stderr = process.stderr) {
  const inPath = typeof flags.in === "string" ? flags.in : null;
  if (!inPath) {
    stderr.write("nexus memory import: --in <file> is required.\n");
    return 2;
  }
  if (!existsSync(inPath)) {
    stderr.write(`nexus memory import: file not found: ${inPath}\n`);
    return 2;
  }
  const [{ importFromJsonl }, { MAX_MEMORY_TRANSFER_BYTES }] = await Promise.all([loadMemoryExport(), loadMemoryTransferModule("core/memory/MemoryTransfer.js")]);
  const text = readBoundedMemoryText(await memoryTransferPath(inPath), MAX_MEMORY_TRANSFER_BYTES);
  const imported = [];
  const sink = {
    upsert(row) {
      imported.push(row);
    },
  };
  const result = importFromJsonl(text, sink);
  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, {
      mode: "replay", liveMemoryWritten: false,
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors.length,
    });
  } else {
    stdout.write(
      `nexus memory import: replayed ${result.imported} row(s), skipped ${result.skipped}, errors ${result.errors.length}; no live memory writes\n`,
    );
  }
  for (const err of result.errors) {
    stderr.write(`  line ${err.line}: replay row failed validation\n`);
  }
  if (typeof flags.out === "string" && imported.length > 0) {
    const absolute = await memoryTransferPath(flags.out);
    writeMemoryTransferFile(absolute, JSON.stringify(imported, null, 2), MAX_MEMORY_TRANSFER_BYTES);
    stdout.write(`nexus memory import: replayed rows written to ${absolute}\n`);
  }
  return result.errors.length > 0 ? 1 : 0;
}

export async function runMemoryDecay(flags, stdout = process.stdout, stderr = process.stderr) {
  if (flags.now !== true && flags.now !== "true") {
    stderr.write("nexus memory decay: --now is required (CLI only supports manual sweeps).\n");
    return 2;
  }
  const source = typeof flags.source === "string" ? flags.source : null;
  if (!source) {
    stderr.write(
      "nexus memory decay: --source <jsonl> with DecayableEntry rows is required from the CLI; the sidecar wires the live provider directly.\n",
    );
    return 2;
  }
  if (!existsSync(source)) {
    stderr.write(`nexus memory decay: source not found: ${source}\n`);
    return 2;
  }
  const [{ DecaySweep }] = await Promise.all([loadDecaySweep()]);
  const rows = readJsonl(source, stderr);
  const provider = {
    list() {
      return rows;
    },
    evict(_id) {
      return true;
    },
  };
  const sweep = new DecaySweep(provider);
  const result = sweep.sweep();
  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, {
      scanned: result.scanned,
      kept: result.kept,
      evicted: result.evicted,
    });
  } else {
    stdout.write(
      `nexus memory decay: scanned=${result.scanned} kept=${result.kept} evicted=${result.evicted.length}\n`,
    );
    for (const e of result.evicted) {
      stdout.write(`  evicted ${e.tier}/${e.id} (retention=${e.retention.toExponential(2)})\n`);
    }
  }
  return 0;
}

export async function runMemoryCompress(flags, stdout = process.stdout, stderr = process.stderr) {
  const filePath = typeof flags.file === "string" ? flags.file : null;
  if (!filePath) {
    stderr.write("nexus memory compress: --file <path> is required.\n");
    return 2;
  }
  if (!existsSync(filePath)) {
    stderr.write(`nexus memory compress: file not found: ${filePath}\n`);
    return 2;
  }
  const enabled =
    flags["dry-run"] === true || flags["dry-run"] === "true"
      ? false
      : flags.enabled === false || flags.enabled === "false"
        ? false
        : true;
  if (!enabled && !wantsJsonOutput(flags)) {
    stdout.write(
      `nexus memory compress: dry-run mode -- no LLM call will be made.\n`,
    );
  }
  const model = typeof flags.model === "string" ? flags.model : "gemma4:e4b";
  const sessionId = typeof flags.session === "string" ? flags.session : "cli";

  const [{ FileCompressor }, { LocalEmbedder }] = await Promise.all([
    loadFileCompressor(),
    loadLocalEmbedder(),
  ]);

  const writes = [];
  const writer = {
    async upsert(row) {
      writes.push(row);
    },
  };
  const links = [];
  const graph = {
    async link(args) {
      links.push(args);
    },
  };

  // The CLI surface does not call a real Ollama process: it records the
  // intended call so an operator can inspect what the production sidecar
  // would have sent without spinning up the daemon. The desktop sidecar
  // wires the real client directly into the compressor.
  const calls = [];
  const ollama = {
    model,
    chat: async (prompt) => {
      calls.push(prompt);
      return '{"summary":"(cli dry-run)","key_facts":[],"code_patterns":[]}';
    },
  };
  Object.defineProperty(ollama, "invocationCount", {
    get: () => calls.length,
  });

  const embedder = new LocalEmbedder({ forceFallback: true });
  const compressor = new FileCompressor({
    embedder,
    writer,
    ollama,
    graph,
    options: { enabled },
  });
  const result = await compressor.compressFile(filePath, {
    sessionId,
    hookKind: "cli.memory.compress",
    toolName: "memory.compress",
  });
  if (result.kind !== "compressed") {
    if (wantsJsonOutput(flags) && result.kind === "disabled") {
      writeJsonValue(stdout, { kind: result.kind, message: result.message ?? "" });
    }
    stderr.write(`nexus memory compress: ${result.kind}: ${result.message ?? ""}\n`);
    return result.kind === "disabled" ? 0 : 1;
  }
  if (wantsJsonOutput(flags)) {
    writeJsonValue(stdout, {
      kind: result.kind,
      entryId: result.entryId,
      chunkCount: result.observation?.chunkCount ?? 0,
      model,
      llmCalls: calls.length,
    });
    return 0;
  }
  stdout.write(
    `nexus memory compress: wrote semantic-tier id=${result.entryId} chunks=${result.observation?.chunkCount ?? 0} model=${model} llmCalls=${calls.length}\n`,
  );
  if (links.length > 0) {
    stdout.write(`  graph link: ${links[0].kind} -> ${links[0].to}\n`);
  }
  // Surface the first write as a sanity check.
  if (writes[0]) {
    const preview = writes[0].content.split("\n").slice(0, 4).join(" | ");
    stdout.write(`  preview: ${preview}\n`);
  }
  return 0;
}

export async function runMemoryCommand(args, stdout = process.stdout, stderr = process.stderr) {
  switch (args.subcommand) {
    case "audit":
      return runMemoryAudit(args.flags, stdout, stderr);
    case "export":
      return runMemoryExport(args.flags, stdout, stderr);
    case "import":
      return runMemoryImport(args.flags, stdout, stderr);
    case "decay":
      return runMemoryDecay(args.flags, stdout, stderr);
    case "compress":
      return runMemoryCompress(args.flags, stdout, stderr);
    default:
      stderr.write(
        `nexus memory: unknown subcommand "${args.subcommand ?? ""}". Expected one of audit, export, import, decay, compress.\n`,
      );
      return 2;
  }
}

const JSON_CLI_PREFIX = "/nexus";

function readServingDefaults() {
  const home = process.env.NEXUS_HOME || joinPath(homedir(), ".nexus");
  let token = process.env.NEXUS_SERVING_TOKEN || "";
  let host = process.env.NEXUS_SERVING_HOST || "127.0.0.1";
  let port = process.env.NEXUS_SERVING_PORT || "11500";
  try {
    const raw = JSON.parse(readFileSync(joinPath(home, "settings.json"), "utf8"));
    if (typeof raw["nexus.serving.token"] === "string") token = token || raw["nexus.serving.token"];
    if (typeof raw["nexus.serving.host"] === "string") host = raw["nexus.serving.host"] || host;
    if (typeof raw["nexus.serving.port"] === "number") port = String(raw["nexus.serving.port"]);
  } catch {
    // settings file is optional
  }
  return { token, host, port };
}

export async function runJsonCli(args, stdout = process.stdout, stderr = process.stderr, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const defaults = readServingDefaults();
  const token = (typeof args.flags.token === "string" && args.flags.token) || defaults.token;
  const host = (typeof args.flags.host === "string" && args.flags.host) || defaults.host;
  const port = (typeof args.flags.port === "string" && args.flags.port) || defaults.port;
  const baseUrl = `http://${host}:${port}`;
  if (!token) {
    const body = {
      error: {
        code: "auth",
        message: "Missing bearer token. Set NEXUS_SERVING_TOKEN or --token, or enable Local API server.",
      },
    };
    stdout.write(JSON.stringify(body) + "\n");
    return 1;
  }

  const jsonFlag = args.flags.json;
  const rawJson = typeof jsonFlag === "string" ? jsonFlag : undefined;
  let method = "GET";
  let path = "";
  let body;

  const schemaFail = (message) => {
    stdout.write(JSON.stringify({ error: { code: "schema", message } }) + "\n");
    return 2;
  };

  // v2.17.0 T078: the approved capture grant every screenshot and capture names.
  const captureGrantFlags = (command) => {
    const grant = {};
    for (const [flag, key] of [["caller", "callerId"], ["run", "runId"], ["grant", "grantId"]]) {
      if (typeof args.flags[flag] !== "string" || args.flags[flag] === "") {
        stderr.write(`nexus ${command}: --${flag} is required; get a grant with \`nexus capture access\` and approve it in the Nexus Ask inbox\n`);
        return null;
      }
      grant[key] = args.flags[flag];
    }
    return grant;
  };

  const parseObject = () => {
    if (!rawJson) return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "JSON input must be an object" };
      }
      return { ok: true, value: parsed };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  if (args.command === "session" && args.subcommand === "new") {
    const parsed = parseObject();
    if (!parsed.ok) return schemaFail(parsed.error);
    if (!parsed.value.modelId) return schemaFail("missing fields: modelId");
    method = "POST";
    path = `${JSON_CLI_PREFIX}/session/new`;
    body = parsed.value;
  } else if (args.command === "session" && args.subcommand === "send") {
    const parsed = parseObject();
    if (!parsed.ok) return schemaFail(parsed.error);
    if (!parsed.value.sessionId || !parsed.value.text) return schemaFail("missing fields: sessionId, text");
    method = "POST";
    path = `${JSON_CLI_PREFIX}/session/send`;
    body = parsed.value;
  } else if (args.command === "session" && args.subcommand === "list") {
    path = `${JSON_CLI_PREFIX}/session/list`;
  } else if (args.command === "models" && args.subcommand === "list") {
    path = `${JSON_CLI_PREFIX}/models`;
  } else if (args.command === "generate" && args.subcommand === "queue") {
    const parsed = parseObject();
    if (!parsed.ok) return schemaFail(parsed.error);
    if (!parsed.value.pillar || !parsed.value.jobType || !parsed.value.parameters) {
      return schemaFail("missing fields: pillar, jobType, parameters");
    }
    method = "POST";
    path = `${JSON_CLI_PREFIX}/generate/queue`;
    body = parsed.value;
  } else if (args.command === "generate" && args.subcommand === "status") {
    const id = typeof args.flags.id === "string" ? args.flags.id : "";
    if (!id) return schemaFail("missing fields: id");
    path = `${JSON_CLI_PREFIX}/generate/status?id=${encodeURIComponent(id)}`;
  } else if (args.command === "context") {
    path = `${JSON_CLI_PREFIX}/context`;
  } else if (args.command === "logs") {
    const rawLines = args.flags.lines;
    if (rawLines !== undefined && rawLines !== true) {
      if (typeof rawLines !== "string" || !/^[0-9]+$/.test(rawLines) || Number(rawLines) < 1) {
        stderr.write("nexus logs: --lines must be a positive integer\n");
        return 2;
      }
    }
    const lines = typeof rawLines === "string" ? rawLines : "100";
    path = `${JSON_CLI_PREFIX}/logs?lines=${encodeURIComponent(lines)}`;
  } else if (args.command === "capture" && ["access", "status", "release"].includes(args.subcommand ?? "")) {
    // v2.17.0 T078: window capture needs a grant a human approves in the Ask inbox.
    const fields = {
      access: { path: "capture/access", flags: { caller: "callerId", run: "runId" } },
      status: { path: "capture/access/status", flags: { request: "requestId", caller: "callerId", run: "runId" } },
      release: { path: "capture/release", flags: { caller: "callerId", run: "runId", grant: "grantId" } },
    }[args.subcommand];
    body = {};
    for (const [flag, key] of Object.entries(fields.flags)) {
      if (typeof args.flags[flag] !== "string" || args.flags[flag] === "") {
        stderr.write(`nexus capture ${args.subcommand}: --${flag} is required\n`);
        return 2;
      }
      body[key] = args.flags[flag];
    }
    method = "POST";
    path = `${JSON_CLI_PREFIX}/${fields.path}`;
  } else if (args.command === "screenshot") {
    if (args.flags.out === true) {
      stderr.write("nexus screenshot: --out requires a file path\n");
      return 2;
    }
    const grant = captureGrantFlags("screenshot");
    if (!grant) return 2;
    method = "POST";
    path = `${JSON_CLI_PREFIX}/screenshot`;
    body = grant;
  } else if (args.command === "capture") {
    if (args.flags.out === true) {
      stderr.write("nexus capture: --out requires a file path\n");
      return 2;
    }
    const grant = captureGrantFlags("capture");
    if (!grant) return 2;
    const route = args.flags.route;
    if (route !== undefined && route !== true) {
      if (typeof route !== "string" || !["/chatbot", "/coding", "/images", "/videos"].includes(route)) {
        stderr.write("nexus capture: --route must be /chatbot, /coding, /images, or /videos\n");
        return 2;
      }
    }
    method = "POST";
    path = `${JSON_CLI_PREFIX}/capture`;
    body = { route: typeof route === "string" ? route : null, ...grant };
  } else if (args.command === "image-edit") {
    // Mirrors IMAGE_EDIT_SCHEMAS in core/cli/jsonCli.ts (v2.13.0 Phase 6).
    const grant = ["callerId", "runId", "grantId"];
    const schemas = {
      access: { path: "access", required: ["callerId", "runId", "sessionId", "turnId"] },
      status: { path: "access/status", required: ["requestId", "callerId", "runId"] },
      describe: { path: "describe", required: grant },
      apply: { path: "apply", required: [...grant, "action", "expectedRevision", "idempotencyKey"] },
      render: { path: "render", required: [...grant, "mode", "expectedRevision"] },
      release: { path: "release", required: grant },
    };
    const schema = schemas[args.subcommand ?? ""];
    if (!schema) {
      stderr.write(`nexus image-edit: subcommands are ${Object.keys(schemas).join(", ")}\n`);
      return 2;
    }
    const parsed = parseObject();
    if (!parsed.ok) return schemaFail(parsed.error);
    const missing = schema.required.filter((k) => parsed.value[k] === undefined || parsed.value[k] === null || parsed.value[k] === "");
    if (missing.length > 0) return schemaFail(`missing fields: ${missing.join(", ")}`);
    method = "POST";
    path = `${JSON_CLI_PREFIX}/image-edit/${schema.path}`;
    body = parsed.value;
  } else if (args.command === "media" && args.subcommand === "inspect") {
    const mediaPath = Array.isArray(args.positional) ? args.positional[0] : "";
    if (!mediaPath) {
      stderr.write("nexus media inspect: a path is required\n");
      return 2;
    }
    method = "POST";
    path = `${JSON_CLI_PREFIX}/media/inspect`;
    body = { path: mediaPath };
  } else {
    stderr.write(`nexus: unknown JSON CLI command "${args.command} ${args.subcommand ?? ""}"\n${HELP}`);
    return 2;
  }

  try {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: body && method !== "GET" ? JSON.stringify(body) : undefined,
    });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (res.status === 401 || res.status === 403) {
      const error = parsed && typeof parsed === "object" ? parsed.error : undefined;
      if (error && typeof error.code === "string" && error.code !== "auth" && typeof error.message === "string") {
        stdout.write(JSON.stringify({ error: { code: error.code, message: error.message, status: res.status } }) + "\n");
        return 1;
      }
      stdout.write(
        JSON.stringify({
          error: {
            code: "auth",
            message: "Bearer token rejected. Check nexus.serving.token.",
            status: res.status,
          },
        }) + "\n",
      );
      return 1;
    }
    if (!res.ok) {
      const message =
        parsed && typeof parsed === "object" && parsed.error && typeof parsed.error.message === "string"
          ? parsed.error.message
          : "Sidecar returned HTTP " + res.status;
      stderr.write(`nexus: ${message}\n`);
      if (args.command === "logs" || args.command === "media") {
        return 1;
      }
      stdout.write(
        JSON.stringify({
          error: {
            code: "sidecar",
            message,
            status: res.status,
            body: parsed,
          },
        }) + "\n",
      );
      return 1;
    }
    if (
      (args.command === "screenshot" || args.command === "capture") &&
      typeof args.flags.out === "string" &&
      parsed &&
      typeof parsed.pngBase64 === "string"
    ) {
      writeFileSync(args.flags.out, Buffer.from(parsed.pngBase64, "base64"));
    }
    if (args.command === "logs" && parsed && Array.isArray(parsed.lines)) {
      writeJsonLines(stdout, parsed.lines);
      return 0;
    }
    stdout.write(JSON.stringify(parsed) + "\n");
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stdout.write(
      JSON.stringify({
        error: {
          code: "sidecar-down",
          message:
            "Sidecar is not reachable at " +
            baseUrl +
            path +
            ". Start Nexus and enable Local API server (Settings > Local API server). " +
            message,
        },
      }) + "\n",
    );
    return 1;
  }
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help && args.command === null) {
    process.stdout.write(HELP);
    return 0;
  }

  if (args.command === "skills") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    switch (args.subcommand) {
      case "sync":
        return runSkillsSync(args.flags);
      case "list":
        return runSkillsList(args.flags);
      case "install":
        return runSkillsInstall(args);
      case "remove":
        return runSkillsRemove(args);
      case "audit":
        return runSkillsAudit(args.flags);
      case "optimize":
        return runSkillsOptimize(args);
      case "frontier":
        return runSkillsFrontier(args);
      default:
        process.stderr.write(`nexus skills: unknown subcommand "${args.subcommand}"\n${HELP}`);
        return 2;
    }
  }

  if (args.command === "memory") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    return runMemoryCommand(args);
  }

  if (args.command === "code") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    if (args.subcommand === "run") return runCodeAction(args.flags);
    process.stderr.write(`nexus code: expected run.\n${HELP}`);
    return 2;
  }

  if (args.command === "doctor") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    return runDoctor(args.flags);
  }

  if (args.command === "trace") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    if (args.subcommand === "export") {
      return runTraceExport(args.flags);
    }
    process.stderr.write(
      `nexus trace: unknown subcommand "${args.subcommand ?? ""}". Expected: export.\n${HELP}`,
    );
    return 2;
  }

  if (args.command === "hooks") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    try {
      return await runHooksCommand(args);
    } catch (err) {
      process.stderr.write(`nexus hooks: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (args.command === "golden") {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    if (args.subcommand === "run") {
      return runGoldenRun(args.flags);
    }
    process.stderr.write(
      `nexus golden: unknown subcommand "${args.subcommand ?? ""}". Expected: run.\n${HELP}`,
    );
    return 2;
  }

  if (
    args.command === "session" ||
    args.command === "models" ||
    args.command === "generate" ||
    args.command === "context" ||
    args.command === "logs" ||
    args.command === "media" ||
    args.command === "screenshot" ||
    args.command === "capture" ||
    args.command === "image-edit"
  ) {
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    return runJsonCli(args);
  }

  // Pass-through: re-exec the existing sibling CLIs without an extra
  // subprocess; we just import their module and call main().
  if (args.command === "check") {
    const mod = await import(pathToFileURL(resolvePath(__dirname, "nexus-check.mjs")).href);
    return mod.main(argv.slice(1));
  }
  if (args.command === "image") {
    const mod = await import(pathToFileURL(resolvePath(__dirname, "nexus-image.mjs")).href);
    return mod.main(argv.slice(1));
  }
  if (args.command === "video") {
    const mod = await import(pathToFileURL(resolvePath(__dirname, "nexus-video.mjs")).href);
    return mod.main(argv.slice(1));
  }

  process.stderr.write(`nexus: unknown command "${args.command ?? ""}"\n${HELP}`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      process.stderr.write(`nexus: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    });
}

export { HELP };
