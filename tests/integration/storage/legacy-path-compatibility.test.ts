import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import packageJson from "../../../package.json";
import { SETTINGS_KEY_MAP, LEGACY_TO_NEW, splitSettingKey } from "../../../modules/coding/config/settingsKeyMap.js";
import { SettingsCompat, type ConfigInspection, type WorkspaceConfigurationLike } from "../../../modules/coding/config/SettingsCompat.js";
import { buildDoctorReport } from "../../../core/diagnostics/DoctorReport.js";
import { runStorageMigration } from "../../../core/storage/StorageMigration.js";
import { nexusHome, legacyGemmaHome } from "../../../core/storage/paths.js";
import { matchesSecretPath } from "../../../modules/coding/utils/secretPaths.js";

const properties: Record<string, { default?: unknown; deprecationMessage?: string }> = packageJson.contributes.configuration.properties;
function removeOwnedHome(home: string): void {
  expect(path.dirname(path.resolve(home))).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(home).startsWith("nexus-legacy-contract-")).toBe(true);
  fs.rmSync(home, { recursive: true, force: true });
}

describe("legacy storage and settings compatibility (T016)", () => {
  it("protects canonical and legacy storage aliases in both runtime and repository-hook matchers", async () => {
    const hook = await import(path.resolve("scripts/hooks/lib/secret-paths.mjs")) as { matchesSecretPath: typeof matchesSecretPath };
    for (const match of [matchesSecretPath, hook.matchesSecretPath]) {
      for (const file of [".nexus/mcp.json", ".gemma-code/mcp.json", "nested/.gemma-code/mcp.json", "nested\\.gemma-code\\mcp.json"]) expect(match(file), file).toBe(true);
      expect(match(".gemma-code/private.md", ["**/.gemma-code/private.md"])).toBe(true);
      expect(match(".gemma-code/notes.md")).toBe(false);
      expect(match(".gemma-code-sibling/mcp.json")).toBe(false);
    }
  });

  it("gives every retained schema alias its actual canonical target without an expired sunset claim", () => {
    const legacy = Object.entries(properties).filter(([key]) => key.startsWith("gemma-code."));
    expect(legacy.length).toBe(58);
    for (const [key, property] of legacy) {
      expect(LEGACY_TO_NEW[key], key).toBeDefined();
      expect(property.deprecationMessage, key).toContain(LEGACY_TO_NEW[key]);
      expect(property.deprecationMessage, key).toContain("remains supported for compatibility");
      expect(property.deprecationMessage, key).not.toMatch(/removed in|will be removed/i);
    }
  });

  it.each(Object.entries(SETTINGS_KEY_MAP))("retains %s <- %s resolution and one truthful warning", (canonical, legacy) => {
    const { section, leaf } = splitSettingKey(legacy);
    const value = properties[legacy]?.default ?? "compatibility-value";
    const warnings: string[] = [];
    const shim = new SettingsCompat((requestedSection): WorkspaceConfigurationLike => ({
      get: () => undefined,
      inspect: <T>(requestedLeaf: string): ConfigInspection<T> => requestedSection === section && requestedLeaf === leaf ? { globalValue: value as T } : {},
    }), warning => warnings.push(warning));
    expect(shim.get<unknown>(canonical, "missing")).toEqual(value);
    expect(shim.get<unknown>(canonical, "missing")).toEqual(value);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(legacy);
    expect(warnings[0]).toContain(canonical);
    expect(warnings[0]).toContain("remains supported for compatibility");
    expect(warnings[0]).not.toMatch(/removed in/i);
  });

  it.each([false, true])("does not tell users legacy data was copied or can be deleted merely from its presence (marker=%s)", marker => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-legacy-contract-"));
    try {
      const oldRoot = legacyGemmaHome(() => home), currentRoot = nexusHome(() => home);
      fs.mkdirSync(oldRoot);fs.mkdirSync(currentRoot);
      const oldFile = path.join(oldRoot, "memory.db"), currentFile = path.join(currentRoot, "memory.db");
      fs.writeFileSync(oldFile, "unmigrated bytes");fs.writeFileSync(currentFile, "different current bytes");
      if (marker) fs.writeFileSync(path.join(currentRoot, "migrated-from-gemma-code.txt"), "historical marker");
      const report = buildDoctorReport({ nexusHome: currentRoot, legacyGemmaHome: oldRoot });
      const legacy = report.findings.find(finding => finding.category === "legacy-state");
      expect(legacy?.detail).toContain("does not prove");
      expect(legacy?.detail).not.toContain("already copied");
      expect(legacy?.suggestion).not.toMatch(/delete|remove/i);
      expect(fs.readFileSync(oldFile, "utf8")).toBe("unmigrated bytes");
      expect(fs.readFileSync(currentFile, "utf8")).toBe("different current bytes");
    } finally { removeOwnedHome(home); }
  });

  it("retains the explicit Windows compatibility migration without deleting old data or overwriting newer data on retry", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-legacy-contract-"));
    try {
      const oldRoot = legacyGemmaHome(() => home), currentRoot = nexusHome(() => home);
      fs.mkdirSync(path.join(oldRoot, "memory"), { recursive: true });
      const oldFile = path.join(oldRoot, "memory", "user.md"), currentFile = path.join(currentRoot, "memory", "user.md");
      const bytes = Buffer.from("original user data");fs.writeFileSync(oldFile, bytes);
      const migrated = runStorageMigration({ homeDirFn: () => home, platform: "win32" });
      expect(migrated).toMatchObject({ status: "migrated", legacyPreserved: true, legacySymlinked: false });
      expect(fs.readFileSync(oldFile)).toEqual(bytes);expect(fs.readFileSync(currentFile)).toEqual(bytes);
      fs.writeFileSync(currentFile, "new current data");
      expect(runStorageMigration({ homeDirFn: () => home, platform: "win32" }).status).toBe("already-migrated");
      expect(fs.readFileSync(currentFile, "utf8")).toBe("new current data");
      expect(fs.readFileSync(oldFile)).toEqual(bytes);
    } finally { removeOwnedHome(home); }
  });
});
