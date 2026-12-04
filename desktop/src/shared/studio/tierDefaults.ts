import { getDiffusionTierConfig, type DiffusionTierId } from "../../../../core/config/DiffusionTier";
import { defaultMemoryBudget } from "../../../../core/config/diffusionBudget";
import type { PromptFormValues } from "../../modules/image/ImagePromptForm";
import type { VideoFormValues } from "../../modules/video/VideoPromptForm";
import { clampToRange, imageCapabilitiesFor, nativeClipSeconds, videoCapabilitiesFor } from "./modelCapabilities";

/** Runtime sampler names, including the legacy labels in the tier table. */
export function runtimeSampler(value: string): string {
  return ({
    "Euler a": "euler_a", "euler-ancestral": "euler_a",
    "DPM++ SDE Karras": "dpmpp_sde", "DPM++ 2M Karras": "dpmpp_2m",
    "dpm-solver": "dpmpp_2m", "flow-euler": "euler",
  } as Record<string, string>)[value] ?? value;
}

export function imageTierDefaults(tier: DiffusionTierId, modelId: string): Partial<PromptFormValues> {
  const config = getDiffusionTierConfig(tier).image;
  const caps = imageCapabilitiesFor(modelId);
  const samplers = caps.samplers.map(runtimeSampler);
  const sampler = runtimeSampler(config.sampler);
  return {
    modelId,
    width: clampToRange(config.width, caps.dimension),
    height: clampToRange(config.height, caps.dimension),
    steps: clampToRange(config.steps, caps.steps),
    sampler: samplers.includes(sampler) ? sampler : samplers[0] ?? "euler",
    ...(config.allowControlNet ? {} : { controlNet: undefined }),
    ...(config.allowLoRA ? {} : { loras: [] }),
    ...defaultMemoryBudget(tier),
  };
}

export function videoTierDefaults(tier: DiffusionTierId, modelId: string): Partial<VideoFormValues> {
  const config = getDiffusionTierConfig(tier).video;
  const caps = videoCapabilitiesFor(modelId);
  const resolution = caps.resolutions.find(r => r.width === config.width && r.height === config.height) ?? caps.resolutions[0];
  const desiredClip = Math.min(config.clipSeconds || 4, caps.maxClipSeconds);
  const fittingRates = caps.fps.filter(rate => desiredClip * rate <= caps.maxFrames);
  const fps = (fittingRates.includes(config.fps) ? config.fps : [...fittingRates].sort((a, b) => b - a)[0] ?? caps.fps[0] ?? 24) as 12 | 16 | 24;
  return {
    modelId,
    width: resolution?.width ?? 854,
    height: resolution?.height ?? 480,
    durationSeconds: config.clipSeconds || 4,
    clipSeconds: Math.min(config.clipSeconds || 4, nativeClipSeconds(caps, fps)),
    fps,
    sampler: runtimeSampler(caps.samplers[0] ?? "euler"),
    ...defaultMemoryBudget(tier),
  };
}
