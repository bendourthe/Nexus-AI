/**
 * v2.17.0 T087 (DF-139): the Qwen3.8 family is refused on every identity
 * surface at catalog load and before an off-catalog install has any effect,
 * while ordinary Qwen3 8B stays legal. The same table is checked by the
 * installer's Python validator (TestQwen38FamilyGuard).
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadCatalog, validateSpec, type CatalogFile, type ModelSpec } from "../../../../core/registry/catalog.js";
import { QWEN38_FAMILY_PATTERN, identitySurfaces, qwen38Violation } from "../../../../core/registry/familyGuard.js";
import { ModelStorage } from "../../../../core/registry/ModelStorage.js";
import { NexusModelRegistry } from "../../../../core/registry/NexusModelRegistry.js";

let sandbox: string;
let catalog: CatalogFile;
beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-family-guard-"));
  catalog = await loadCatalog();
});
afterEach(async () => {
  await fs.rm(sandbox, { recursive: true, force: true });
});

function base(): ModelSpec {
  const qwen = catalog.models.find((m) => m.source.protocol === "ollama" && m.type === "llm")!;
  return {
    ...qwen,
    id: "local-coder",
    family: "coder",
    name: "local-coder",
    displayName: "Local Coder",
    tag: "27b",
    origin: undefined,
    source: { protocol: "ollama", url: "ollama://hf.co/someone/coder-27b-gguf:Q4_K_M" },
  };
}

describe("Qwen3.8 family guard (T087, DF-139)", () => {
  it.each([
    ["id", "qwen3p8:27b"],
    ["family", "qwen3.8"],
    ["name", "Qwen 3.8"],
    ["displayName", "Qwen3_8 27B Coder"],
    ["tag", "qwen3-8-27b"],
    ["origin", "Qwen/Qwen3.8-27B re-upload"],
  ] as const)("refuses the family in %s", (field, value) => {
    const spec = { ...base(), [field]: value } as ModelSpec;
    expect(qwen38Violation(spec)).toBe(field);
    expect(() => validateSpec(spec)).toThrow(new RegExp(`Qwen3\\.8 family in ${field}`));
  });

  it("refuses the family in source.url, source.repo and a weights file repo", () => {
    expect(qwen38Violation({ ...base(), source: { protocol: "ollama", url: "ollama://hf.co/x/Qwen3.8-27B-GGUF:Q4_K_M" } })).toBe("source.url");
    expect(qwen38Violation({ ...base(), source: { protocol: "huggingface", url: "https://huggingface.co/x/y", repo: "Qwen/Qwen3p8-27B" } })).toBe("source.repo");
    expect(
      qwen38Violation({
        ...base(),
        weights: { layoutVersion: 2, files: [{ path: "a.safetensors", sha256: "1".repeat(64), repo: "Qwen/Qwen3.8-27B", revision: "a".repeat(40) }] },
      }),
    ).toBe("weights.files[0].repo");
  });

  it.each([
    ["family", "qwen3"],
    ["name", "Qwen3 8B"],
    ["displayName", "Qwen3-8B Instruct"],
    ["tag", "qwen3:8b"],
    ["origin", "Qwen/Qwen3-8B-GGUF"],
    ["id", "qwen3:8b"],
  ] as const)("keeps the Qwen3 8B neighbor legal in %s", (field, value) => {
    const spec = { ...base(), [field]: value } as ModelSpec;
    expect(qwen38Violation(spec)).toBeNull();
    expect(() => validateSpec(spec)).not.toThrow();
  });

  it("admits an id only through the explicit allowlist", () => {
    const spec = { ...base(), id: "qwen3.8:27b" };
    expect(qwen38Violation(spec)).toBe("id");
    expect(qwen38Violation(spec, new Set(["qwen3.8:27b"]))).toBeNull();
  });

  it("matches the installer's pattern exactly", async () => {
    const python = await fs.readFile(path.resolve("scripts/installer/src/nexus_installer/catalog_invariants.py"), "utf8");
    const source = /QWEN38_FAMILY_PATTERN = re\.compile\(\s*r"([^"]+)"/.exec(python)?.[1];
    expect(source).toBe(QWEN38_FAMILY_PATTERN.source);
  });

  it("loads the shipped catalog, whose identity surfaces carry no family name", () => {
    const hits = catalog.models.flatMap((m) => identitySurfaces(m).filter(([, v]) => QWEN38_FAMILY_PATTERN.test(v)).map(([f]) => `${m.id}:${f}`));
    expect(hits).toEqual([]);
  });

  it("refuses an off-catalog install before any request or write", async () => {
    const root = path.join(sandbox, "models");
    await fs.mkdir(root);
    const fetch = vi.fn() as unknown as typeof globalThis.fetch;
    const registry = new NexusModelRegistry({ storage: new ModelStorage(root), catalog });
    const spec = { ...base(), id: "my-coder", family: "qwen3.8" };
    await expect(registry.install(spec, { fetch })).rejects.toThrow(/Qwen3\.8 family in family/);
    expect(fetch).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
    expect(await registry.isInstalled(spec.id)).toBe(false);
  });
});
