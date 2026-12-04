/**
 * v1.1.0 Phase 12 -- catalog digest recognition test.
 *
 * Cycle plan sub-task 12.1 acceptance:
 *   `core/registry/catalog-digests.test.ts` recognizes the new entries.
 *
 * v1.0.0 operator action OA-03 rotates the placeholder SHA-256 digests
 * on every HTTP-sourced entry to real values. Until OA-03 closes, every
 * non-Ollama entry MUST still carry a 64-hex `sha256` field (zero or
 * real); this test recognizes whether the field is a placeholder
 * (all-zeros) or a real digest. The list of new Phase 12 entries is
 * pinned here so a future entry rotation can be detected and the
 * operator action's checklist refreshed automatically.
 */

import { describe, it, expect } from "vitest";
import { loadCatalog, type ModelSpec } from "../../../../core/registry/catalog.js";

const SANA_PHASE_12_IDS = [
  "sana-1.6b-1024",
  "sana-sprint-1024",
  "sana-1.6b-2k",
  "sana-1.6b-4k",
  "sana-1.6b-int4",
  "dc-ae-f32c32-sana-1.1",
  "sana-video-2b-720p",
] as const;

const PLACEHOLDER_SHA = "0".repeat(64);

function isHexDigest(value: string | undefined): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

describe("catalog digests", () => {
  it("every non-Ollama entry declares a 64-hex sha256 field", async () => {
    const file = await loadCatalog();
    const offenders: string[] = [];
    for (const spec of file.models) {
      if (spec.source.protocol === "ollama") continue;
      if (!isHexDigest(spec.source.sha256)) {
        offenders.push(`${spec.id} -> ${spec.source.sha256 ?? "<missing>"}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every Phase 12 SANA entry is recognized by the catalog", async () => {
    const file = await loadCatalog();
    const byId = new Map(file.models.map((m: ModelSpec) => [m.id, m]));
    for (const id of SANA_PHASE_12_IDS) {
      const entry = byId.get(id);
      expect(entry, `${id} should exist in catalog.json`).toBeDefined();
      // SANA family is HF-sourced, never Ollama
      expect(entry?.source.protocol).toBe("huggingface");
      // Operator action OA-03 rotates these placeholders; until then,
      // the placeholder pattern is permitted but flagged here for visibility.
      expect(isHexDigest(entry?.source.sha256)).toBe(true);
    }
  });

  it("no entry ships a placeholder digest in its weights files", async () => {
    // v2.17.0 T075: the last three all-zero weights pins (SANA ControlNets
    // whose repositories do not exist) were dropped, so the set is now empty.
    // weights.files[].sha256 supersedes the legacy source.sha256 field.
    const file = await loadCatalog();
    const placeholders: string[] = [];
    for (const m of file.models) {
      if (m.source.protocol === "ollama") continue;
      for (const f of m.weights?.files ?? []) {
        if (f.sha256 === PLACEHOLDER_SHA) placeholders.push(`${m.id} ${f.path}`);
      }
    }
    expect(placeholders).toEqual([]);
  });

  it("the former SANA ControlNet ids are gone and the SDXL canny ControlNet is pinned", async () => {
    const file = await loadCatalog();
    const ids = new Set(file.models.map((m) => m.id));
    for (const id of ["sana-controlnet-pose", "sana-controlnet-depth", "sana-controlnet-canny"]) {
      expect(ids.has(id), id).toBe(false);
    }
    const canny = file.models.find((m) => m.id === "sdxl-controlnet-canny");
    expect(canny?.type).toBe("controlnet");
    expect(canny?.family).toBe("sdxl");
    expect(canny?.source.revision).toMatch(/^[a-f0-9]{40}$/);
    expect(canny?.source.url).toContain(`/resolve/${canny?.source.revision}/`);
    expect(canny?.weights?.files.map((f) => f.path)).toEqual([
      "config.json",
      "diffusion_pytorch_model.fp16.safetensors",
    ]);
  });

  // v2.17.0 T088 (NI-5): the per-file pins are the install binding. Every
  // HTTP entry has real per-file digests (including variant files) and pins a
  // source commit, so a moving `main` cannot change what is fetched. The pins
  // were compared with Hugging Face's canonical digests
  // (v2.17.0-provisioning-evidence.json).
  it("binds every HTTP entry to real per-file digests at a pinned commit", async () => {
    const file = await loadCatalog();
    const problems: string[] = [];
    for (const spec of file.models) {
      if (spec.source.protocol === "ollama") continue;
      const files = [...(spec.weights?.files ?? []), ...(spec.weights?.variants ?? []).flatMap((v) => v.files)];
      if (files.length === 0) problems.push(`${spec.id}: no per-file weights manifest`);
      for (const f of files) {
        if (!isHexDigest(f.sha256) || f.sha256 === PLACEHOLDER_SHA) problems.push(`${spec.id}: ${f.path} has no real sha256`);
        if (f.revision !== undefined && !/^[a-f0-9]{40}$/.test(f.revision)) problems.push(`${spec.id}: ${f.path} pins a malformed revision`);
      }
      if (!/^[a-f0-9]{40}$/.test(spec.source.revision ?? "")) problems.push(`${spec.id}: source pins no commit`);
    }
    expect(problems).toEqual([]);
  });
});
