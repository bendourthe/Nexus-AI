import { afterEach, expect, it, vi } from "vitest";
import { createLaunchMarks, flushLaunchMarks, measureActivation } from "../../../../../modules/coding/observability/launchMarks.js";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("keeps disabled diagnostics inert", () => {
  const write = vi.fn();
  const marks = createLaunchMarks(false, "test", write);
  marks.record("ext.activate_start");
  marks.flush();
  expect(write).not.toHaveBeenCalled();
});

it("keeps the first sample, warns once and flushes once", () => {
  const write = vi.fn();
  const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const marks = createLaunchMarks(true, "test", write);
  marks.record("other");
  marks.record("other");
  marks.record("ext.activate_start");
  const beforeRepeat = performance.now() * 1000;
  marks.record("ext.activate_start");
  marks.record("ext.activate_end");
  marks.record("ext.panel_ready");
  marks.flush();
  expect(output.mock.calls.filter(([line]) => String(line).includes("unknown milestone"))).toHaveLength(1);
  expect(write).toHaveBeenCalledTimes(1);
  const row = JSON.parse(write.mock.calls[0]![0]);
  expect(row.milestones["ext.activate_start"]).toBeLessThanOrEqual(Math.ceil(beforeRepeat));
  expect(row.milestones).not.toHaveProperty("other");
  expect(row.reasons).toEqual({});
});

it("records an unopened panel after one minute", () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const marks = createLaunchMarks(true, "test", write);
  marks.record("ext.activate_start");
  marks.record("ext.activate_end");
  vi.advanceTimersByTime(59999);
  expect(write).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  const row = JSON.parse(write.mock.calls[0]![0]);
  expect(row.milestones["ext.panel_ready"]).toBeNull();
  expect(row.reasons["ext.panel_ready"]).toBe("panel not opened");
});

it("flushes on deactivate or failed activation and preserves the error", async () => {
  vi.stubEnv("NEXUS_LAUNCH_MARKS", "1");
  const write = vi.fn();
  await measureActivation("test", write, async () => true);
  flushLaunchMarks();
  expect(write).toHaveBeenCalledTimes(1);
  await expect(measureActivation("test", write, async () => { throw new Error("boot"); })).rejects.toThrow("boot");
  expect(JSON.parse(write.mock.calls[1]![0]).reasons["ext.activate_end"]).toBe("activation failed");
});
