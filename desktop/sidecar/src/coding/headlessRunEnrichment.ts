import { promises as fs } from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { redactSecrets } from "../../../../core/observability/redactSecrets.js";

import type { HookBus, LifecycleEvent } from "../../../../core/lifecycle/HookBus.js";
import { PromptInjectionScanner } from "../../../../core/skills/PromptInjectionScanner.js";
import type { ScopedSkillCatalog } from "../../../../core/skills/ScopedSkillCatalog.js";
import {
  parseSlashInvocation,
  resolveSlashNamespace,
  type SkillAttribution,
} from "../../../../core/coding/SlashAutocomplete.js";
import { HUB_SKILL_SCAN_ALLOWLIST } from "../../../../core/skills/hubSkillScanAllowlist.js";
import {
  catalogRoot,
  hubLayoutDir,
  nexusHome,
  type HubLayoutKey,
} from "../../../../core/storage/paths.js";
import { resolveHubLayout } from "../../../../core/storage/hubVersionManifest.js";
import { readBundledSkill } from "../skills/bundledSkills.js";
import type {
  HeadlessAgentEvent,
  HeadlessAgentSession,
  HeadlessRunResult,
} from "../../../../modules/coding/runtime/HeadlessAgentSession.js";

// v2.17.0 T049: slash parsing lives in core/coding/SlashAutocomplete
// (parseSlashInvocation), shared with the autocomplete and the extension.
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/;
const BUILTIN_COMMAND_NAMES = new Set([
  "plan",
  "clear",
  "commit",
  "review-pr",
  "curate",
  "trace",
  "thinking-mode",
  "harness",
  "skill-metrics",
  "memory",
  "recall",
  "remember",
  "forget",
  "memory-compress",
  "verify",
  "research",
  "help",
]);

import type { LLMMessage, LLMOptions } from "../../../../modules/coding/llm/types.js";

export interface HeadlessRunEnrichment {
  readonly verifyInputSnapshot?: () => Promise<void>;
  readonly systemInstructions?: string;
  readonly skillBody?: string;
  readonly skillId?: string;
}

export interface HeadlessRunEnrichmentOptions {
  readonly workspacePath: string;
  readonly workspaceRoots?: readonly string[];
  readonly workspaceId?: string;
  readonly message: string;
  readonly baseSystemInstructions?: string;
  readonly catalogDir?: string;
  /** Installed user skills root; defaults to `~/.nexus/skills/user`. */
  readonly userSkillsDir?: string;
  /**
   * v2.17.0 T045 (DF-249): path-scoped skills, re-selected for the agent's
   * focus before every inference. The process-wide catalog is reloaded by
   * the ACTIVE-pointer watcher, so a sync-apply reaches the next turn.
   */
  readonly scopedSkills?: ScopedSkillCatalog;
  /**
   * v2.17.0 T049: `nexus.skills.preferUpstream`, read by the caller when the
   * run starts, so a settings change applies to the next run.
   */
  readonly preferUpstream?: boolean;
  /**
   * v2.17.0 T051 (DF-36): an opt-in routed command for this message. Ignored
   * when the message selected a skill or Hub command.
   */
  readonly routedCommand?: import("../../../../modules/coding/routing/commandRouter.js").RoutedCommand;
  /** v2.17.0 T049: told which skill (if any) this run selected, for tool-span attribution. */
  readonly onSkillSelected?: (skill: SkillAttribution | null) => void;
  /** Bundled built-in skills folder; defaults to the packaged sidecar copy. */
  readonly bundledSkillsDir?: string;
  readonly scanner?: PromptInjectionScanner;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}

function logFailure(options: HeadlessRunEnrichmentOptions, message: string): void {
  try {
    (options.log ?? ((line) => process.stderr.write(`[nexus-sidecar] ${line}\n`)))(message);
  } catch {
    // Logging is diagnostic only and must never abort a coding turn.
  }
}

export class InstructionReadError extends Error {
  readonly code = "INSTRUCTION_READ_FAILED";

  constructor(readonly sourcePath: string, cause: unknown) {
    const reason = (cause as NodeJS.ErrnoException)?.code ?? "INVALID_CONTENT";
    super(
      `Could not read instructions at ${sourcePath} (${reason}). Repair this source and retry; the run has not started.`,
      { cause },
    );
    this.name = "InstructionReadError";
  }
}

type InstructionSourceKind = "file" | "directory";

class InstructionSnapshot {
  private readonly policyDirectories = new Set<string>();
  private readonly sources = new Map<string, { state: string | null; kind: InstructionSourceKind }>();

  constructor(private readonly signal?: AbortSignal) {}

  private async inspect(sourcePath: string, kind: InstructionSourceKind): Promise<string | null> {
    this.signal?.throwIfAborted();
    try {
      const stat = await fs.stat(sourcePath);
      if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
        throw Object.assign(new Error("Invalid instruction source type"), {
          code: kind === "file" ? "EISDIR" : "ENOTDIR",
        });
      }
      return JSON.stringify([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs]);
    } catch (error) {
      this.signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          await fs.lstat(sourcePath);
        } catch (missing) {
          if ((missing as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw new InstructionReadError(sourcePath, missing);
        }
      }
      throw new InstructionReadError(sourcePath, error);
    }
  }

  async observe(sourcePath: string, kind: InstructionSourceKind): Promise<string | null> {
    const state = await this.inspect(sourcePath, kind);
    const previous = this.sources.get(sourcePath);
    if (previous && previous.state !== state) this.changed(sourcePath);
    this.sources.set(sourcePath, { state, kind });
    return state;
  }

  private changed(sourcePath: string): never {
    throw new InstructionReadError(sourcePath, Object.assign(new Error("Source changed during loading; retry enrichment"), { code: "ESTALE" }));
  }

  async read(sourcePath: string, required = false): Promise<string | null> {
    const state = await this.observe(sourcePath, "file");
    if (state === null) {
      if (required) this.changed(sourcePath);
      return null;
    }
    try {
      const bytes = await fs.readFile(sourcePath, { signal: this.signal });
      this.signal?.throwIfAborted();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) throw new Error("NUL in instruction text");
      await this.observe(sourcePath, "file");
      return text;
    } catch (error) {
      this.signal?.throwIfAborted();
      if (error instanceof InstructionReadError) throw error;
      throw new InstructionReadError(sourcePath, error);
    }
  }

  async rules(configDir: string): Promise<readonly string[]> {
    await this.observe(configDir, "directory");
    const ruleSections: string[] = [];
    const singleRule = await this.read(path.join(configDir, "rules.md"));
    if (singleRule?.trim()) ruleSections.push(singleRule.trim());
    const rulesDir = path.join(configDir, "rules");
    this.policyDirectories.add(rulesDir);
    if (await this.observe(rulesDir, "directory") === null) return ruleSections;
    let entries: string[];
    try {
      entries = (await fs.readdir(rulesDir)).filter((entry) => entry.endsWith(".md"))
        .sort((a, b) => a.localeCompare(b));
    } catch (error) {
      this.signal?.throwIfAborted();
      throw new InstructionReadError(rulesDir, error);
    }
    for (const entry of entries) {
      const body = await this.read(path.join(rulesDir, entry), true);
      if (body?.trim()) ruleSections.push(body.trim());
    }
    return ruleSections;
  }

  async verify(ongoing = false): Promise<void> {
    for (const [sourcePath, { state, kind }] of this.sources) {
      // Ordinary tool writes can change workspace timestamps; policy files and rule sets stay guarded.
      if (ongoing && kind === "directory" && !this.policyDirectories.has(sourcePath)) continue;
      if (await this.inspect(sourcePath, kind) !== state) this.changed(sourcePath);
    }
    this.signal?.throwIfAborted();
  }
}

function commandBody(content: string): string {
  const match = FRONTMATTER.exec(content);
  return (match?.[1] ?? content).trim();
}

/**
 * Resolve an explicitly selected installed user skill. The install-time
 * refusals (links, aliased manifest, scanner block) are re-applied here
 * because the file may have been changed after installation.
 */
async function resolveUserSkillBody(
  options: HeadlessRunEnrichmentOptions,
  snapshot: InstructionSnapshot,
  name: string,
): Promise<{ body: string; skillId: string } | null> {
  if (name.endsWith(".")) return null;
  const userRoot = options.userSkillsDir ?? path.join(nexusHome(), "skills", "user");
  const skillDir = path.join(userRoot, name);
  const skillPath = path.join(skillDir, "SKILL.md");
  for (const candidate of [skillDir, skillPath]) {
    try {
      if ((await fs.lstat(candidate)).isSymbolicLink()) {
        logFailure(options, `skipped linked user skill /user/${name}`);
        return null;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new InstructionReadError(candidate, error);
    }
  }
  const content = await snapshot.read(skillPath);
  if (content === null) return null;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? "";
  const declared = /^name:\s*(.+?)\s*$/m.exec(frontmatter)?.[1];
  if (declared !== name) {
    logFailure(options, `skipped user skill /user/${name}: manifest name does not match`);
    return null;
  }
  const body = commandBody(content);
  if (!body) return null;
  const scan = (options.scanner ?? new PromptInjectionScanner()).scanText(body, skillPath);
  if (scan.decision === "block") {
    logFailure(options, `skipped blocked user skill /user/${name} (${scan.findings.length} scanner finding(s))`);
    return null;
  }
  return { body, skillId: `user/${name}` };
}

function hubCommandPath(options: HeadlessRunEnrichmentOptions, commandName: string): string {
  const root = options.catalogDir ?? catalogRoot();
  let commandsDir: string;
  try {
    commandsDir = hubLayoutDir(
      root,
      "commands" as HubLayoutKey,
      resolveHubLayout(root),
    );
  } catch {
    commandsDir = path.join(root, "commands");
  }
  return path.join(commandsDir, `${commandName}.md`);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * v2.17.0 T049 (DF-197/DF-220): one resolution contract with the
 * autocomplete. `/user/<name>` and `/nexus-hub/<name>` select a namespace
 * explicitly; a bare `/<name>` that both namespaces provide follows
 * `nexus.skills.preferUpstream` (false: the user's skill, true: Nexus-Hub's),
 * read by the caller at the start of each run.
 */
async function resolveCommandBody(
  options: HeadlessRunEnrichmentOptions,
  snapshot: InstructionSnapshot,
): Promise<{ body: string; skillId: string } | null> {
  const invocation = parseSlashInvocation(options.message);
  if (!invocation) return null;
  if (invocation.namespace === null && BUILTIN_COMMAND_NAMES.has(invocation.name.toLowerCase())) return null;
  const userRoot = options.userSkillsDir ?? path.join(nexusHome(), "skills", "user");
  const available = {
    user: await exists(path.join(userRoot, invocation.name, "SKILL.md")),
    hub: await exists(hubCommandPath(options, invocation.name)),
  };
  const chosen = resolveSlashNamespace(invocation, available, options.preferUpstream === true);
  if (chosen === "user") return resolveUserSkillBody(options, snapshot, invocation.name);
  if (chosen === "nexus-hub") return resolveHubCommandBody(options, snapshot, invocation.name);
  // v2.16.2 D1: a bare /<name> with neither a user skill nor a Hub command
  // falls back to a bundled built-in skill. A Hub file that differs only in
  // case still shadows it, as commands.list does; an explicit namespace never
  // falls back.
  if (invocation.namespace !== null || available.user || available.hub) return null;
  if (await hubNameShadows(path.dirname(hubCommandPath(options, invocation.name)), invocation.name)) return null;
  return resolveBundledSkillBody(options, invocation.name);
}

async function resolveHubCommandBody(
  options: HeadlessRunEnrichmentOptions,
  snapshot: InstructionSnapshot,
  commandName: string,
): Promise<{ body: string; skillId: string } | null> {
  const commandPath = hubCommandPath(options, commandName);
  const content = await snapshot.read(commandPath);
  if (content === null) return null;
  const body = commandBody(content);
  if (!body) return null;

  const scanner =
    options.scanner ?? new PromptInjectionScanner(undefined, HUB_SKILL_SCAN_ALLOWLIST);
  const scan = scanner.scanText(body, commandPath);
  if (scan.decision === "block") {
    logFailure(
      options,
      `skipped blocked Hub command /${commandName} (${scan.findings.length} scanner finding(s))`,
    );
    return null;
  }
  return { body, skillId: `nexus-hub/${commandName}` };
}

/** The namespace a resolved skill id belongs to (its id prefix). */
function skillNamespace(skillId: string): SkillAttribution["namespace"] {
  if (skillId.startsWith("builtin/")) return "builtin";
  return skillId.startsWith("user/") ? "user" : "nexus-hub";
}

async function hubNameShadows(commandsDir: string, commandName: string): Promise<boolean> {
  try {
    const wanted = `${commandName}.md`.toLowerCase();
    return (await fs.readdir(commandsDir)).some((entry) => entry.toLowerCase() === wanted);
  } catch {
    return false;
  }
}

async function resolveBundledSkillBody(
  options: HeadlessRunEnrichmentOptions,
  commandName: string,
): Promise<{ body: string; skillId: string } | null> {
  const result = await readBundledSkill(commandName, options.bundledSkillsDir);
  if (result.kind === "not-bundled") return null;
  if (result.kind === "unavailable") {
    logFailure(options, `bundled skill /${commandName} unavailable: ${result.reason}`);
    return null;
  }
  const scanner = options.scanner ?? new PromptInjectionScanner();
  const scan = scanner.scanText(result.skill.body, result.skill.path);
  if (scan.decision === "block") {
    logFailure(
      options,
      `skipped blocked bundled skill /${commandName} (${scan.findings.length} scanner finding(s))`,
    );
    return null;
  }
  return { body: result.skill.body, skillId: `builtin/${commandName}` };
}

export async function buildHeadlessRunEnrichment(
  options: HeadlessRunEnrichmentOptions,
): Promise<HeadlessRunEnrichment> {
  options.signal?.throwIfAborted();
  const snapshot = new InstructionSnapshot(options.signal);
  const instructionSections: string[] = [];
  if (options.baseSystemInstructions?.trim()) {
    instructionSections.push(options.baseSystemInstructions.trim());
  }

  const userConfigRoot = nexusHome();
  const userAgents = await snapshot.read(path.join(userConfigRoot, "AGENTS.md"));
  if (userAgents?.trim()) {
    instructionSections.push(`# User instructions (${userConfigRoot})\n${userAgents.trim()}`);
  }
  const userRules = await snapshot.rules(userConfigRoot);
  if (userRules.length > 0) {
    instructionSections.push(`# User rules (${userConfigRoot})\n${userRules.join("\n\n")}`);
  }
  const roots = options.workspaceRoots?.length
    ? options.workspaceRoots
    : [options.workspacePath];
  for (const root of roots) {
    if (await snapshot.observe(root, "directory") === null) {
      throw new InstructionReadError(root, Object.assign(new Error("Workspace is missing"), { code: "ENOENT" }));
    }
    const agents = await snapshot.read(path.join(root, "AGENTS.md"));
    if (agents?.trim()) {
      instructionSections.push(`# Workspace instructions (${root})\n${agents.trim()}`);
    }
    const rules = await snapshot.rules(path.join(root, ".nexus"));
    if (rules.length > 0) {
      instructionSections.push(`# Workspace rules (${root})\n${rules.join("\n\n")}`);
    }
  }

  let command: { body: string; skillId: string } | null = null;
  try {
    command = await resolveCommandBody(options, snapshot);
  } catch (error) {
    if (error instanceof InstructionReadError) throw error;
    logFailure(
      options,
      `could not resolve Hub command: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await snapshot.verify();
  return {
    verifyInputSnapshot: () => snapshot.verify(true),
    ...(instructionSections.length > 0
      ? { systemInstructions: instructionSections.join("\n\n") }
      : {}),
    ...(command ? { skillBody: command.body, skillId: command.skillId } : {}),
  };
}

function emitHook(
  hookBus: HookBus | undefined,
  event: LifecycleEvent,
  log?: (message: string) => void,
): void {
  if (!hookBus) return;
  try {
    hookBus.emit(event);
  } catch (error) {
    try {
      log?.(`lifecycle hook failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // Hook and logger failures are both non-fatal.
    }
  }
}

export interface RunEnrichedHeadlessSessionOptions extends HeadlessRunEnrichmentOptions {
  readonly priorMessages?: readonly LLMMessage[];
  readonly memoryContext?: string;
  readonly llmOptions?: LLMOptions;
  /** v2.17.0 T118: the hardware-tier step budget; absent keeps the runtime default. */
  readonly maxIterations?: number;
  readonly session: HeadlessAgentSession;
  readonly sessionId: string;
  readonly model: string;
  readonly onEvent?: (event: HeadlessAgentEvent) => void;
  readonly onHistory?: (messages: readonly LLMMessage[]) => void;
  readonly hookBus?: HookBus;
}

/**
 * v2.17.0 T044: workspace of each running session, so process-wide lifecycle
 * listeners (the pre-compact WIP hook) probe the right working tree.
 */
const sessionWorkspaces = new Map<string, string>();
export function sessionWorkspaceFor(sessionId: string): string | undefined {
  return sessionWorkspaces.get(sessionId);
}

export async function runEnrichedHeadlessSession(
  options: RunEnrichedHeadlessSessionOptions,
): Promise<HeadlessRunResult> {
  const startedAt = Date.now();
  const isoTime = new Date(startedAt).toISOString();
  const enrichment = await buildHeadlessRunEnrichment(options);
  // v2.17.0 T049 (DF-198): this run's selected skill, for tool-span
  // attribution. Reported per run, so a later plain run reports null.
  options.onSkillSelected?.(
    enrichment.skillId
      ? { id: enrichment.skillId, namespace: skillNamespace(enrichment.skillId) }
      : null,
  );
  emitHook(options.hookBus, {
    kind: "lifecycle.session.start",
    sessionId: options.sessionId,
    modelId: options.model,
    isoTime,
  }, options.log);
  emitHook(options.hookBus, {
    kind: "lifecycle.user.prompt",
    sessionId: options.sessionId,
    message: options.message,
    isoTime,
  }, options.log);
  if (enrichment.skillId) {
    emitHook(options.hookBus, {
      kind: "lifecycle.skill.entry",
      sessionId: options.sessionId,
      skillId: enrichment.skillId,
      namespace: skillNamespace(enrichment.skillId),
    }, options.log);
  }

  // v2.17.0 T045: per-run selector; each run keeps its own active set, so
  // concurrent runs and child sessions with different focus stay isolated.
  const activeScoped = new Set<string>();
  const catalog = options.scopedSkills;
  const scopedSkills = catalog
    ? (focusPath: string | null) => {
        const selection = catalog.select(focusPath);
        for (const id of selection.ids) {
          if (activeScoped.has(id)) continue;
          emitHook(options.hookBus, {
            kind: "lifecycle.skill.entry",
            sessionId: options.sessionId,
            skillId: id,
            namespace: id.startsWith("user/") ? "user" : "nexus-hub",
          }, options.log);
        }
        activeScoped.clear();
        for (const id of selection.ids) activeScoped.add(id);
        return selection;
      }
    : undefined;

  let result: HeadlessRunResult | undefined;
  let assistantTranscript = "";
  // v2.17.0 T044 (DF-210): start time per call (call id, else a per-tool
  // queue), so overlapping calls get their own durations.
  const toolStarts = new Map<string, number[]>();
  const toolKey = (callId: string | undefined, name: string): string => callId ?? `name:${name}`;
  sessionWorkspaces.set(options.sessionId, options.workspacePath);
  const toolTranscript: string[] = [];
  const filesWritten = new Set<string>();
  const writeTools = new Set(["write_file", "create_file", "edit_file", "delete_file"]);
  try {
    result = await options.session.run({
      task: options.message,
      workdir: options.workspacePath,
      workspaceRoots: options.workspaceRoots ?? [options.workspacePath],
      workspaceId: options.workspaceId,
      model: options.model,
      systemInstructions: enrichment.systemInstructions,
      skillBody: enrichment.skillBody,
      ...(scopedSkills ? { scopedSkills } : {}),
      ...(options.routedCommand && !enrichment.skillBody ? { routedCommand: options.routedCommand } : {}),
      verifyInputSnapshot: enrichment.verifyInputSnapshot,
      sessionId: options.sessionId,
      hookBus: options.hookBus,
      priorMessages: options.priorMessages,
      memoryContext: options.memoryContext,
      llmOptions: options.llmOptions,
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
      signal: options.signal,
      onHistory: options.onHistory,
      onEvent: (event) => {
        if (event.kind === "token") assistantTranscript += event.text;
        if (event.kind === "toolCall") {
          const key = toolKey(event.callId, event.name);
          toolStarts.set(key, [...(toolStarts.get(key) ?? []), Date.now()]);
          emitHook(options.hookBus, { kind: "lifecycle.tool.pre", sessionId: options.sessionId, toolName: event.name, args: event.args }, options.log);
          toolTranscript.push(`Tool call ${event.name}: ${JSON.stringify(event.args)}`);
          const writtenPath = event.args["path"];
          if (writeTools.has(event.name) && typeof writtenPath === "string") {
            filesWritten.add(writtenPath);
          }
        }
        if (event.kind === "toolResult") {
          const key = toolKey(event.callId, event.name);
          const queue = toolStarts.get(key) ?? [];
          const startedAtCall = queue.shift() ?? Date.now();
          if (queue.length > 0) toolStarts.set(key, queue);
          else toolStarts.delete(key);
          emitHook(options.hookBus, { kind: "lifecycle.tool.post", sessionId: options.sessionId, toolName: event.name, ok: event.success, durationMs: Math.max(0, Date.now() - startedAtCall) }, options.log);
          if (!event.success) emitHook(options.hookBus, { kind: "lifecycle.tool.failed", sessionId: options.sessionId, toolName: event.name, redactedError: redactSecrets(event.output) }, options.log);
          toolTranscript.push(`Tool result ${event.name}: ${event.output}`);
        }
        if (event.kind === "compaction") {
          emitHook(options.hookBus, {
            kind: "lifecycle.context.preCompact",
            sessionId: options.sessionId,
            beforeTokens: event.beforeTokens ?? 0,
            afterTokens: event.afterTokens ?? 0,
          }, options.log);
        }
        options.onEvent?.(event);
      },
    });
    return result;
  } finally {
    sessionWorkspaces.delete(options.sessionId);
    const stoppedAt = Date.now();
    emitHook(options.hookBus, {
      kind: "lifecycle.session.end",
      sessionId: options.sessionId,
      ...(result?.finalText ? { summary: result.finalText } : {}),
    }, options.log);
    emitHook(options.hookBus, {
      kind: "lifecycle.session.stop",
      sessionId: options.sessionId,
      isoTime: new Date(stoppedAt).toISOString(),
      durationMs: Math.max(0, stoppedAt - startedAt),
    }, options.log);
    emitHook(options.hookBus, {
      kind: "lifecycle.session.reflection",
      sessionId: options.sessionId,
      isoTime: new Date(stoppedAt).toISOString(),
      transcript: [
        `User: ${options.message}`,
        ...toolTranscript,
        assistantTranscript ? `Assistant: ${assistantTranscript}` : "",
      ].filter(Boolean).join("\n"),
      filesWritten: [...filesWritten],
      modelId: options.model,
    }, options.log);
  }
}
