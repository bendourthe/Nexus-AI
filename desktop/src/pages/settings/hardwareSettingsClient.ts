import { ipcCall } from "../../lib/ipc";
import { SettingsGetResponse, SettingsSetResponse } from "../../../sidecar/src/protocol";
import { DIFFUSION_TIER_CONFIGS, type DiffusionTierId } from "../../../../core/config/DiffusionTier";
import { DIFFUSION_TIER_OVERRIDE_KEY } from "../../shared/studio/useDiffusionTier";

export interface HardwareTierSetting {
  readonly override: DiffusionTierId | null;
  readonly revision: number;
}

export interface HardwareSettingsClient {
  read(): Promise<HardwareTierSetting>;
  save(override: DiffusionTierId | null, expectedRevision: number): Promise<HardwareTierSetting>;
}

function tierSetting(value: unknown, revision: number): HardwareTierSetting {
  if (value !== null && (typeof value !== "string" || !Object.hasOwn(DIFFUSION_TIER_CONFIGS, value))) {
    throw new Error("The saved hardware tier is invalid. Repair the setting before changing it.");
  }
  return { override: value as DiffusionTierId | null, revision };
}

export function createHardwareSettingsClient(): HardwareSettingsClient {
  return {
    async read() {
      const reply = await ipcCall("settings.get", { key: DIFFUSION_TIER_OVERRIDE_KEY });
      if (!reply.ok) throw new Error(reply.message);
      const value = SettingsGetResponse.parse(reply.value);
      return tierSetting(value.exists ? value.value : null, value.revision);
    },
    async save(override, expectedRevision) {
      const reply = await ipcCall("settings.set", {
        key: DIFFUSION_TIER_OVERRIDE_KEY, value: override, expectedRevision,
      });
      if (!reply.ok) throw new Error(reply.message);
      const value = SettingsSetResponse.parse(reply.value);
      if (value.state === "conflict") {
        throw new Error("Hardware settings changed in another window. Reload before saving again.");
      }
      return tierSetting(value.value, value.revision);
    },
  };
}
