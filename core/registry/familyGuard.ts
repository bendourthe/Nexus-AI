/**
 * v2.17.0 T087 (DF-139) -- the Qwen3.8 family is deny-by-default everywhere a
 * model identity enters Nexus: catalog load and an off-catalog install, the
 * same rule the installer's catalog validator applies
 * (scripts/installer/src/nexus_installer/catalog_invariants.py).
 *
 * Qwen3.8 is a release line, not an 8B model. The negative lookahead spares
 * Qwen3-8B (`qwen3:8b`, `Qwen/Qwen3-8B`), a real, unrelated dense 8B model.
 * Separators include `p` (`qwen3p8`), and every identity surface is checked,
 * so a re-upload whose repo name drops the version is still caught by its
 * family, name or display name.
 *
 * An id is admitted only after docs/reference/model-acceptance.md is satisfied
 * for that exact artifact; the list is empty on purpose.
 */

export const QWEN38_FAMILY_PATTERN = /qwen[._\-: ]?3[._\-: p]?8(?![bB]\b)/i;

export const QWEN38_ADMITTED_IDS: ReadonlySet<string> = new Set<string>();

/**
 * The identity-bearing part of a ModelSpec. Declared here rather than imported
 * so catalog.ts can call the guard without an import cycle.
 */
export interface IdentityFields {
  readonly id: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly family?: string;
  readonly tag?: string;
  readonly origin?: string;
  readonly source?: { readonly url?: string; readonly repo?: string };
  readonly weights?: { readonly files?: readonly unknown[]; readonly variants?: readonly unknown[] };
}

/** Every identity or source-alias string a spec carries, with where it came from. */
export function identitySurfaces(spec: IdentityFields): readonly (readonly [string, string])[] {
  const out: [string, string][] = [];
  const add = (where: string, value: unknown): void => {
    if (typeof value === "string" && value.length > 0) out.push([where, value]);
  };
  add("id", spec.id);
  add("name", spec.name);
  add("displayName", spec.displayName);
  add("family", spec.family);
  add("tag", spec.tag);
  add("origin", spec.origin);
  add("source.url", spec.source?.url);
  add("source.repo", spec.source?.repo);
  // Off-catalog specs are unvalidated here: malformed entries are skipped and
  // left for weightsInstallPolicy to refuse with its own message.
  const repoOf = (file: unknown): unknown =>
    typeof file === "object" && file !== null ? (file as { repo?: unknown }).repo : undefined;
  const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
  list(spec.weights?.files).forEach((file, index) => add(`weights.files[${index}].repo`, repoOf(file)));
  list(spec.weights?.variants).forEach((variant, v) => {
    const files = typeof variant === "object" && variant !== null ? (variant as { files?: unknown }).files : undefined;
    list(files).forEach((file, index) => add(`weights.variants[${v}].files[${index}].repo`, repoOf(file)));
  });
  return out;
}

/** The first surface naming the Qwen3.8 family on a non-admitted spec, or null. */
export function qwen38Violation(
  spec: IdentityFields,
  admitted: ReadonlySet<string> = QWEN38_ADMITTED_IDS,
): string | null {
  if (admitted.has(spec.id)) return null;
  const hit = identitySurfaces(spec).find(([, value]) => QWEN38_FAMILY_PATTERN.test(value));
  return hit ? hit[0] : null;
}

/** Throw before any effect when a spec names the non-admitted Qwen3.8 family. */
export function assertFamilyAdmitted(spec: IdentityFields, context: string): void {
  const where = qwen38Violation(spec);
  if (where !== null) {
    throw new Error(
      `${context}: ${spec.id} names the Qwen3.8 family in ${where}, which is not admitted. See docs/reference/model-acceptance.md`,
    );
  }
}
