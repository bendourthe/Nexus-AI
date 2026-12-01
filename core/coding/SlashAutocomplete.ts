/**
 * v1.1.0 Phase 11.5 -- daemon-side slash-command autocomplete.
 *
 * The Phase 11 chat panel forwards `tab` keystrokes for completion via
 * `coding.chat.autocomplete` IPC and renders the resulting suggestions.
 * The daemon owns the skill catalog and the `preferUpstream` setting; the
 * extension does not duplicate any of that state. This module ships the
 * pure handler the daemon mounts behind that method id.
 *
 * The desktop module already has `filterSlashCommandsWithSkills` in
 * `desktop/src/modules/coding/slashCommands.ts`; the daemon handler
 * delegates to a structurally-identical implementation here so the
 * extension webview and the desktop module produce identical suggestion
 * lists for the same `(input, skills, preferUpstream)` triple.
 */

export type SlashNamespace = "builtin" | "user" | "nexus-hub";

export interface SlashSuggestion {
  readonly name: string;
  readonly description: string;
  readonly template: string;
  readonly namespace?: SlashNamespace;
  readonly skillId?: string;
}

export interface SlashSkillRecord {
  readonly id: string;
  readonly displayName: string;
  readonly namespace: "user" | "nexus-hub";
  readonly description?: string;
}

export interface AutocompleteRequest {
  readonly input: string;
  readonly preferUpstream: boolean;
}

export interface AutocompleteContext {
  readonly builtins: readonly SlashSuggestion[];
  readonly skills: readonly SlashSkillRecord[];
}

const PREFER_UPSTREAM_ORDER: Record<SlashNamespace, number> = {
  "nexus-hub": 0,
  user: 1,
  builtin: 2,
};

const PREFER_USER_ORDER: Record<SlashNamespace, number> = {
  user: 0,
  "nexus-hub": 1,
  builtin: 2,
};

function filterBuiltins(
  input: string,
  builtins: readonly SlashSuggestion[],
): readonly SlashSuggestion[] {
  if (!input) return builtins;
  if (!input.startsWith("/")) return [];
  const needle = input.slice(1).toLowerCase();
  if (needle === "") return builtins;
  return builtins.filter((c) => c.name.toLowerCase().startsWith(needle));
}

function toSuggestion(skill: SlashSkillRecord): SlashSuggestion {
  return Object.freeze({
    name: skill.displayName,
    description: skill.description ?? `Skill from ${skill.namespace}.`,
    template: `/${skill.displayName} `,
    namespace: skill.namespace,
    skillId: skill.id,
  });
}

function rankFor(ns: SlashNamespace | undefined, preferUpstream: boolean): number {
  const table = preferUpstream ? PREFER_UPSTREAM_ORDER : PREFER_USER_ORDER;
  return table[ns ?? "builtin"] ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Daemon-side handler for the `coding.chat.autocomplete` IPC. Returns
 * builtin entries first (preserves the existing UI), then skill-backed
 * entries grouped by display name with the `preferUpstream`-favoured
 * namespace leading inside each pair.
 *
 * Pure function -- no fs / network. The caller injects the live catalog
 * via `context.skills`.
 */
export function autocompleteSlashCommands(
  request: AutocompleteRequest,
  context: AutocompleteContext,
): readonly SlashSuggestion[] {
  const builtinHits = filterBuiltins(request.input, context.builtins);
  if (request.input && !request.input.startsWith("/")) return builtinHits;

  const needle = request.input.startsWith("/")
    ? request.input.slice(1).toLowerCase()
    : "";
  const skillHits = context.skills
    .map(toSuggestion)
    .filter((c) => needle === "" || c.name.toLowerCase().startsWith(needle));

  const groups = new Map<string, SlashSuggestion[]>();
  for (const hit of skillHits) {
    const key = hit.name.toLowerCase();
    const arr = groups.get(key) ?? [];
    arr.push(hit);
    groups.set(key, arr);
  }
  const skillOut: SlashSuggestion[] = [];
  for (const group of groups.values()) {
    const collides = new Set(group.map((g) => g.namespace)).size > 1;
    const ordered = [...group]
      .sort(
        (a, b) =>
          rankFor(a.namespace, request.preferUpstream) -
          rankFor(b.namespace, request.preferUpstream),
      )
      // v2.17.0 T049: a same-name pair inserts explicit templates.
      .map((s) =>
        collides && (s.namespace === "user" || s.namespace === "nexus-hub")
          ? { ...s, template: slashTemplate(s.name, s.namespace, true) }
          : s,
      );
    skillOut.push(...ordered);
  }
  return Object.freeze([...builtinHits, ...skillOut]);
}

export const AUTOCOMPLETE_IPC_METHOD = "coding.chat.autocomplete";

// ---------------------------------------------------------------------------
// v2.17.0 T049 (DF-197, DF-198, DF-220): ONE resolution contract for the
// autocomplete and for slash execution in both the desktop sidecar and the
// VS Code extension.
// ---------------------------------------------------------------------------

export type SkillNamespaceChoice = "user" | "nexus-hub";

export interface SlashInvocation {
  readonly name: string;
  readonly args: string;
  /** Set when the user typed an explicit namespace (`/user/x`, `/nexus-hub/x`). */
  readonly namespace: SkillNamespaceChoice | null;
}

const EXPLICIT_FORM = /^\/(user|nexus-hub)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]*))?$/;
const BARE_FORM = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]*))?$/;

/** Parse `/user/<name>`, `/nexus-hub/<name>` or `/<name>` with trailing arguments. */
export function parseSlashInvocation(input: string): SlashInvocation | null {
  const text = input.trimStart();
  const explicit = EXPLICIT_FORM.exec(text);
  if (explicit) {
    return { namespace: explicit[1] as SkillNamespaceChoice, name: explicit[2]!, args: (explicit[3] ?? "").trim() };
  }
  const bare = BARE_FORM.exec(text);
  if (bare) return { namespace: null, name: bare[1]!, args: (bare[2] ?? "").trim() };
  return null;
}

/**
 * Pick the namespace a slash invocation runs. An explicit namespace is always
 * honored (or refused when that variant does not exist). A bare name that
 * exists in both namespaces follows the setting: `preferUpstream` false runs
 * the user's skill, true runs the Nexus-Hub one. Otherwise whichever exists.
 */
export function resolveSlashNamespace(
  invocation: SlashInvocation,
  available: { readonly user: boolean; readonly hub: boolean },
  preferUpstream: boolean,
): SkillNamespaceChoice | null {
  if (invocation.namespace === "user") return available.user ? "user" : null;
  if (invocation.namespace === "nexus-hub") return available.hub ? "nexus-hub" : null;
  if (available.user && available.hub) return preferUpstream ? "nexus-hub" : "user";
  if (available.user) return "user";
  if (available.hub) return "nexus-hub";
  return null;
}

/**
 * The text an autocomplete entry inserts. A name that exists in both
 * namespaces inserts the explicit form, so the variant the user picked is the
 * one that runs; a unique name keeps the short form.
 */
export function slashTemplate(name: string, namespace: SkillNamespaceChoice, collides: boolean): string {
  return collides ? `/${namespace}/${name} ` : `/${name} `;
}

/** Attribution carried by tool spans while a selected skill runs. */
export interface SkillAttribution {
  readonly id: string;
  // v2.16.2 bundled built-in skills attribute as "builtin".
  readonly namespace: SkillNamespaceChoice | "builtin";
}
