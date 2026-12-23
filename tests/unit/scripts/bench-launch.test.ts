import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, options, parseLine, summary } from "../../../lib/launch-bench.mjs";

it("excludes missing samples from medians, nearest-rank p90 and deltas", () => {
  const rows = [1, 4, 2, 3, null].map(t => ({ milestones: { "shell.window": t } }));
  const stats = summary(rows);
  expect(stats["shell.window"]).toEqual({ n: 4, median: 2.5, p90: 4 });
  const delta = compare(stats, summary(rows.slice(0, 1)));
  expect(delta["shell.window"].p90Delta).toBe(3);
  expect(delta["sidecar.ready"].medianDelta).toBeNull();
});

it("requires a reason for every missing sample", () => {
  const milestones = Object.fromEntries(Object.keys(summary([])).map(k => [k, 0]));
  const row = { channel: "desktop", build: "test", wallClockStart: 1,
    milestones: { ...milestones, "sidecar.ready": null }, reasons: {} };
  expect(() => parseLine(JSON.stringify(row))).toThrow("sidecar.ready");
  row.reasons = { "sidecar.ready": "timeout" };
  expect(parseLine(JSON.stringify(row))).toEqual(row);
});

it("rejects unknown flags, bad runs and missing dependencies before launching", () => {
  expect(() => options(["--bad"])).toThrow();
  expect(() => options(["--runs", "0"])).toThrow();
  const dir = mkdtempSync(join(tmpdir(), "bench-options-"));
  try {
    const args = ["--head", dir, "--node", join(dir, "node.exe")];
    function expectMissing(path: string) {
      const result = spawnSync(process.execPath, ["scripts/bench-launch.mjs", ...args], {
        windowsHide: true, encoding: "utf8", timeout: 5000,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(path);
    }
    expect(() => options(args)).toThrow("nexus-shell.exe");
    expectMissing("nexus-shell.exe");
    writeFileSync(join(dir, "nexus-shell.exe"), "");
    expect(() => options(args)).toThrow("sidecar");
    expectMissing("sidecar");
    mkdirSync(join(dir, "sidecar", "dist"), { recursive: true });
    expect(() => options(args)).toThrow("node.exe");
    expectMissing("node.exe");
  } finally { rmSync(dir, { recursive: true }); }
});
