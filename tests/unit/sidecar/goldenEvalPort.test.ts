import { describe, it, expect, vi } from "vitest";
import { createGoldenEvalPort } from "../../../desktop/sidecar/src/tuning/goldenEvalPort.js";

describe("createGoldenEvalPort", () => {
  it("scores as passed/total from GoldenTaskRunner results", async () => {
    const port = createGoldenEvalPort({
      tasksDir: "tasks",
      snapshotRoot: "snap",
      loadTasks: () =>
        [
          { id: "a" },
          { id: "b" },
        ] as never,
      driverFor: async () => ({ async run() { return {}; } }) as never,
      runTask: async (spec) => ({ passed: spec.id === "a" }),
    });
    await expect(port.score("base")).resolves.toBe(0.5);
  });

  it("refuses to score when no tasks load", async () => {
    const port = createGoldenEvalPort({});
    await expect(port.score("base")).rejects.toThrow("tuning-golden-tasks-missing");
  });

  it("scores a timed-out task as failed instead of stopping the gate", async () => {
    const port = createGoldenEvalPort({
      tasksDir: "tasks",
      loadTasks: () => [{ id: "slow" }, { id: "long" }, { id: "ok" }] as never,
      driverFor: () => ({ async run() { return {}; } }) as never,
      runTask: async (spec) =>
        spec.id === "slow"
          ? { passed: false, failures: ["agent: task timed out after 120000ms"] }
          : spec.id === "long"
            ? { passed: false, failures: ["agent: The model reached the reply limit of 2048 tokens before finishing, so this incomplete reply was not accepted."] }
            : { passed: true },
    });
    await expect(port.score("base")).resolves.toBeCloseTo(1 / 3);
  });

  it("releases the model worker after its tasks, even when one fails at runtime", async () => {
    const afterModel = vi.fn(async () => undefined);
    const port = createGoldenEvalPort({
      tasksDir: "tasks",
      loadTasks: () => [{ id: "a" }] as never,
      driverFor: () => ({ async run() { return {}; } }) as never,
      runTask: async () => ({ passed: false, failures: ["agent: model process exited"] }),
      afterModel,
    });
    await expect(port.score("base#adapter")).rejects.toThrow("tuning-golden-runtime-failed");
    expect(afterModel).toHaveBeenCalledWith("base#adapter");
  });
});
