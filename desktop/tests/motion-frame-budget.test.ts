// v2.17.0 T115 (DF-308): decorative animation draws at most MOTION_FPS times
// per second on any display and keeps its 60 Hz design speed.
import { describe, expect, it } from "vitest";
import { MOTION_FPS, createFrameLimiter, isWindowHidden, subscribeWindowHidden } from "../src/motion";

function drawsOver(refreshHz: number, seconds: number): { draws: number; steps: number } {
  const limiter = createFrameLimiter();
  let draws = 0, steps = 0;
  for (let frame = 0; frame <= refreshHz * seconds; frame += 1) {
    const advanced = limiter.next((frame * 1000) / refreshHz);
    if (advanced > 0) { draws += 1; steps += advanced; }
  }
  return { draws, steps };
}

describe("motion frame budget", () => {
  it.each([60, 144, 360])("draws about %s Hz down to the cap and keeps 60 steps per second", (hz) => {
    const { draws, steps } = drawsOver(hz, 10);
    expect(draws).toBeLessThanOrEqual(MOTION_FPS * 10 + 1);
    expect(draws).toBeGreaterThanOrEqual(MOTION_FPS * 10 * 0.8);
    expect(steps).toBeGreaterThanOrEqual(600 * 0.95);
    expect(steps).toBeLessThanOrEqual(600 * 1.05);
  });

  it("bounds catch-up after a long pause", () => {
    const limiter = createFrameLimiter();
    limiter.next(0);
    expect(limiter.next(5_000)).toBe(4);
  });

  it("reports the page hidden state outside Tauri", () => {
    const seen: boolean[] = [];
    const unsubscribe = subscribeWindowHidden((hidden) => seen.push(hidden));
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(isWindowHidden()).toBe(true);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    document.dispatchEvent(new Event("visibilitychange"));
    unsubscribe();
    return Promise.resolve().then(() => expect(seen).toContain(true));
  });
});
