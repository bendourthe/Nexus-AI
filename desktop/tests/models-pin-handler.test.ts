// @vitest-environment node
/**
 * v2.17.0 T051 (DF-174) -- the sidecar's models.pin / models.pins requests
 * change the same ModelPinRegistry whose keep-alive every coding inference
 * uses, validate their input, and persist through the settings store.
 */
import { describe, expect, it } from "vitest";
import { ModelPinRegistry } from "../../core/registry/ModelPinRegistry";
import { InMemorySettingsStore } from "../../core/storage/SettingsStore";
import { handlers } from "../sidecar/src/handlers";
import { IPC_METHODS } from "../sidecar/src/protocol";

type Handler = (params: unknown, ctx: unknown) => Promise<unknown>;
const call = (method: string, params: unknown, ctx: unknown): Promise<unknown> =>
  (handlers as Record<string, Handler>)[method]!(params, ctx);

describe("models.pin / models.pins", () => {
  it("are registered methods", () => {
    expect(IPC_METHODS).toContain("models.pin");
    expect(IPC_METHODS).toContain("models.pins");
  });

  it("pin and unpin the registry the inference resolver reads, persisted in settings", async () => {
    const store = new InMemorySettingsStore();
    const modelPins = new ModelPinRegistry({ settings: store });
    const ctx = { modelPins };
    expect(await call("models.pin", { id: "qwen3:8b", pinned: true }, ctx)).toEqual({ ok: true });
    expect(modelPins.keepAliveFor("qwen3:8b")).toBe(-1);
    expect(await call("models.pins", {}, ctx)).toEqual({ pinned: ["qwen3:8b"] });
    const reopened = new ModelPinRegistry({ settings: store });
    await reopened.hydrate();
    expect(reopened.isPinned("qwen3:8b")).toBe(true);
    await call("models.pin", { id: "qwen3:8b", pinned: false }, ctx);
    expect(modelPins.keepAliveFor("qwen3:8b")).not.toBe(-1);
    expect(await call("models.pins", {}, ctx)).toEqual({ pinned: [] });
  });

  it("rejects malformed input and a missing registry", async () => {
    const ctx = { modelPins: new ModelPinRegistry({ settings: new InMemorySettingsStore() }) };
    await expect(call("models.pin", { id: "", pinned: true }, ctx)).rejects.toThrow();
    await expect(call("models.pin", { id: "m", pinned: "yes" }, ctx)).rejects.toThrow();
    await expect(call("models.pin", { id: "m", pinned: true }, {})).rejects.toThrow(/not available/);
    expect(await call("models.pins", {}, {})).toEqual({ pinned: [] });
  });
});
