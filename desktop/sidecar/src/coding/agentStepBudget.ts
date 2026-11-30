/**
 * v2.17.0 T118 (owner decision 2026-11-27): desktop agent runs take the same
 * hardware-tier step budget as the VS Code extension (10 / 20 / 30 by VRAM)
 * instead of the runtime's fixed 12. The installed Agents journey on Gemma 4
 * 12B stopped at 12 steps where the extension would have allowed 20.
 *
 * Detection runs once per sidecar. A failed probe uses tier 2, the same
 * default the extension reports when its GPU detection fails.
 */

import { getGpuDetector } from "../../../../modules/coding/config/GpuDetector.js";
import type { DetectionResult } from "../../../../modules/coding/config/GpuDetector.types.js";
import { classifyTier, getTierConfig } from "../../../../modules/coding/config/HardwareTier.js";

export function createTierStepBudget(
  detect: () => Promise<DetectionResult> = () => getGpuDetector().detect(),
): () => Promise<number> {
  let budget: Promise<number> | undefined;
  return () => {
    budget ??= detect().then(
      (result) => getTierConfig(classifyTier(result.primaryGpu?.totalVramMb ?? 0)).maxAgentIterations,
      () => getTierConfig(2).maxAgentIterations,
    );
    return budget;
  };
}
