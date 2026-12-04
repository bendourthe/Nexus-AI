/**
 * v2.17.0 T075 (NI-6): where Image Studio's LoRA and ControlNet pickers get
 * their options. Both lists come from what is installed; nothing is
 * hard-coded, and an empty or failed list says so instead of offering names
 * the media runtime would refuse.
 */

import { ipcCall } from "../../lib/ipc";
import type { ListedModelDto } from "../../pages/settings/modelsTypes";

export interface ConditioningOption {
  readonly id: string;
  readonly displayName: string;
}

export type LoraSourceState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly root: string; readonly loras: readonly ConditioningOption[] }
  | { readonly status: "error"; readonly message: string };

/** The LoRA files under `<modelsRoot>/loras`, as the sidecar lists them. */
export async function fetchInstalledLoras(): Promise<LoraSourceState> {
  const reply = await ipcCall<{ root: string; loras: ConditioningOption[] }>("image.loras", {});
  if (!reply.ok) return { status: "error", message: reply.message };
  return {
    status: "ready",
    root: reply.value.root,
    loras: reply.value.loras.map(({ id, displayName }) => ({ id, displayName })),
  };
}

/** Installed ControlNets built for the selected model's family. */
export function compatibleControlNets(
  models: readonly ListedModelDto[],
  selected: ListedModelDto | undefined,
): ConditioningOption[] {
  const family = selected?.family;
  if (!family) return [];
  return models
    .filter(
      (m) =>
        m.type === "controlnet" &&
        m.installed &&
        m.source !== "catalog-only" &&
        m.family === family,
    )
    .map((m) => ({ id: m.id, displayName: m.displayName }));
}

export function loraNotice(state: LoraSourceState): string | null {
  if (state.status === "loading") return "Checking installed LoRAs...";
  if (state.status === "error") return `Installed LoRAs could not be listed: ${state.message}`;
  if (state.loras.length === 0) {
    return `No LoRAs installed. Add .safetensors files to ${state.root}.`;
  }
  return null;
}

export function controlNetNotice(
  options: readonly ConditioningOption[],
  listFailure: string | null,
  modelName: string,
): string | null {
  if (listFailure) return `Installed ControlNets could not be listed: ${listFailure}`;
  if (options.length === 0) {
    return `No ControlNet installed for ${modelName}. Install one from Settings > Models.`;
  }
  return null;
}
