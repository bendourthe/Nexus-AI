// v2.17.0 T115 (DF-308): CSS beams step at about MOTION_FPS changes per second
// instead of repainting the masked border on every display frame.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MOTION_FPS } from "../src/motion";

const css = readFileSync(resolve(__dirname, "../src/styles/globals.css"), "utf8");

function rule(mode: string): string {
  const match = css.match(new RegExp(`\\[data-beam-mode="${mode}"\\]::before \\{\\s*animation: ([^;]+);`));
  if (!match?.[1]) throw new Error(`no ${mode} beam animation`);
  return match[1];
}

describe("CSS beam reduced motion (DF-310)", () => {
  it("halts the beam with a rule at least as specific as the playing rules, declared after them", () => {
    const reduced = css.indexOf('.nexus-accent-beam[data-reduced-motion="true"][data-beam-mode]::before');
    const breathing = css.indexOf('.nexus-accent-beam[data-beam-playing="true"][data-beam-mode="breathing"]::before');
    expect(reduced).toBeGreaterThan(-1);
    expect(reduced).toBeGreaterThan(breathing);
    expect(css.slice(reduced, css.indexOf("}", reduced))).toMatch(/animation:\s*none/);
  });
});

describe("CSS beam frame budget", () => {
  it.each([
    ["traveling", 2.4, 1],
    ["breathing", 2.2, 2],
  ])("the %s beam steps at about the motion budget", (mode, seconds, segments) => {
    const animation = rule(mode as string);
    const steps = Number(animation.match(/steps\((\d+)/)?.[1]);
    expect(steps).toBeGreaterThan(0);
    const changesPerSecond = (steps * (segments as number)) / (seconds as number);
    expect(changesPerSecond).toBeGreaterThanOrEqual(MOTION_FPS * 0.9);
    expect(changesPerSecond).toBeLessThanOrEqual(MOTION_FPS * 1.1);
  });
});
