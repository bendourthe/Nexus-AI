/**
 * v2.17.0 T043 (DF-83) -- the switch policy sees the models Ollama actually
 * has loaded, so switching away from a loaded model asks for the incumbent
 * confirmation even when no scheduler job is running; the target being
 * loaded already counts as resident, not as a foreign incumbent.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const ipcCall = vi.fn();
vi.mock("../src/lib/ipc", () => ({
  ipcCall: (...args: unknown[]) => ipcCall(...args),
}));

import { residentModelsForSwitch } from "../src/shared/models/schedulerResidency";
import { classifySwitch } from "../../core/scheduler/ModelSwitchPolicy";

const GB = 2 ** 30;

beforeEach(() => ipcCall.mockReset());

describe("residentModelsForSwitch", () => {
  it("adds Ollama-loaded models with their real VRAM use when nothing is running", async () => {
    ipcCall.mockResolvedValue({ ok: true, value: { models: [{ name: "gemma4:12b", sizeBytes: 9 * GB, sizeVramBytes: 9 * GB }] } });
    const resident = await residentModelsForSwitch(null, "qwen3-coder");
    expect(ipcCall).toHaveBeenCalledWith("models.resident", {});
    expect(resident).toEqual([{ modelId: "gemma4:12b", vramGB: 9 }]);

    const verdict = classifySwitch({
      targetModelId: "qwen3-coder",
      targetVramGB: 10,
      requestingModule: "coding",
      resident,
      freeVramGB: 6,
      activeJob: null,
      installed: true,
    });
    expect(verdict.kind).toBe("confirm");
  });

  it("reports a loaded target under the target id so it counts as already resident", async () => {
    ipcCall.mockResolvedValue({ ok: true, value: { models: [{ name: "gemma4:12b", sizeBytes: 9 * GB, sizeVramBytes: 9 * GB }] } });
    const resident = await residentModelsForSwitch(null, "gemma4");
    expect(resident).toEqual([{ modelId: "gemma4", vramGB: 9 }]);
    const verdict = classifySwitch({
      targetModelId: "gemma4",
      targetVramGB: 9,
      requestingModule: "chat",
      resident,
      freeVramGB: 6,
      activeJob: null,
      installed: true,
    });
    expect(verdict.kind).toBe("resident");
  });

  // v2.17.0 T118: the installed Agents page asked "Switch to a different model?" from gemma4:12b to
  // gemma-4-12b-it-gguf, the same model under its catalog id, and parked every prompt behind it.
  it("treats a loaded runtime tag as the catalog id that folds to it", async () => {
    ipcCall.mockResolvedValue({ ok: true, value: { models: [{ name: "gemma4:12b", sizeBytes: 9 * GB, sizeVramBytes: 9 * GB }] } });
    const resident = await residentModelsForSwitch(null, "gemma-4-12b-it-gguf");
    expect(resident).toEqual([{ modelId: "gemma-4-12b-it-gguf", vramGB: 9 }]);
    const verdict = classifySwitch({
      targetModelId: "gemma-4-12b-it-gguf",
      targetVramGB: 9,
      requestingModule: "coding",
      resident,
      freeVramGB: 6,
      activeJob: null,
      installed: true,
    });
    expect(verdict.kind).toBe("resident");
  });

  it("keeps the running scheduler job and does not duplicate it", async () => {
    ipcCall.mockResolvedValue({ ok: true, value: { models: [{ name: "sdxl", sizeBytes: 7 * GB, sizeVramBytes: 7 * GB }] } });
    const resident = await residentModelsForSwitch(
      { id: "j1", moduleId: "image", jobType: "txt2img", modelId: "sdxl", estimatedVramGB: 6, startedAt: 0 } as never,
      "ltx-video",
    );
    expect(resident).toEqual([{ modelId: "sdxl", vramGB: 6 }]);
  });

  it("an unreachable sidecar falls back to the scheduler view", async () => {
    ipcCall.mockResolvedValue({ ok: false, error: "offline" });
    expect(await residentModelsForSwitch(null, "x")).toEqual([]);
  });
});
