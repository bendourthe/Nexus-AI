/**
 * v2.17.0 T083 (WN-14b) -- install(spec) validates every weights.files path
 * before any filesystem or network effect, including for a spec that is not in
 * the catalog (which used to skip the catalog's weights validation). A refused
 * spec creates no folder, fetches nothing and writes nothing outside the root.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadCatalog, type CatalogFile, type ModelSpec } from "../../../../core/registry/catalog.js";
import { DigestMismatch } from "../../../../core/registry/Downloader.js";
import { ModelStorage } from "../../../../core/registry/ModelStorage.js";
import { NexusModelRegistry } from "../../../../core/registry/NexusModelRegistry.js";
import { unsafeWeightsPath, WeightsInstallRefused } from "../../../../core/registry/weightsInstallPolicy.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const REV = "a".repeat(40);
const GOOD = { path: "config.json", sha256: sha('{"a":1}') };

let sandbox: string;
let root: string;
let catalog: CatalogFile;
beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-wn14-"));
  root = path.join(sandbox, "models");
  await fs.mkdir(root);
  catalog = await loadCatalog();
});
afterEach(async () => {
  await fs.rm(sandbox, { recursive: true, force: true });
});

/** An off-catalog spec: it is never added to `catalog`, as WN-14b requires. */
function customSpec(files: unknown[], overrides: Partial<ModelSpec> = {}): ModelSpec {
  const kokoro = catalog.models.find((m) => m.id === "kokoro-82m")!;
  return {
    ...kokoro,
    id: "custom/voice:1",
    name: "custom-voice",
    tag: "1",
    source: { protocol: "huggingface", repo: "org/voice", revision: REV, url: "https://huggingface.co/org/voice/resolve/main/config.json" },
    // Deliberately unvalidated input: hostile entries are the point of the test.
    weights: { layoutVersion: 1, files: files as never },
    ...overrides,
  };
}

const serving = (contents: Record<string, string>) =>
  vi.fn(async (url: string) => {
    const file = Object.keys(contents).find((p) => url.endsWith(`/resolve/${REV}/${p}`));
    return file ? new Response(contents[file]) : new Response("missing", { status: 404 });
  }) as unknown as typeof fetch;

async function expectRefusedWithoutEffects(spec: ModelSpec, detail: RegExp): Promise<void> {
  const fetch = serving({ "config.json": '{"a":1}' });
  const registry = new NexusModelRegistry({ storage: new ModelStorage(root), catalog });
  const error = await registry.install(spec, { fetch }).then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WeightsInstallRefused);
  expect((error as WeightsInstallRefused).detail).toMatch(detail);
  expect((error as Error).message).toContain("No file was written or downloaded");
  expect(fetch).not.toHaveBeenCalled();
  await expect(fs.readdir(path.join(root, "weights"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readdir(sandbox)).toEqual(["models"]);
  expect(await registry.isInstalled(spec.id)).toBe(false);
}

describe("install(spec) weights path policy (T083, WN-14b)", () => {
  it.each([
    ["../escape.bin", /leaves the model folder/],
    ["nested/../../escape.bin", /leaves the model folder/],
    ["./config.json", /leaves the model folder/],
    ["/abs/escape.bin", /absolute/],
    ["C:/escape.bin", /drive or a data stream/],
    ["C:escape.bin", /drive or a data stream/],
    ["config.json:hidden", /drive or a data stream/],
    ["//server/share/escape.bin", /absolute/],
    ["nested\\escape.bin", /backslash/],
    ["CON", /device name/],
    ["nul.txt", /device name/],
    ["nested/aux.json", /device name/],
    ["COM1.bin", /device name/],
    ["nested//config.json", /empty segment/],
    ["PROGRA~1/escape.bin", /unsupported character/],
    ["trailing.", /ends with a dot or space/],
    ["trailing ", /ends with a dot or space/],
    ["bell\u0007.bin", /control character/],
    ["", /empty or not a string/],
    ["semi;colon.bin", /unsupported character/],
    [".nexus-model-id", /reserved for the install/],
  ])("refuses %j before any effect", async (hostile, detail) => {
    await expectRefusedWithoutEffects(customSpec([GOOD, { path: hostile, sha256: sha("x") }]), detail);
  });

  it("refuses two entries naming one destination, and a file that is also a folder", async () => {
    await expectRefusedWithoutEffects(customSpec([GOOD, { path: "Config.JSON", sha256: sha("y") }]), /name the same destination/);
    await expectRefusedWithoutEffects(
      customSpec([{ path: "voices", sha256: sha("v") }, { path: "voices/af.pt", sha256: sha("w") }]),
      /a file and a folder of one name/,
    );
  });

  it("refuses malformed entries and pins before any effect", async () => {
    await expectRefusedWithoutEffects(customSpec([{ path: "config.json", sha256: "not-a-digest" }]), /malformed sha256/);
    await expectRefusedWithoutEffects(customSpec([null]), /is not an object/);
    await expectRefusedWithoutEffects(customSpec([{ ...GOOD, repo: "org/other" }]), /pin repo and revision together/);
    await expectRefusedWithoutEffects(customSpec([{ ...GOOD, repo: "org/../other", revision: REV }]), /malformed repo/);
    await expectRefusedWithoutEffects(customSpec([{ ...GOOD, repo: "org/other", revision: "main" }]), /40-hex commit/);
    await expectRefusedWithoutEffects(
      customSpec([GOOD], { source: { protocol: "huggingface", repo: "org/voice", revision: "main", url: "https://x" } }),
      /40-hex commit/,
    );
    await expectRefusedWithoutEffects(customSpec([GOOD], { id: ".." }), /unusable weights folder name/);
    await expectRefusedWithoutEffects(customSpec([GOOD], { id: ".hidden" }), /unusable weights folder name/);
  });

  it("refuses a weights folder that already belongs to another model and leaves it untouched", async () => {
    const owned = path.join(root, "weights", "custom-voice-1");
    await fs.mkdir(owned, { recursive: true });
    await fs.writeFile(path.join(owned, ".nexus-model-id"), "custom-voice-1\n");
    await fs.writeFile(path.join(owned, "config.json"), "theirs");
    const fetch = serving({ "config.json": '{"a":1}' });
    const registry = new NexusModelRegistry({ storage: new ModelStorage(root), catalog });
    const error = await registry.install(customSpec([GOOD]), { fetch }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(WeightsInstallRefused);
    expect((error as WeightsInstallRefused).detail).toMatch(/already belongs to custom-voice-1/);
    expect(fetch).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(owned, "config.json"), "utf8")).toBe("theirs");
  });

  it("still installs an ordinary off-catalog custom spec and still enforces its checksum", async () => {
    const files = { "config.json": '{"a":1}', "voices/af_heart.pt": "voice-bytes" };
    const spec = customSpec(Object.entries(files).map(([p, body]) => ({ path: p, sha256: sha(body) })));
    expect(catalog.models.some((m) => m.id === spec.id)).toBe(false);
    const registry = new NexusModelRegistry({ storage: new ModelStorage(root), catalog });
    const result = await registry.install(spec, { fetch: serving(files) });
    expect(result.status).toBe("installed");
    expect(await fs.readFile(path.join(root, "weights", "custom-voice-1", "voices", "af_heart.pt"), "utf8")).toBe("voice-bytes");

    const tampered = customSpec([{ path: "config.json", sha256: sha('{"a":1}') }], { id: "custom/other:1", name: "custom-other" });
    await expect(
      new NexusModelRegistry({ storage: new ModelStorage(root), catalog }).install(tampered, { fetch: serving({ "config.json": "tampered" }) }),
    ).rejects.toBeInstanceOf(DigestMismatch);
  });

  it("accepts every weights path the shipped catalog lists", () => {
    const paths = catalog.models.flatMap((m) => [
      ...(m.weights?.files ?? []).map((f) => f.path),
      ...(m.weights?.variants ?? []).flatMap((v) => v.files.map((f) => f.path)),
    ]);
    expect(paths.length).toBeGreaterThan(100);
    expect(paths.filter((p) => unsafeWeightsPath(p, [".nexus-model-id"]) !== null)).toEqual([]);
  });
});
