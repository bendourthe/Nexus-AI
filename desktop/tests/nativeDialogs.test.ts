import { describe, expect, it, vi } from "vitest";
import { createNativeDialogPort, type NativeDialogBackend, type NativeDialogRequest } from "../src/lib/nativeDialogs";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}
function backend(): NativeDialogBackend {
  return { choose: vi.fn(async () => "C:/selected/file.json"), normalize: vi.fn(async (_kind, paths) => paths) };
}

describe("native dialog selection port", () => {
  it("reports the real default backend as unavailable outside the native host", async () => {
    expect(await createNativeDialogPort().select({ capability: "data-import" })).toMatchObject({ state: "unavailable", message: expect.stringContaining("installed Nexus desktop app") });
  });
  it.each([
    ["workspace", "workspace-folders"], ["data-import", "open-file"], ["data-export", "save-file"], ["video-export", "save-file"],
  ] as const)("returns an owned normalized %s selection", async (capability, kind) => {
    const native = backend(), port = createNativeDialogPort(native);
    const result = await port.select({ capability });
    expect(result).toMatchObject({ capability, kind, state: "selected", paths: ["C:/selected/file.json"] });
    expect(native.choose).toHaveBeenCalledWith({ capability }, kind);
    expect(native.normalize).toHaveBeenCalledWith(kind, ["C:/selected/file.json"]);
    if (result.state === "selected") expect(Object.isFrozen(result.paths)).toBe(true);
  });

  it("returns cancel without validating a path or changing an output", async () => {
    const native = backend(); native.choose = vi.fn(async () => null);
    const result = await createNativeDialogPort(native).select({ capability: "data-export" });
    expect(result.state).toBe("cancelled"); expect(native.normalize).not.toHaveBeenCalled(); expect(result).not.toHaveProperty("paths");
  });

  it.each([
    { capability: "unsupported" }, { capability: "data-export", path: "C:/injected" },
    { capability: "data-export", suggestedName: "../escape.json" },
    { capability: "data-export", extensions: ["../json"] },
    { capability: "data-import", suggestedName: "unused.json" },
  ])("refuses an invalid capability or request before opening", async input => {
    const native = backend();
    expect((await createNativeDialogPort(native).select(input as NativeDialogRequest)).state).toBe("refused");
    expect(native.choose).not.toHaveBeenCalled(); expect(native.normalize).not.toHaveBeenCalled();
  });

  it.each([[], ["C:/one", "C:/two"], "relative.json", "C:/folder/../escape.json", "file:///C:/not-native.json", "C:/bad\u0000name", { path: "C:/not-a-selection" }])("refuses malformed backend selections", async selected => {
    const native = backend(); native.choose = vi.fn(async () => selected);
    expect((await createNativeDialogPort(native).select({ capability: "data-import" })).state).toBe("refused");
    expect(native.normalize).not.toHaveBeenCalled();
  });

  it("reports missing native capability and backend errors without a selection", async () => {
    const native = backend(); native.choose = vi.fn(async () => { throw new Error("native capability missing"); });
    const result = await createNativeDialogPort(native).select({ capability: "data-import" });
    expect(result).toMatchObject({ state: "unavailable", message: expect.stringContaining("installed Nexus desktop app") });
    expect(native.normalize).not.toHaveBeenCalled(); expect(result).not.toHaveProperty("paths");
  });

  it("refuses native path validation failures without returning an unchecked path", async () => {
    const native = backend(); native.normalize = vi.fn(async () => { throw new Error("destination parent missing"); });
    expect(await createNativeDialogPort(native).select({ capability: "data-export" })).toMatchObject({ state: "refused", message: "destination parent missing" });
  });

  it("refuses a malformed canonicalizer response", async () => {
    const native = backend(); native.normalize = vi.fn(async () => ["relative"]);
    expect((await createNativeDialogPort(native).select({ capability: "data-export" })).state).toBe("refused");
  });

  it("retires an older open result and serializes the newer dialog", async () => {
    const pending = deferred<string>(), native = backend();
    const choose = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValueOnce("C:/new.json"); native.choose = choose;
    const port = createNativeDialogPort(native);
    const first = port.select({ capability: "data-import" });
    await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
    const second = port.select({ capability: "data-import" });
    expect(choose).toHaveBeenCalledTimes(1);
    pending.resolve("C:/old.json");
    expect((await first).state).toBe("superseded");
    expect(await second).toMatchObject({ state: "selected", paths: ["C:/new.json"] });
    expect(native.normalize).toHaveBeenCalledTimes(1);
  });

  it("retires an older normalization response after a newer request", async () => {
    const pending = deferred<string[]>(), native = backend();
    const normalize = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValueOnce(["C:/new.json"]); native.normalize = normalize;
    const port = createNativeDialogPort(native), first = port.select({ capability: "data-export" });
    await vi.waitFor(() => expect(normalize).toHaveBeenCalledTimes(1));
    const second = port.select({ capability: "data-export" }); pending.resolve(["C:/old.json"]);
    expect((await first).state).toBe("superseded"); expect(await second).toMatchObject({ state: "selected", paths: ["C:/new.json"] });
  });

  it("cancels a queued request before the native backend runs", async () => {
    const native = backend(), port = createNativeDialogPort(native);
    const result = port.select({ capability: "video-export" }); port.cancel("video-export");
    expect((await result).state).toBe("superseded"); expect(native.choose).not.toHaveBeenCalled();
  });
});
