// v2.17.0 T118: in WebView2 the prefixed mask shorthand declared after the standard pair reset the
// composite to "add", so the traveling beam painted a wedge across the composer fill. jsdom cannot
// compute masks; the real-renderer measurement lives in the T118 evidence. This pins the order.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const globalsCss = readFileSync(path.resolve(__dirname, "../src/styles/globals.css"), "utf-8");

describe("accent beam outline mask", () => {
  it("declares the standard exclude composite after every prefixed mask declaration", () => {
    const start = globalsCss.indexOf(".nexus-accent-beam::before {");
    const rule = globalsCss.slice(start, globalsCss.indexOf("}", start));
    const lastPrefixed = Math.max(rule.lastIndexOf("-webkit-mask:"), rule.lastIndexOf("-webkit-mask-composite:"));
    const composite = rule.lastIndexOf("mask-composite: exclude;");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(lastPrefixed).toBeGreaterThanOrEqual(0);
    expect(composite).toBeGreaterThan(lastPrefixed);
    expect(rule.lastIndexOf("\n  mask:")).toBeGreaterThan(lastPrefixed);
  });
});
