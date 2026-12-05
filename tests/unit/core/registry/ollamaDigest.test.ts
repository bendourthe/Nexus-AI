/**
 * v2.14.0 T016 -- the opt-in LFM2.5-24B-A2B entry: digest verification at
 * install, and the opt-in guarantees (no pre-ticked default, the coding and
 * installer catalogs agree, license note present).
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadCatalog, type ModelSpec } from "../../../../core/registry/catalog.js";
import { ModelCatalog } from "../../../../core/registry/ModelCatalog.js";
import { ModelStorage } from "../../../../core/registry/ModelStorage.js";
import { NexusModelRegistry } from "../../../../core/registry/NexusModelRegistry.js";
import { lookupAlias, toSidecarRuntime } from "../../../../core/registry/modelAliases.js";
import {
  OllamaDigestMismatchError,
  OllamaDigestUnverifiableError,
  advertisedModelDigest,
  ollamaManifestCandidates,
  ollamaManifestPath,
  pinnedGgufDigest,
  readOllamaModelDigest,
  verifyOllamaPull,
} from "../../../../core/registry/ollamaDigest.js";
import { toolFormatForModel } from "../../../../modules/coding/llm/parseAgentToolCalls.js";

const ID = "lfm2.5:24b-a2b";
const TAG = "hf.co/LiquidAI/LFM2.5-24B-A2B-GGUF:QAD-Q4_0";
const PINNED = "d1c03f73ecaf61017d70419eec9e5dc0b05d50ae26c23d522829b934fbabf8a5";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-t016-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function spec(): Promise<ModelSpec> {
  const catalog = await loadCatalog();
  const found = catalog.models.find((m) => m.id === ID);
  expect(found).toBeDefined();
  return found!;
}

async function writeManifest(modelsDir: string, digest: string): Promise<void> {
  const file = ollamaManifestPath(TAG, modelsDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${digest}` }] }),
  );
}

describe("pinned GGUF digest", () => {
  it("pins the admitted entry to its GGUF sha256 and commit", async () => {
    const s = await spec();
    expect(pinnedGgufDigest(s)).toBe(PINNED);
    expect(s.source.revision).toBe("0912d33141f77e10705345a6732bfd83f0252fdc");
  });

  it("does not check an hf.co entry that pins no commit, so its installs are unchanged", async () => {
    const catalog = await loadCatalog();
    const small = catalog.models.find((m) => m.id === "lfm2.5:2.6b")!;
    expect(small.source.revision).toBeUndefined();
    expect(pinnedGgufDigest(small)).toBeNull();
  });

  it("pins nothing for library tags or entries without exactly one real GGUF pin", () => {
    expect(pinnedGgufDigest({ source: { protocol: "ollama", url: "ollama://gemma4:12b" } })).toBeNull();
    expect(
      pinnedGgufDigest({
        source: { protocol: "ollama", url: "ollama://hf.co/x/y:Q4" },
        weights: { layoutVersion: 1, files: [{ path: "a.gguf", sha256: "0".repeat(64) }] },
      }),
    ).toBeNull();
  });

  it("reads the model layer's digest from Ollama's manifest layout", async () => {
    await writeManifest(root, PINNED);
    expect(ollamaManifestPath(TAG, root)).toBe(
      path.join(root, "manifests", "hf.co", "LiquidAI", "LFM2.5-24B-A2B-GGUF", "QAD-Q4_0"),
    );
    expect(await readOllamaModelDigest(TAG, root)).toBe(PINNED);
    expect(await readOllamaModelDigest("hf.co/none/x:Q4", root)).toBeNull();
  });
  // v2.14.0 Phase 5 deep pass: a case-sensitive store may hold the
  // repository path lowercased; the exact path is still tried first.
  it("falls back to a lowercased repository path for the manifest", async () => {
    const lowered = "hf.co/liquidai/lfm2.5-24b-a2b-gguf:QAD-Q4_0";
    expect(ollamaManifestCandidates(TAG, root)).toEqual([ollamaManifestPath(TAG, root), ollamaManifestPath(lowered, root)]);
    const file = ollamaManifestPath(lowered, root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${PINNED}` }] }),
    );
    expect(await readOllamaModelDigest(TAG, root)).toBe(PINNED);
  });
});

describe("advertised model digest (T087, WN-12)", () => {
  const blob = "a".repeat(64);
  it.each([
    [`# Modelfile\nFROM C:\\Users\\me\\.ollama\\models\\blobs\\sha256-${blob}\nTEMPLATE x`, blob],
    [`FROM /root/.ollama/models/blobs/sha256-${blob.toUpperCase()}\n`, blob],
    [`FROM /models/blobs/sha256-${blob}\nFROM /models/blobs/sha256-${"b".repeat(64)}`, blob],
    ["FROM qwen3:8b\n", null],
    [`TEMPLATE sha256-${blob}\n`, null],
    [`FROM /blobs/sha256-${blob}ff\n`, null],
  ])("reads %j", (modelfile, expected) => {
    expect(advertisedModelDigest({ modelfile })).toBe(expected);
  });

  it("returns null for a reply without a modelfile", () => {
    expect(advertisedModelDigest({})).toBeNull();
    expect(advertisedModelDigest(null)).toBeNull();
  });
});

describe("install verification", () => {
  function registryWith(digest: string | null) {
    const pull = vi.fn(async () => undefined);
    const remove = vi.fn(async () => undefined);
    return (async () => {
      const catalog = await loadCatalog();
      const registry = new NexusModelRegistry({
        storage: new ModelStorage(root),
        catalog,
        ollama: { pull, remove },
        readOllamaDigest: async () => digest,
      });
      return { registry, pull, remove };
    })();
  }

  it("installs when the pulled digest matches the pin", async () => {
    const { registry, pull, remove } = await registryWith(PINNED);
    await expect(registry.installById(ID)).resolves.toMatchObject({ id: ID, status: "installed" });
    expect(pull).toHaveBeenCalledWith(TAG, expect.anything());
    expect(remove).not.toHaveBeenCalled();
    expect(await registry.isInstalled(ID)).toBe(true);
  });

  it("fails closed and removes the pulled model when the digest is tampered", async () => {
    const { registry, remove } = await registryWith("f".repeat(64));
    await expect(registry.installById(ID)).rejects.toBeInstanceOf(OllamaDigestMismatchError);
    expect(remove).toHaveBeenCalledWith(TAG);
    expect(await registry.isInstalled(ID)).toBe(false);
  });

  // v2.17.0 T087 (WN-12): unreadable is not a mismatch. It is never accepted
  // and never deleted.
  it("refuses an unreadable digest without deleting the pull", async () => {
    const { registry, remove } = await registryWith(null);
    await expect(registry.installById(ID)).rejects.toBeInstanceOf(OllamaDigestUnverifiableError);
    expect(remove).not.toHaveBeenCalled();
    expect(await registry.isInstalled(ID)).toBe(false);
  });

  async function remoteRegistry(advertised: string | null, local: boolean) {
    const remove = vi.fn(async () => undefined);
    const readOllamaDigest = vi.fn(async () => PINNED);
    const registry = new NexusModelRegistry({
      storage: new ModelStorage(root),
      catalog: await loadCatalog(),
      ollama: { pull: vi.fn(async () => undefined), remove, advertisedModelDigest: vi.fn(async () => advertised), local },
      readOllamaDigest,
    });
    return { registry, remove, readOllamaDigest };
  }

  it("verifies a remote Ollama through its advertised digest, never a local manifest", async () => {
    const { registry, remove, readOllamaDigest } = await remoteRegistry(PINNED, false);
    await expect(registry.installById(ID)).resolves.toMatchObject({ status: "installed" });
    expect(readOllamaDigest).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("removes a remote pull whose advertised digest is proven wrong", async () => {
    const { registry, remove } = await remoteRegistry("f".repeat(64), false);
    await expect(registry.installById(ID)).rejects.toBeInstanceOf(OllamaDigestMismatchError);
    expect(remove).toHaveBeenCalledWith(TAG);
  });

  it("reports a remote pull it cannot read as unverifiable and keeps it", async () => {
    const { registry, remove, readOllamaDigest } = await remoteRegistry(null, false);
    const error = await registry.installById(ID).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OllamaDigestUnverifiableError);
    expect((error as Error).message).toMatch(/runs elsewhere/);
    expect(readOllamaDigest).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(await registry.isInstalled(ID)).toBe(false);
  });

  it("falls back to the local manifest when a local Ollama advertises nothing", async () => {
    const { registry, readOllamaDigest } = await remoteRegistry(null, true);
    await expect(registry.installById(ID)).resolves.toMatchObject({ status: "installed" });
    expect(readOllamaDigest).toHaveBeenCalledWith(TAG);
  });

  // v2.14.0 Phase 5 deep pass (adversarial finding 8).
  it("says so when the mismatched model could not be removed", async () => {
    const failing = await (async () => {
      const catalog = await loadCatalog();
      return new NexusModelRegistry({
        storage: new ModelStorage(root),
        catalog,
        ollama: { pull: vi.fn(async () => undefined), remove: vi.fn(async () => Promise.reject(new Error("busy"))) },
        readOllamaDigest: async () => "f".repeat(64),
      });
    })();
    await expect(failing.installById(ID)).rejects.toThrow(/removing it failed/);
    const noRemove = new NexusModelRegistry({
      storage: new ModelStorage(root),
      catalog: await loadCatalog(),
      ollama: { pull: vi.fn(async () => undefined) },
      readOllamaDigest: async () => "f".repeat(64),
    });
    await expect(noRemove.installById(ID)).rejects.toThrow(/removing it failed/);
  });

  it("leaves unpinned Ollama entries unchecked", async () => {
    const remove = vi.fn(async () => undefined);
    const readDigest = vi.fn(async () => "f".repeat(64));
    await verifyOllamaPull({ source: { protocol: "ollama", url: "ollama://gemma4:12b" } }, "gemma4:12b", remove, readDigest);
    expect(readDigest).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("opt-in admission", () => {
  it("is in no tier's pre-ticked defaults", () => {
    const recommended = readFileSync(path.resolve(__dirname, "../../../../core/registry/recommended.json"), "utf8");
    expect(recommended).not.toContain("24b-a2b");
    expect(recommended.toLowerCase()).not.toContain("lfm2.5-24b");
  });

  it("carries the license note and is not tagged recommended", async () => {
    const s = await spec();
    expect(s.licenseNote).toMatch(/USD 10M/);
    expect(s.tags).not.toContain("recommended");
    expect(s.role).toBe("worker-candidate");
    expect(s.hideBelowVramGB).toBe(16);
  });

  it("resolves identically through the coding catalog and the installer catalog", async () => {
    const coding = ModelCatalog.byId(ID);
    expect(coding).toMatchObject({ family: "lfm2.5", promptFormat: "lfm", toolFormat: "lfm-pythonic" });
    expect(coding?.reasoningOpensInPrompt).toBeUndefined();
    const runtime = toSidecarRuntime(lookupAlias(ID)!);
    expect(runtime).toMatchObject({ family: coding?.family, promptFormat: coding?.promptFormat, toolFormat: coding?.toolFormat });
    expect(toolFormatForModel(ID)).toBe("lfm-pythonic");
    expect(lookupAlias(TAG)?.catalogId).toBe(ID);
  });
});
