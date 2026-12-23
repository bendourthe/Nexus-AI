// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { markLaunch } from "../src/lib/launchMarks";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("does not cross the IPC boundary on normal launches", async () => {
  await markLaunch("ui.input_ready");
  expect(invoke).not.toHaveBeenCalled();
});

it("checks the opt-in once and drops repeated mounts", async () => {
  vi.stubGlobal("__NEXUS_LAUNCH_MARKS__", true);
  vi.mocked(invoke).mockResolvedValue(true);
  await Promise.all([markLaunch("ui.input_ready"), markLaunch("ui.input_ready")]);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith("launch_mark", { name: "ui.input_ready", webMs: expect.any(Number) });
});
