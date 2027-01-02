// v1.0.0 Phase 3.6 -- slash-command catalog (frontend-side).
//
// The existing slash-command parser lives in
// `modules/coding/chat/SlashCommandRouter.ts` (still under the legacy
// `src/chat/` tree during the one-cycle compat window). The desktop chat
// input does not parse commands itself; it pre-fills the chat composer with
// the selected entry's `template` and routes execution through the IPC
// `coding.session.sendMessage` call. The exhaustive parity check (every
// slash command in the catalog producing identical output to the VS Code
// reference) is tracked in v1.0.0 known-gaps and runs as the Phase 3.7
// operator action.
//
// v1.1.0 Phase 8.4: skill-backed slash commands (user / nexus-hub) can be
// folded into the autocomplete via `filterSlashCommandsWithSkills`. When
// two skills share a display name, the `nexus.skills.preferUpstream`
// setting controls which one appears first (closes 10.P2.JJJ).

import { autocompleteSlashCommands } from "../../../../core/coding/SlashAutocomplete";

export interface SlashCommand {
  /** Command name without the leading slash (e.g. "plan", "review-pr"). */
  readonly name: string;
  readonly description: string;
  /** Composer pre-fill when the user picks this entry from the dropdown. */
  readonly template: string;
  /**
   * v1.1.0 Phase 8.4 -- where this command came from. Built-ins omit
   * the field. Skill-backed entries carry their namespace so the UI can
   * render a "nexus-hub" / "user" badge and the ordering policy can
   * differentiate between same-named candidates.
   */
  readonly namespace?: "builtin" | "user" | "nexus-hub";
  /** Optional canonical skill id (e.g. `nexus-hub/code-quality`). */
  readonly skillId?: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = Object.freeze([
  { name: "plan", description: "Switch to Plan mode for the current task.", template: "/plan " },
  { name: "clear", description: "Clear the current session's chat history.", template: "/clear" },
  { name: "commit", description: "Generate a structured commit message.", template: "/commit" },
  { name: "review-pr", description: "Run an autonomous PR review on the current branch.", template: "/review-pr " },
  { name: "curate", description: "Run the memory curator (use --dry-run to preview).", template: "/curate --dry-run" },
  { name: "trace", description: "Open the trace dashboard (status / clear / start).", template: "/trace status" },
  { name: "thinking-mode", description: "Toggle thinking mode (off / think / think hard / ultrathink).", template: "/thinking-mode think" },
  { name: "harness", description: "Inspect or switch the session harness scaffold profile.", template: "/harness " },
  { name: "skill-metrics", description: "Print skill activation metrics.", template: "/skill-metrics" },
  { name: "memory", description: "Inspect or mutate the four-layer memory.", template: "/memory status" },
  // v1.1.0 Phase 6.3 - 6.5 -- hybrid retrieval + write + delete surfaces.
  { name: "recall", description: "Hybrid-search memory for a query and render the top-10 hits.", template: "/recall " },
  { name: "remember", description: "Write a working-tier observation tagged with the current session.", template: "/remember " },
  { name: "forget", description: "Delete memories by id or pattern (prompts for confirmation).", template: "/forget --id " },
  // v1.1.0 Phase 9.2 -- opt-in file compressor (gated by nexus.memory.compression.enabled).
  { name: "memory-compress", description: "Compress a file into a semantic-tier observation via the local Ollama model (opt-in).", template: "/memory-compress " },
  { name: "verify", description: "Verify the most recent agent claim against the workspace.", template: "/verify" },
  { name: "research", description: "Run a research sub-agent on the current question.", template: "/research " },
  { name: "agents", description: "Inspect loaded AGENTS.md files, byte sizes, and token counts (/agents reload).", template: "/agents" },
  { name: "help", description: "List available slash commands.", template: "/help" },
]);

export function listSlashCommands(): readonly SlashCommand[] {
  return SLASH_COMMANDS;
}

/**
 * Return entries whose name starts with `prefix` (case-insensitive), preserving
 * catalog order. An empty prefix returns the full list; a non-slash prefix
 * returns the empty list. `/` alone returns the full list.
 */
export function filterSlashCommands(input: string): readonly SlashCommand[] {
  if (!input) return SLASH_COMMANDS;
  if (!input.startsWith("/")) return [];
  const needle = input.slice(1).toLowerCase();
  if (needle === "") return SLASH_COMMANDS;
  return SLASH_COMMANDS.filter((c) => c.name.toLowerCase().startsWith(needle));
}

// ---------------------------------------------------------------------------
// v1.1.0 Phase 8.4 -- skill-augmented autocomplete with preferUpstream
// ---------------------------------------------------------------------------

/**
 * Minimal projection of a `SkillRecord` (from `core/skills/SkillCatalog.ts`)
 * that the autocomplete needs. Kept structural so the desktop module does
 * not depend on the core skills types directly.
 */
export interface SkillForAutocomplete {
  /** Canonical id (e.g. `nexus-hub/code-quality` or `user/code-quality`). */
  readonly id: string;
  /** Display name (slash-command surface uses this verbatim as the name). */
  readonly displayName: string;
  /** Provenance source. Determines ordering when names collide. */
  readonly namespace: "builtin" | "user" | "nexus-hub";
  /** Short description -- rendered next to the entry in the dropdown. */
  readonly description?: string;
}

export interface FilterOptions {
  /**
   * When `true`, same-named user / nexus-hub pairs surface the nexus-hub
   * variant first. When `false` (default), the user variant wins.
   */
  readonly preferUpstream?: boolean;
}

/**
 * Return autocomplete entries for `input`, folding skill-backed commands
 * into the catalog. Builtin entries are always listed first (preserves
 * the existing UI); skills follow, ordered by `preferUpstream`. When two
 * skills (user + nexus-hub) share a `displayName`, both appear in the
 * dropdown so the user can pick explicitly; the `preferUpstream` flag
 * decides which one comes first within that pair.
 *
 * Pure function -- no I/O, no settings reads. Callers (the chat
 * composer) read `nexus.skills.preferUpstream` from `SettingsStore`
 * once and pass the boolean in.
 */
export function filterSlashCommandsWithSkills(
  input: string,
  skills: readonly SkillForAutocomplete[],
  opts: FilterOptions = {},
): readonly SlashCommand[] {
  // v2.17.0 T067 (DF-165): the composer uses the shared projection the
  // command router uses. Its own copy wrote the same `/name ` template for
  // two skills that share a name, so picking either inserted ambiguous text;
  // the shared projection writes `/<namespace>/<name> ` on a collision.
  return autocompleteSlashCommands(
    { input, preferUpstream: opts.preferUpstream ?? false },
    {
      builtins: filterSlashCommands("").map((c) => ({ name: c.name, description: c.description, template: c.template })),
      skills: skills
        .filter((s): s is SkillForAutocomplete & { namespace: "user" | "nexus-hub" } => s.namespace !== "builtin")
        .map((s) => ({
          id: s.id,
          displayName: s.displayName,
          namespace: s.namespace,
          ...(s.description !== undefined ? { description: s.description } : {}),
        })),
    },
  );
}

// ---------------------------------------------------------------------------
// v2.2.0 Phase 3 (3.3) -- Nexus-Hub command discovery.
//
// The desktop Agentic composer had NO harness discovery: it rendered a frozen
// 16-entry array sliced to 8, so hub commands were unreachable and most
// built-ins were invisible. (The VS Code extension did wire the hub loader;
// the desktop app never constructed it.) These helpers merge the two sources
// for the composer without touching the prompt: only names and descriptions
// cross this boundary, never command bodies, so discovery costs no context.
// ---------------------------------------------------------------------------

/** A hub command as returned by the sidecar `commands.list` IPC. */
export interface HubCommandDescriptor {
  readonly name: string;
  readonly description: string;
  /** v2.17.0 T049: installed user skills are listed as `user`. */
  readonly source: "builtin" | "nexus-hub" | "user";
}

/**
 * Convert a hub or user descriptor into a composer entry. A user skill always
 * inserts its explicit `/user/<name>` form (that is how the dispatcher selects
 * it); a Hub command inserts the explicit `/nexus-hub/<name>` form only when a
 * same-name user skill exists, so the picked variant is the one that runs.
 */
export function toSlashCommandFromHub(descriptor: HubCommandDescriptor, collides = false): SlashCommand {
  const user = descriptor.source === "user";
  const builtin = descriptor.source === "builtin";
  return {
    name: descriptor.name,
    description:
      descriptor.description ||
      `${user ? "Your skill" : builtin ? "Built-in skill" : "Nexus-Hub command"}: ${descriptor.name}`,
    template: user ? `/user/${descriptor.name} ` : !builtin && collides ? `/nexus-hub/${descriptor.name} ` : `/${descriptor.name} `,
    namespace: user ? "user" : builtin ? "builtin" : "nexus-hub",
  };
}

/**
 * Merge built-ins with hub commands, filtered by the composer input.
 *
 * Built-ins always win a name collision and are never shadowed by a hub
 * command of the same name (mirrors the router's precedence, so what the
 * dropdown offers is what actually executes). Malformed hub entries - missing
 * or non-string names - are skipped rather than breaking the dropdown.
 */
export function filterSlashCommandsWithHub(
  input: string,
  hubCommands: readonly HubCommandDescriptor[],
  preferUpstream = false,
): readonly SlashCommand[] {
  const builtinHits = filterSlashCommands(input);
  if (input && !input.startsWith("/")) return builtinHits; // == []

  const builtinNames = new Set(SLASH_COMMANDS.map((c) => c.name.toLowerCase()));
  // The needle also matches the explicit forms (`/user/x`, `/nexus-hub/x`).
  const needle = (input.startsWith("/") ? input.slice(1).toLowerCase() : "").replace(/^(user|nexus-hub)\//, "");
  const seen = new Set<string>();
  const byName = new Map<string, HubCommandDescriptor[]>();

  for (const raw of hubCommands) {
    const name = typeof raw?.name === "string" ? raw.name.trim() : "";
    if (!name) continue; // malformed entry: skip, never throw
    const key = name.toLowerCase();
    const seenKey = `${raw.source}:${key}`;
    if (builtinNames.has(key) || seen.has(seenKey)) continue;
    if (needle !== "" && !key.startsWith(needle)) continue;
    seen.add(seenKey);
    byName.set(key, [...(byName.get(key) ?? []), { ...raw, name }]);
  }
  // v2.17.0 T049 (DF-197): a same-name user skill and Hub command are both
  // offered, ordered by `nexus.skills.preferUpstream` (false: yours first,
  // true: Nexus-Hub first), each inserting its explicit form.
  const rank = (s: HubCommandDescriptor["source"]): number =>
    s === "user" ? (preferUpstream ? 1 : 0) : s === "nexus-hub" ? (preferUpstream ? 0 : 1) : 2;
  const hubHits: SlashCommand[] = [];
  for (const key of [...byName.keys()].sort()) {
    const group = byName.get(key)!;
    const collides = new Set(group.map((g) => g.source)).size > 1;
    for (const d of [...group].sort((a, b) => rank(a.source) - rank(b.source))) hubHits.push(toSlashCommandFromHub(d, collides));
  }
  return [...builtinHits, ...hubHits];
}

// ---------------------------------------------------------------------------
// v2.21.11 Phase 1 (T003) -- `/agents` token-cost inspector formatter
// ---------------------------------------------------------------------------

export interface AgentsInspectorEntry {
  readonly path: string;
  readonly bytes: number;
  readonly estimatedTokens: number;
  readonly skippedReason?: string;
}

export interface AgentsInspectorSnapshot {
  readonly loaded: readonly AgentsInspectorEntry[];
  readonly skipped: readonly AgentsInspectorEntry[];
  readonly totalBytes: number;
  readonly totalEstimatedTokens: number;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/**
 * Format the `/agents` (and `/agents reload`) slash command response.
 * Unknown subcommands return a concise usage message without mutating state.
 */
export function formatAgentsCommandOutput(
  subcommand: string,
  snapshot: AgentsInspectorSnapshot | null,
): string {
  const arg = subcommand.trim().toLowerCase();
  if (arg !== "" && arg !== "reload") {
    return "Usage: /agents [reload]";
  }
  if (!snapshot || (snapshot.loaded.length === 0 && snapshot.skipped.length === 0)) {
    return "No AGENTS.md files loaded.";
  }

  const lines: string[] = [];
  if (arg === "reload") {
    lines.push("Reloaded AGENTS.md instructions for subsequent turns.");
  }
  if (snapshot.loaded.length === 0) {
    lines.push("Loaded AGENTS.md files: none");
  } else {
    lines.push(
      `Loaded AGENTS.md files (${snapshot.loaded.length}, ${formatByteSize(snapshot.totalBytes)}, ~${snapshot.totalEstimatedTokens} tokens):`,
    );
    for (const entry of snapshot.loaded) {
      lines.push(`- ${entry.path} (${formatByteSize(entry.bytes)}, ~${entry.estimatedTokens} tokens)`);
    }
  }
  if (snapshot.skipped.length > 0) {
    lines.push(`Skipped AGENTS.md files (${snapshot.skipped.length}):`);
    for (const entry of snapshot.skipped) {
      lines.push(`- ${entry.path} (${formatByteSize(entry.bytes)}, skipped: ${entry.skippedReason ?? "unknown"})`);
    }
  }
  return lines.join("\n");
}
