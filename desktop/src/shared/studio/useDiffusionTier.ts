/**
 * v2.17.0 T069 (DF-231) -- the diffusion tier the studios render against.
 *
 * Combines the detected host VRAM with the saved `nexus.diffusion.tierOverride`
 * through `resolveDiffusionTier`. Before this the App classified VRAM alone, so
 * a saved override never reached Image Studio or Video Lab. The override is
 * re-read whenever `refreshKey` changes (the App passes the route), so coming
 * back to a studio after changing the setting picks up the new value.
 */
import { useEffect, useState } from "react";

import {
  DIFFUSION_TIER_CONFIGS,
  resolveDiffusionTier,
  type DiffusionTierId,
} from "../../../../core/config/DiffusionTier";
import { SettingsGetResponse } from "../../../sidecar/src/protocol";

export const DIFFUSION_TIER_OVERRIDE_KEY = "nexus.diffusion.tierOverride";

export interface SettingsReader {
  call(method: "settings.get", params: { key: string }): Promise<{ ok: boolean; value?: unknown }>;
}

function overrideFrom(reply: { ok: boolean; value?: unknown }): DiffusionTierId | null {
  if (!reply.ok) return null;
  const read = SettingsGetResponse.safeParse(reply.value);
  if (!read.success || !read.data.exists) return null;
  const value = read.data.value;
  return typeof value === "string" && Object.hasOwn(DIFFUSION_TIER_CONFIGS, value)
    ? (value as DiffusionTierId)
    : null;
}

export function useDiffusionTier(
  vramGB: number | null,
  reader: SettingsReader | undefined,
  refreshKey: string,
): DiffusionTierId {
  const [override, setOverride] = useState<DiffusionTierId | null>(null);
  useEffect(() => {
    if (!reader) return;
    let live = true;
    reader
      .call("settings.get", { key: DIFFUSION_TIER_OVERRIDE_KEY })
      .then((reply) => {
        if (live) setOverride(overrideFrom(reply));
      })
      // An unreadable setting falls back to the detected tier, never a guess.
      .catch(() => {
        if (live) setOverride(null);
      });
    return () => {
      live = false;
    };
  }, [reader, refreshKey]);
  return resolveDiffusionTier(vramGB ?? 0, override).effective;
}
