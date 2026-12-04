import { describe, expect, it, vi } from "vitest";
import { DecaySweep, DAY_MS } from "../../../../core/memory/DecaySweep.js";

describe("idle decay cancellation", () => {
  it("checks cancellation before reading provider candidates", () => {
    const controller = new AbortController(); controller.abort();
    const provider = { list: vi.fn(() => []), evict: vi.fn(() => true) };
    expect(() => new DecaySweep(provider, { signal: controller.signal }).sweep()).toThrow();
    expect(provider.list).not.toHaveBeenCalled(); expect(provider.evict).not.toHaveBeenCalled();
  });
  it("stops before the next candidate while preserving already committed work", () => {
    const controller = new AbortController(), effects: string[] = [];
    const provider = { list: () => ["first", "second"].map(id => ({ id, tier: "semantic" as const, lastAccessedAt: 0, accessCount: 0 })), evict(id: string) { effects.push(id); controller.abort(); return true; } };
    expect(() => new DecaySweep(provider, { signal: controller.signal, now: () => 200 * DAY_MS }).sweep()).toThrow();
    expect(effects).toEqual(["first"]);
  });
  it("does not swallow cancellation raised by the final eviction", () => {
    const controller = new AbortController();
    const provider = { list: () => [{ id: "last", tier: "semantic" as const, lastAccessedAt: 0, accessCount: 0 }], evict() { controller.abort(new Error("Activity cancelled decay")); throw controller.signal.reason; } };
    expect(() => new DecaySweep(provider, { signal: controller.signal, now: () => 200 * DAY_MS }).sweep()).toThrow(/Activity cancelled decay/);
  });
});
