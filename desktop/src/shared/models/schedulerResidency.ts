import type {
  BusyContext,
  ModelResidency,
} from "../../../../core/scheduler/ModelSwitchPolicy";
import type {
  GenerationSchedulerActiveJobT,
  GenerationSchedulerSnapshotResponseT,
  ModelsResidentResponseT,
} from "../../../sidecar/src/protocol";
import { ipcCall } from "../../lib/ipc";
import { sameModel } from "./gpuBusy";

export type SchedulerActiveJob = GenerationSchedulerActiveJobT;
export type ResidencySessionMemory = Set<string>;

export async function fetchSchedulerSnapshot(): Promise<GenerationSchedulerSnapshotResponseT | null> {
  const reply = await ipcCall<GenerationSchedulerSnapshotResponseT>(
    "generation.scheduler.snapshot",
    {},
  );
  return reply.ok ? reply.value : null;
}

export function busyContextFromScheduler(
  active: SchedulerActiveJob | null | undefined,
): BusyContext | null {
  if (!active) return null;
  return {
    moduleId: active.moduleId,
    jobType: active.jobType,
    ...(active.modelId ? { modelId: active.modelId } : {}),
  };
}

export function residentModelsFromScheduler(
  active: SchedulerActiveJob | null | undefined,
): readonly ModelResidency[] {
  if (!active) return [];
  return [
    {
      modelId: active.modelId ?? `__active-${active.moduleId}-model__`,
      vramGB: active.estimatedVramGB,
    },
  ];
}

/**
 * v2.17.0 T043 (DF-83): the models that actually hold the GPU for a switch
 * decision -- the scheduler's running job plus every model Ollama has loaded
 * (`models.resident`, from /api/ps, with its real VRAM use). The running job
 * alone left `resident` empty whenever nothing was running, so a switch away
 * from a loaded model never asked for the incumbent confirmation. A loaded
 * model that is the target itself is reported under the target id, so it
 * counts as already resident rather than as a different incumbent.
 */
export async function residentModelsForSwitch(
  active: SchedulerActiveJob | null | undefined,
  targetModelId: string,
): Promise<readonly ModelResidency[]> {
  const merged: ModelResidency[] = [...residentModelsFromScheduler(active)];
  const reply = await ipcCall<ModelsResidentResponseT>("models.resident", {});
  const loaded = reply.ok ? reply.value.models : [];
  for (const model of loaded) {
    const modelId = sameModel(model.name, targetModelId) ? targetModelId : model.name;
    if (merged.some((r) => sameModel(r.modelId, modelId))) continue;
    merged.push({ modelId, vramGB: model.sizeVramBytes / 2 ** 30 });
  }
  return merged;
}

/** Missing catalog sizing must never become a false zero-cost co-residency. */
export function modelVramEstimate(vramGB: number | undefined): number {
  return typeof vramGB === "number" && Number.isFinite(vramGB) && vramGB >= 0
    ? vramGB
    : Number.POSITIVE_INFINITY;
}
