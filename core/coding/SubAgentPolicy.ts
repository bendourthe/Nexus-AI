/**
 * v1.2.0 Phase 5.1 -- Read-only exploration sub-agent enforcement.
 *
 * Implements the agent-loop policy from the 2026-05 ecosystem comparison
 * (S3 item 16) -- sub-agents dispatched with `intent: 'explore'` may only
 * call read-only tools. Any attempt to invoke a write tool (Edit, Write,
 * Bash with a side-effect command) is rejected with a structured error
 * before the tool runs.
 *
 * The policy is intentionally placed under `core/coding/` (not `src/`) so
 * it is callable from both the in-process sub-agent dispatch path (the
 * v1.0.0 `SubAgentManager` in `src/agents/`) and any future re-implementation
 * that lands under `modules/coding/` during the one-cycle compat window.
 *
 * Boundaries (per AGENTS.md "Project Layout"):
 *   - core/coding/ may export to modules/coding/ and to src/ during compat.
 *   - core/coding/ must NOT import from modules/coding/ or src/.
 *   - The policy carries zero runtime dependencies; tests inject the input
 *     surface directly.
 */

/**
 * Sub-agent intent. `explore` is the read-only intent introduced in Phase
 * 5.1. Other intents (`implement`, `verify`, `research`) keep the broader
 * tool surface their specialist definition already grants -- the policy
 * enforces nothing on those.
 */
export type SubAgentIntent = "explore" | "implement" | "verify" | "research";

/** Tool name surface. Mirrors the static names registered in `ToolRegistry`. */
export type ToolName = string;

/**
 * Read-only tool allowlist for `intent: 'explore'`. The list is deliberately
 * explicit -- a new tool added to the codebase does NOT auto-inherit
 * explore access; the policy author must add it here after confirming
 * the tool has no side effects.
 */
export const EXPLORE_READONLY_TOOLS: readonly ToolName[] = [
  // Core read-only filesystem tools (matches the v1.0.0 `TOOLS_BY_TYPE` for
  // verification + research, minus run_terminal which gets a separate
  // command allowlist below).
  "read_file",
  "list_directory",
  "grep_codebase",
  // Phase 3 codegraph tools -- all eight surfaces from the MCP harness
  // are query-only by construction (see core/codegraph/mcp/).
  "codegraph_search",
  "codegraph_context",
  "codegraph_trace",
  "codegraph_callers",
  "codegraph_callees",
  "codegraph_impact",
  "codegraph_node",
  "codegraph_explore",
  "codegraph_files",
  // Web read tools are explorers too -- they fetch but do not mutate.
  "web_search",
  "fetch_page",
];

/** True for a dynamically discovered MCP tool name (`mcp:<server>/<tool>` or `mcp__...`). */
export function isMcpToolName(toolName: string): boolean {
  return toolName.startsWith("mcp:") || toolName.startsWith("mcp__");
}

/**
 * v2.17.0 T006 (DF-248) -- explore admission for runtime MCP tools. A tool name
 * proves nothing about what the tool does, so names never admit a tool. An MCP
 * tool reaches an explore sub-agent only through an operator trust entry:
 *   - `mcp:server/tool` -- an explicit allowlist entry for that exact name;
 *   - `mcp:server/tool@sha256:<64 hex>` -- trust the server's read-only
 *     annotation, but only while the tool descriptor still hashes to the
 *     pinned bytes. A changed descriptor loses admission until re-pinned.
 * Every other MCP tool is unknown and stays denied.
 */
export interface ExploreMcpTrustEntry {
  readonly toolName: string;
  readonly descriptorSha256?: string;
}

/** Facts about one live MCP tool, read from its current descriptor. */
export interface McpToolFacts {
  /** SHA-256 of the canonical descriptor the server reported; absent when unknown. */
  readonly descriptorSha256?: string;
  /** True only when the server's descriptor carries `annotations.readOnlyHint: true`. */
  readonly readOnlyHint?: boolean;
}

/**
 * Validate operator-configured extra read-only commands. Each entry must be a
 * bare command name; the result is the default allowlist plus the valid extras.
 */
export function resolveExploreReadOnlyCommands(extra: readonly unknown[]): {
  readonly commands: readonly string[];
  readonly invalid: readonly string[];
} {
  const commands = new Set<string>(EXPLORE_READONLY_BASH_COMMANDS);
  const invalid: string[] = [];
  for (const entry of extra) {
    if (typeof entry === "string" && /^[A-Za-z0-9._-]+$/u.test(entry)) commands.add(entry);
    else invalid.push(typeof entry === "string" ? entry : JSON.stringify(entry));
  }
  return { commands: [...commands], invalid };
}

/** Parse operator trust entries. Malformed entries are returned so dispatch can refuse with their text. */
export function parseExploreMcpTrust(entries: readonly unknown[]): {
  readonly entries: readonly ExploreMcpTrustEntry[];
  readonly invalid: readonly string[];
} {
  const parsed: ExploreMcpTrustEntry[] = [];
  const invalid: string[] = [];
  for (const entry of entries) {
    const text = typeof entry === "string" ? entry.trim() : "";
    const match = /^(mcp:[^\s@/]+\/[^\s@]+)(?:@sha256:([0-9a-f]{64}))?$/u.exec(text);
    if (!match) {
      invalid.push(typeof entry === "string" ? entry : JSON.stringify(entry));
      continue;
    }
    parsed.push(match[2] ? { toolName: match[1]!, descriptorSha256: match[2] } : { toolName: match[1]! });
  }
  return { entries: parsed, invalid };
}

/** Decide whether an explore sub-agent may call one MCP tool, from trust entries and live descriptor facts. */
export function evaluateExploreMcpAdmission(
  toolName: string,
  facts: McpToolFacts | undefined,
  trust: readonly ExploreMcpTrustEntry[],
): PolicyDecision {
  const entries = trust.filter((entry) => entry.toolName === toolName);
  if (!isMcpToolName(toolName) || entries.length === 0) {
    return {
      allow: false,
      reason: "mcp-not-trusted",
      message:
        `Sub-agent with intent='explore' may not call MCP tool '${toolName}': it is not trusted as read-only. ` +
        `An operator can admit it by adding '${toolName}' (explicit allowlist) or ` +
        `'${toolName}@sha256:<descriptor hash>' (trust its read-only annotation for those exact bytes) ` +
        `to nexus.coding.subAgentExploreTrustedMcpTools.`,
    };
  }
  if (entries.some((entry) => entry.descriptorSha256 === undefined)) return { allow: true };
  const current = facts?.descriptorSha256;
  if (!current || !entries.some((entry) => entry.descriptorSha256 === current)) {
    return {
      allow: false,
      reason: "mcp-descriptor-changed",
      message:
        `MCP tool '${toolName}' no longer matches its pinned descriptor ` +
        `(current ${current ?? "unknown"}), so its read-only annotation is not trusted. ` +
        `Review the tool and re-pin its descriptor hash to admit it again.`,
    };
  }
  if (facts?.readOnlyHint !== true) {
    return {
      allow: false,
      reason: "mcp-not-read-only",
      message:
        `MCP tool '${toolName}' matches its pinned descriptor but the descriptor does not declare ` +
        `annotations.readOnlyHint: true. Use a bare-name allowlist entry only if you have verified it is read-only.`,
    };
  }
  return { allow: true };
}

/**
 * Read-only Bash command allowlist for `intent: 'explore'`. Sub-agents may
 * call `run_terminal` only when the command (first argv token) is one of
 * these.
 *
 * The list intentionally excludes anything that writes to the working
 * tree, mutates git state, or hits the network. `grep`, `find`, and
 * `tree` are present for filesystem enumeration; `cat`, `head`, `tail`,
 * `wc` are present for content inspection; `git status` / `log` / `diff`
 * / `show` / `rev-parse` are present for read-only git introspection.
 */
export const EXPLORE_READONLY_BASH_COMMANDS: readonly string[] = [
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "find",
  "tree",
  "grep",
  "rg",
  "file",
  "stat",
  "pwd",
  "echo",
  "git",
];

/**
 * Read-only git subcommand allowlist. When `command === 'git'`, the first
 * positional arg must be one of these. The intent is to keep `git status`
 * / `git log` callable while rejecting `git push`, `git commit`, etc.
 */
export const EXPLORE_READONLY_GIT_SUBCOMMANDS: readonly string[] = [
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "config",
  "remote",
  "branch",
  "describe",
  "name-rev",
  "for-each-ref",
];

/**
 * Decision returned by `evaluateExploreToolCall`. `allow: true` means the
 * tool call passes the read-only check; `allow: false` carries a stable
 * machine-readable reason code plus a human-readable message that the
 * sub-agent dispatch layer surfaces in the tool result.
 */
export interface PolicyDecision {
  readonly allow: boolean;
  readonly reason?:
    | "tool-not-in-allowlist"
    | "bash-command-not-allowed"
    | "git-subcommand-not-allowed"
    | "no-command"
    | "shell-control-not-allowed"
    | "argument-not-allowed"
    | "mcp-not-trusted"
    | "mcp-descriptor-changed"
    | "mcp-not-read-only";
  readonly message?: string;
}

export interface ToolCallContext {
  readonly intent: SubAgentIntent;
  readonly toolName: ToolName;
  /**
   * When `toolName === 'run_terminal'`, the command string the sub-agent is
   * about to execute. Pass the full shell string; the policy parses out
   * the first token.
   */
  readonly command?: string;
  /**
   * Optional per-policy extra allowlist for run_terminal commands.
   * Defaults to `EXPLORE_READONLY_BASH_COMMANDS`. The dispatch layer reads
   * this from the user's settings so the allowlist can be widened
   * project-by-project without editing source.
   */
  readonly extraReadOnlyBashCommands?: readonly string[];
  /** Live descriptor facts for an MCP tool call. */
  readonly mcp?: McpToolFacts;
  /** Operator trust entries that may admit MCP tools; empty means every MCP tool is denied. */
  readonly trustedMcpTools?: readonly ExploreMcpTrustEntry[];
}

/**
 * Characters that chain, redirect, background or substitute shell commands in
 * bash, PowerShell or cmd. Explore commands are refused when any appears, even
 * inside quotes: quoting rules differ by dialect, so a string one shell treats as
 * quoted another may execute.
 */
const SHELL_CONTROL_SEQUENCES: readonly string[] = [";", "|", "&", "<", ">", "`", "$(", "\n", "\r"];

/** Arguments that make an otherwise read-only command write, delete or execute. */
const FORBIDDEN_ARGS: Readonly<Record<string, readonly string[]>> = {
  find: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"],
  tree: ["-o", "--output"],
  // --hostname-bin runs a program (v2.17.0 T127, adversarial review).
  rg: ["--pre", "--hostname-bin"],
  // -C / --compile writes a compiled magic file (v2.17.0 T127, adversarial review).
  file: ["-C", "--compile"],
  git: ["--output"],
};

/**
 * True when `arg` uses a forbidden single-letter option with its value attached
 * (`tree -ofile.txt` writes file.txt just like `tree -o file.txt`).
 */
function attachedShortOption(arg: string, forbidden: string): boolean {
  return /^-[A-Za-z]$/u.test(forbidden) && arg.length > 2 && arg.startsWith(forbidden) && !arg.startsWith("--");
}

const GIT_CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "get", "list"]);
const GIT_CONFIG_WRITE_FLAGS = new Set(["--add", "--unset", "--unset-all", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit", "set", "unset", "rename-section", "remove-section", "edit"]);
const GIT_BRANCH_WRITE_FLAGS = new Set(["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-f", "--force", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description", "-t", "--track", "--no-track", "--create-reflog"]);
const GIT_BRANCH_LIST_FLAGS = new Set(["-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"]);
const GIT_REMOTE_READ_ARGS = new Set(["-v", "--verbose", "show", "get-url"]);

/**
 * True when `arg` names `option` as git's option parser reads it: the exact
 * option, `option=value`, or an abbreviation of a long option (git accepts any
 * unambiguous prefix, and an ambiguous one is refused here on purpose).
 * v2.17.0 T127 (adversarial D3): `git branch --set-upstream-t=x` wrote `.git/config`.
 */
function namesGitOption(arg: string, option: string): boolean {
  if (arg === option || arg.startsWith(`${option}=`)) return true;
  if (!option.startsWith("--") || !arg.startsWith("--")) return false;
  const name = arg.split("=", 1)[0]!;
  return name.length >= 4 && option.startsWith(name);
}

/** Single-letter git branch flags that write; a cluster such as `-df` or `-ufeat` carries them too. */
const GIT_BRANCH_WRITE_LETTERS = /^-[A-Za-z]*[dDmMcCfut]/u;

function argumentRefusal(head: string, tokens: readonly string[]): string | null {
  const args = tokens.slice(1);
  for (const forbidden of FORBIDDEN_ARGS[head] ?? []) {
    const hit = args.find((arg) =>
      head === "git"
        ? namesGitOption(arg, forbidden)
        : arg === forbidden || arg.startsWith(`${forbidden}=`) || attachedShortOption(arg, forbidden),
    );
    if (hit) return hit;
  }
  if (head !== "git") return null;
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "config") {
    const write = rest.find((arg) => [...GIT_CONFIG_WRITE_FLAGS].some((flag) => namesGitOption(arg, flag)));
    if (write) return write;
    return rest.some((arg) => GIT_CONFIG_READ_FLAGS.has(arg)) ? null : "config (without --get or --list)";
  }
  if (sub === "branch") {
    const write = rest.find(
      (arg) =>
        [...GIT_BRANCH_WRITE_FLAGS].some((flag) => namesGitOption(arg, flag)) ||
        (!arg.startsWith("--") && GIT_BRANCH_WRITE_LETTERS.test(arg)),
    );
    if (write) return write;
    const positional = rest.find((arg) => !arg.startsWith("-"));
    if (positional && !rest.some((arg) => GIT_BRANCH_LIST_FLAGS.has(arg.split("=")[0]!))) return positional;
    return null;
  }
  if (sub === "remote") {
    const action = rest.find((arg) => !arg.startsWith("-"));
    if (action) return GIT_REMOTE_READ_ARGS.has(action) ? null : action;
    return rest.find((arg) => !GIT_REMOTE_READ_ARGS.has(arg)) ?? null;
  }
  return null;
}

/**
 * Evaluate a sub-agent tool call against the read-only policy.
 *
 * The function is pure -- callers wire it into the dispatch layer once and
 * the tests inject fake `ToolCallContext` records directly.
 */
export function evaluateExploreToolCall(ctx: ToolCallContext): PolicyDecision {
  if (ctx.intent !== "explore") return { allow: true };

  // Runtime MCP tools: admitted only by operator trust, never by name.
  if (isMcpToolName(ctx.toolName)) {
    return evaluateExploreMcpAdmission(ctx.toolName, ctx.mcp, ctx.trustedMcpTools ?? []);
  }

  // Non-bash tools: pure allowlist check.
  if (ctx.toolName !== "run_terminal") {
    if (EXPLORE_READONLY_TOOLS.includes(ctx.toolName)) {
      return { allow: true };
    }
    return {
      allow: false,
      reason: "tool-not-in-allowlist",
      message:
        `Sub-agent with intent='explore' may not call '${ctx.toolName}'. ` +
        `Allowed tools: ${EXPLORE_READONLY_TOOLS.join(", ")}, run_terminal (with read-only command).`,
    };
  }

  // run_terminal path -- parse first argv token.
  const command = (ctx.command ?? "").trim();
  if (command.length === 0) {
    return {
      allow: false,
      reason: "no-command",
      message: "Sub-agent with intent='explore' invoked run_terminal with an empty command.",
    };
  }

  const control = SHELL_CONTROL_SEQUENCES.find((sequence) => command.includes(sequence));
  if (control !== undefined) {
    return {
      allow: false,
      reason: "shell-control-not-allowed",
      message:
        `Sub-agent with intent='explore' may run only one plain read-only command; ` +
        `refused because it contains ${JSON.stringify(control)} (chaining, piping, redirection or substitution). ` +
        `Run a single command, or use grep_codebase / read_file for patterns that need these characters.`,
    };
  }

  const tokens = tokenizeCommandLine(command);
  const head = tokens[0];
  if (!head) {
    return {
      allow: false,
      reason: "no-command",
      message: "Sub-agent with intent='explore' invoked run_terminal with no command name.",
    };
  }

  const allowed = ctx.extraReadOnlyBashCommands ?? EXPLORE_READONLY_BASH_COMMANDS;
  if (!allowed.includes(head)) {
    return {
      allow: false,
      reason: "bash-command-not-allowed",
      message:
        `Sub-agent with intent='explore' may not run '${head}'. ` +
        `Allowed read-only commands: ${allowed.join(", ")}.`,
    };
  }

  // git is the one head command with subcommand-level discrimination.
  if (head === "git") {
    const sub = tokens[1];
    if (!sub || !EXPLORE_READONLY_GIT_SUBCOMMANDS.includes(sub)) {
      return {
        allow: false,
        reason: "git-subcommand-not-allowed",
        message:
          `Sub-agent with intent='explore' may only run read-only git subcommands ` +
          `(${EXPLORE_READONLY_GIT_SUBCOMMANDS.join(", ")}); refused '${sub ?? "(none)"}'.`,
      };
    }
  }

  const refusedArgument = argumentRefusal(head, tokens);
  if (refusedArgument !== null) {
    return {
      allow: false,
      reason: "argument-not-allowed",
      message:
        `Sub-agent with intent='explore' may not run '${head}' with '${refusedArgument}': ` +
        `that form writes, deletes or executes. Use the read-only form of the command.`,
    };
  }

  return { allow: true };
}

/**
 * Specialist / sub-agent definition lint surface. The dispatch layer (and
 * the `nexus-check` linter rule for `.claude/agents/` definitions) calls
 * this on every specialist load to flag definitions that combine
 * `intent: 'explore'` with write tools.
 *
 * Returns an array of human-readable findings (empty when clean). Tests
 * exercise the function directly with synthetic specialist records.
 */
export interface ExploreLintInput {
  readonly intent: SubAgentIntent;
  readonly toolScope: readonly ToolName[];
  /** Optional source path used in error messages (e.g. `.claude/agents/foo.md`). */
  readonly sourcePath?: string;
}

const WRITE_TOOL_NAMES: readonly ToolName[] = [
  "write_file",
  "edit_file",
  "apply_patch",
  "create_file",
  "delete_file",
  "modify_file",
];

export function lintExploreSpecialist(input: ExploreLintInput): readonly string[] {
  if (input.intent !== "explore") return [];
  const findings: string[] = [];
  const where = input.sourcePath ? ` in ${input.sourcePath}` : "";

  for (const tool of input.toolScope) {
    if (WRITE_TOOL_NAMES.includes(tool)) {
      findings.push(
        `Specialist${where} declares intent='explore' but lists write tool '${tool}' ` +
          `in its toolScope. Explore sub-agents must be read-only; remove the tool or ` +
          `change intent.`,
      );
    }
    // run_terminal is allowed but warned about so the author confirms the
    // bash command allowlist is intended.
    if (tool === "run_terminal") {
      findings.push(
        `Specialist${where} declares intent='explore' AND includes 'run_terminal'. ` +
          `Confirm the read-only bash command allowlist applies (see ` +
          `EXPLORE_READONLY_BASH_COMMANDS); the dispatch layer enforces it at call time.`,
      );
    }
  }
  return findings;
}

/**
 * Minimal POSIX-ish command-line tokenizer. Handles single + double quotes
 * and backslash escapes; ignores environment-variable assignments and
 * pipes (the policy operates on the head command only, so anything past a
 * pipe / redirect is out of scope for the allowlist check -- we tokenize
 * up to the first such operator and return what we have).
 *
 * The tokenizer is intentionally compact -- it is not a full shell parser
 * and is not used for anything beyond extracting `argv[0]` and `argv[1]`.
 */
export function tokenizeCommandLine(line: string): readonly string[] {
  const out: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  const flush = () => {
    if (current.length > 0) out.push(current);
    current = "";
  };
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length && !inSingle) {
      current += line[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i += 1;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === " " || ch === "\t") {
        flush();
        i += 1;
        continue;
      }
      // Stop tokenizing at the first pipe / redirect / semicolon so the
      // head command is unambiguous. Anything past these is irrelevant
      // to the allowlist check.
      if (ch === "|" || ch === ";" || ch === ">" || ch === "<" || ch === "&") {
        flush();
        return out;
      }
    }
    current += ch;
    i += 1;
  }
  flush();
  return out;
}
