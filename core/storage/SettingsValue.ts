import { DIFFUSION_TIER_CONFIGS } from "../config/DiffusionTier.js";

export type SettingsValue = null | boolean | number | string | readonly SettingsValue[] | SettingsObject;
export type SettingsObject = { readonly [key: string]: SettingsValue };
export type SettingsRead = { readonly key: string; readonly exists: boolean; readonly value: SettingsValue; readonly revision: number };
export type SettingsWrite =
  | (SettingsRead & { readonly state: "saved" | "unchanged" })
  | { readonly state: "conflict"; readonly current: SettingsRead; readonly message: string };

/** The I/O parser rejects lossy JSON coercions, cycles and non-JSON objects. */
export function parseSettingsValue(input: unknown): SettingsValue {
  const ancestors = new Set<object>();
  function visit(value: unknown, depth: number): SettingsValue {
    if (depth > 32) throw new TypeError("Settings JSON exceeds the supported nesting depth.");
    if (value === null || typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "object" || value === null) throw new TypeError("Settings values must be finite JSON data.");
    if (ancestors.has(value)) throw new TypeError("Settings JSON cannot contain cycles.");
    ancestors.add(value);
    try {
      if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("Settings JSON cannot contain symbol properties.");
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError("Settings JSON arrays must use the native array prototype.");
        if (Object.keys(value).some(key => !/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) throw new TypeError("Settings JSON arrays cannot contain extra fields.");
        const descriptors = Object.getOwnPropertyDescriptors(value);
        if (Object.entries(descriptors).some(([key, descriptor]) => key !== "length" && (!descriptor.enumerable || !("value" in descriptor)))) throw new TypeError("Settings JSON arrays cannot contain hidden or accessor fields.");
        return Array.from({ length: value.length }, (_, index) => visit(descriptors[String(index)]?.value, depth + 1));
      }
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError("Settings values must be plain JSON objects.");
      return Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(value)).sort(([a], [b]) => a.localeCompare(b)).map(([key, descriptor]) => {
        if (!descriptor.enumerable || !("value" in descriptor)) throw new TypeError("Settings JSON cannot contain hidden or accessor fields.");
        return [key, visit(descriptor.value, depth + 1)] as const;
      }));
    } finally { ancestors.delete(value); }
  }
  return visit(input, 0);
}

export function isSettingsObject(value: SettingsValue): value is SettingsObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertSettingsKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length > 200 || !/^nexus\.(?:[A-Za-z0-9_-]+\.)*[A-Za-z0-9_-]+$/.test(key)) throw new TypeError("Settings keys must start with 'nexus.' and contain a valid setting name.");
}

export function assertPublicSettingsKey(key: unknown): asserts key is string {
  assertSettingsKey(key);
  if (key === "nexus.serving.token") throw new TypeError("Manage the serving token through the dedicated Local API controls.");
}

export function isSettingsValue(input: unknown): input is SettingsValue {
  try { parseSettingsValue(input); return true; } catch { return false; }
}

export function parseModelPins(input: unknown): readonly string[] {
  if (!Array.isArray(input)) throw new TypeError("Model pins must be an array of model identifiers.");
  const pins = Array.from(input);
  if (!pins.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200 && !/[\s\u0000-\u001f]/.test(id)) || new Set(pins).size !== pins.length) throw new TypeError("Model pins must be unique, nonempty model identifiers.");
  return pins;
}

export function parseSettingValue(key: string, input: unknown): SettingsValue {
  assertSettingsKey(key);
  const value = parseSettingsValue(input);
  if (key === "nexus.memory.compression.enabled" && typeof value !== "boolean") throw new TypeError("Memory compression enabled must be a boolean.");
  if (key === "nexus.diffusion.tierOverride" && value !== null && (typeof value !== "string" || !Object.hasOwn(DIFFUSION_TIER_CONFIGS, value))) throw new TypeError("Diffusion tier override must be null or an existing diffusion tier.");
  if (key === "nexus.llm.modelPins") return parseModelPins(value);
  return value;
}

export function settingsEqual(a: SettingsValue, b: SettingsValue): boolean {
  return JSON.stringify(parseSettingsValue(a)) === JSON.stringify(parseSettingsValue(b));
}

export function assertSettingsRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError("Settings revision must be a nonnegative safe integer.");
}
