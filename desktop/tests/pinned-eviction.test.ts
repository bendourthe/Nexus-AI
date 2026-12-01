import { expect, it } from "vitest";
import { ModelPinRegistry } from "../../core/registry/ModelPinRegistry";
import { evictOllamaIfTight, evictOllamaModels } from "../sidecar/src/models/ollamaResidency";

it("preserves pinned models during automatic eviction and honors explicit unload", async () => {
  const pins = new ModelPinRegistry();
  await pins.setPinned("kept", true);
  const evictions: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/api/ps")) return new Response(JSON.stringify({ models: [
      { name: "kept", size: 1, size_vram: 1 }, { name: "evictable", size: 1, size_vram: 1 },
    ] }));
    evictions.push(JSON.parse(String(init?.body)).model);
    return new Response("{}");
  }) as typeof fetch;
  expect(await evictOllamaIfTight({ freeVramGB: 1, modelVramGB: 8, baseUrl: "http://127.0.0.1:11434", fetchImpl, canEvict: name => !pins.isPinned(name) })).toEqual(["evictable"]);
  expect(evictions).toEqual(["evictable"]);
  expect(pins.isPinned("kept")).toBe(true);
  evictions.length = 0;
  await evictOllamaModels("http://127.0.0.1:11434", fetchImpl);
  expect(evictions).toEqual(["kept", "evictable"]);
});
