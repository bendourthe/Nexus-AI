/**
 * v1.0.0 Phase 7.2 -- Video Lab prompt form (left sidebar).
 *
 * Houses every parameter the user can tune for both text2video and
 * image2video modes: prompt + negative, model, mode toggle, duration,
 * fps, resolution, steps, CFG, seed, sampler. Keeps its own controlled
 * state so the page only sees the final `VideoFormValues` snapshot when
 * the user clicks Generate.
 *
 * v2.4.8 follow-up (2026-09-08) -- operator report: some of these options
 * could not be reached. Two causes, both gone: the panel grew past the
 * window with no scroller (the shared `StudioSettingsPanel` caps and scrolls
 * it), and Sampler plus the VRAM budget sat inside a second collapse below
 * that edge (they are titled sections now). The layout is the same grammar
 * Images uses, so the two studios read as one product.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Select, Switch, TextField } from "../../components/ui";
import {
  StudioSettingsField,
  StudioSettingsPanel,
  StudioSettingsSection,
} from "../../shared/studio/StudioSettings";
import {
  allowedDurations,
  capabilityNote,
  videoCapabilitiesFor,
} from "../../shared/studio/modelCapabilities";
import { foldModelId } from "../../../../core/registry/modelAliases";
import { planVideoContinuation } from "../../../../core/video/continuation";
import type { DiffusionTierId } from "../../../../core/config/DiffusionTier";
import { defaultMemoryBudget, validateMemoryBudget } from "../../../../core/config/diffusionBudget";
import { runtimeSampler, videoTierDefaults } from "../../shared/studio/tierDefaults";
import type { VideoMode } from "./videoClient";

export interface VideoFormValues {
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly modelId: string;
  readonly mode: VideoMode;
  readonly durationSeconds: number;
  readonly fps: 12 | 16 | 24;
  /**
   * v2.4.9: plain numbers, not a two-value union. The allowed pairs now come
   * from `modelCapabilities` per model (Wan 2.1 is 480p-only, Wan 2.2 adds
   * 720p), so the type cannot enumerate them here.
   */
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly cfgScale: number;
  readonly sampler: string;
  readonly seed: number;
  /** Per-tier clip length used to split continuation chains. */
  readonly clipSeconds: number;
  /** Explicit local-generation consent for talking-head output. */
  readonly confirmLocalAvatar: boolean;
  readonly maxCacheVramGB: number;
  readonly maxCacheRamGB: number;
  readonly workingMemReserveGB: number;
  readonly layerStreaming: boolean;
}

export interface VideoPromptFormProps {
  readonly initial?: Partial<VideoFormValues>;
  readonly availableModels: readonly { id: string; displayName: string; mode: VideoMode }[];
  readonly disabled?: boolean;
  readonly onChange?: (values: VideoFormValues) => void;
  /**
   * v1.15.0 Phase 6 -- hide the Mode select. In the chat Video Lab the mode is
   * inferred from whether the user attached an image (`inferVideoIntent`), so a
   * manual control would be vestigial and misleading. Defaults to false so any
   * other consumer keeps the original form.
   */
  readonly hideMode?: boolean;
  /** Offer, not hardware: show the talking-head option and confirm only when weights are installed. */
  readonly avatarAvailable?: boolean;
  readonly diffusionTier?: DiffusionTierId;
}

const SAMPLERS = ["euler", "euler_a", "dpmpp_2m", "dpmpp_sde", "ddim", "lms", "flow-dpm-solver"];
const LOW_BUDGET = defaultMemoryBudget("diffusion-low");
const FPS_VALUES: Array<12 | 16 | 24> = [12, 16, 24];
/** Shared with the always-visible quick-control row on the page. */
export const VIDEO_RESOLUTIONS: Array<{
  label: string;
  width: number;
  height: number;
}> = [
  { label: "480p (854x480)", width: 854, height: 480 },
  { label: "720p (1280x720)", width: 1280, height: 720 },
];

export const DEFAULT_VIDEO_FORM_VALUES: VideoFormValues = {
  prompt: "",
  negativePrompt: "",
  modelId: "wan2.1-t2v-1.3b",
  mode: "text2video",
  // v2.4.9: 4 s at 16 fps is 64 frames, inside Wan 2.1 1.3B's 81-frame budget.
  // The old default (4 s at 24 fps = 96 frames) was already past it, so the
  // capability reconciler would have had to rewrite the form on first paint.
  durationSeconds: 4,
  fps: 16,
  width: 854,
  height: 480,
  steps: 30,
  cfgScale: 3.5,
  sampler: "euler_a",
  seed: 0,
  clipSeconds: 4,
  confirmLocalAvatar: false,
  maxCacheVramGB: LOW_BUDGET.maxCacheVramGB,
  maxCacheRamGB: LOW_BUDGET.maxCacheRamGB,
  workingMemReserveGB: LOW_BUDGET.workingMemReserveGB,
  layerStreaming: LOW_BUDGET.layerStreaming,
};

/**
 * v1.1.0 Phase 13.1 -- Video Lab preset bundles. Each preset binds a
 * named tier (e.g. "Fast 720p") to a partial `VideoFormValues` patch the
 * preset selector applies to the form on selection. The Fast 720p preset
 * targets SANA-Video 2B (catalog entry from Phase 12.1) at 1280x720,
 * 24 fps, 4 s, flow-dpm-solver.
 */
export interface VideoPreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly values: Partial<VideoFormValues>;
}

export const VIDEO_PRESETS: readonly VideoPreset[] = [
  {
    id: "custom",
    label: "Custom",
    description: "Hand-tuned values; the preset selector stays out of the way.",
    values: {},
  },
  {
    id: "fast-720p",
    label: "Fast 720p (SANA-Video 2B)",
    description:
      "SANA-Video 2B at 720p, 4 s, 24 fps, flow-dpm-solver. Target <=60 s on RTX 4070 with offload.",
    values: {
      modelId: "sana-video-2b-720p",
      mode: "text2video",
      width: 1280,
      height: 720,
      durationSeconds: 4,
      fps: 24,
      sampler: "flow-dpm-solver",
    },
  },
];

export function VideoPromptForm({
  initial,
  availableModels,
  disabled,
  onChange,
  hideMode = false,
  avatarAvailable = false,
  diffusionTier = "diffusion-low",
}: VideoPromptFormProps): JSX.Element {
  const [values, setValues] = useState<VideoFormValues>({
    ...DEFAULT_VIDEO_FORM_VALUES,
    ...videoTierDefaults(diffusionTier, initial?.modelId ?? availableModels[0]?.id ?? DEFAULT_VIDEO_FORM_VALUES.modelId),
    ...initial,
  });
  const skipFirstEffect = useRef(true);
  useEffect(() => {
    if (skipFirstEffect.current) {
      skipFirstEffect.current = false;
      return;
    }
    onChange?.(values);
  }, [values, onChange]);

  const [presetId, setPresetId] = useState<string>("custom");

  function update<K extends keyof VideoFormValues>(
    key: K,
    value: VideoFormValues[K],
  ): void {
    setValues((prev) => ({ ...prev, [key]: value }));
  }

  function applyPreset(id: string): void {
    setPresetId(id);
    const preset = VIDEO_PRESETS.find((p) => p.id === id);
    if (!preset || Object.keys(preset.values).length === 0) return;
    setValues((prev) => ({ ...prev, ...preset.values }));
  }

  function updateMode(mode: VideoMode): void {
    setValues((prev) => {
      const first = availableModels.find((m) => m.mode === mode);
      const modelId =
        first && first.id !== prev.modelId ? first.id : prev.modelId;
      return { ...prev, mode, modelId };
    });
  }

  function updateResolution(width: number, height: number): void {
    setValues((prev) => ({ ...prev, width, height }));
  }

  const modelsForMode = availableModels.filter((m) => m.mode === values.mode);
  /**
   * v2.4.9 -- the advanced panel is bounded by the SELECTED MODEL, the same
   * way the composer row already was. Leaving it ungated meant a user could
   * still dial in 720p / 8 s on Wan 2.1 behind the gear and hit the exact
   * ten-minute failure the quick controls now prevent.
   */
  const caps = useMemo(() => videoCapabilitiesFor(values.modelId), [values.modelId]);
  const durationChoices = useMemo(
    () => allowedDurations(caps, values.fps),
    [caps, values.fps],
  );

  const continuation = useMemo(
    () => planVideoContinuation(values.durationSeconds, values.clipSeconds),
    [values.durationSeconds, values.clipSeconds],
  );
  const budgetCheck = useMemo(
    () =>
      validateMemoryBudget({
        budget: {
          maxCacheVramGB: values.maxCacheVramGB,
          maxCacheRamGB: values.maxCacheRamGB,
          workingMemReserveGB: values.workingMemReserveGB,
          layerStreaming: values.layerStreaming,
        },
        modelMinVramGB: diffusionTier === "diffusion-low" ? 4 : 6,
      }),
    [
      values.maxCacheVramGB,
      values.maxCacheRamGB,
      values.workingMemReserveGB,
      values.layerStreaming,
      diffusionTier,
    ],
  );

  return (
    <StudioSettingsPanel title="Video settings" testId="video-settings-panel">
      <div
        data-testid="video-prompt-form"
        style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
      >
        <StudioSettingsSection title="Output" testId="video-section-output">
          <StudioSettingsField label="Preset">
            <Select
              data-testid="video-preset"
              value={presetId}
              disabled={disabled}
              onChange={(e) => applyPreset(e.target.value)}
            >
              {VIDEO_PRESETS.map((p) => (
                <option key={p.id} value={p.id} title={p.description}>
                  {p.label}
                </option>
              ))}
            </Select>
          </StudioSettingsField>
          <StudioSettingsField label="Model">
            <Select
              data-testid="video-model"
              value={values.modelId}
              disabled={disabled || modelsForMode.length === 0}
              onChange={(e) => update("modelId", e.target.value)}
            >
              {modelsForMode.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </Select>
          </StudioSettingsField>
          {/*
            DF-7: a text-to-video checkpoint must not offer image-to-video.
            Wan 2.1 T2V is exactly that, and the option was selectable behind
            the gear even though the runtime cannot honour it.
          */}
          {hideMode ? null : (
            <StudioSettingsField
              label="Mode"
              {...(caps.supportsImageToVideo
                ? {}
                : {
                    hint: (
                      <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-muted)" }}>
                        {capabilityNote(caps, "supportsImageToVideo") ??
                          "This model is text-to-video only."}
                      </span>
                    ),
                  })}
            >
              <Select
                data-testid="video-mode"
                value={values.mode}
                disabled={disabled}
                onChange={(e) => updateMode(e.target.value as VideoMode)}
              >
                <option value="text2video">Text -&gt; Video</option>
                {caps.supportsImageToVideo ? (
                  <option value="image2video">Image -&gt; Video</option>
                ) : null}
                {avatarAvailable && caps.supportsImageToVideo ? (
                  <option value="audio2video">Photo + audio -&gt; Avatar</option>
                ) : null}
              </Select>
            </StudioSettingsField>
          )}
          <StudioSettingsField
            label="Duration (s)"
            hint={
              continuation.length > 1 ? (
                <span
                  data-testid="video-continuation-hint"
                  style={{ fontSize: "var(--text-xs)", color: "var(--fg-muted)" }}
                >
                  {continuation.length} segments of up to {values.clipSeconds}s (prototype seams)
                </span>
              ) : undefined
            }
          >
            <Select
              data-testid="video-duration"
              value={String(values.durationSeconds)}
              disabled={disabled}
              onChange={(e) => update("durationSeconds", Number(e.target.value))}
            >
              {durationChoices.map((seconds) => (
                <option key={seconds} value={String(seconds)}>
                  {seconds} s
                </option>
              ))}
            </Select>
          </StudioSettingsField>
          <StudioSettingsField label="Resolution">
            <Select
              data-testid="video-resolution"
              value={`${values.width}x${values.height}`}
              disabled={disabled}
              onChange={(e) => {
                const found = caps.resolutions.find((r) => r.value === e.target.value);
                if (!found) return;
                updateResolution(found.width, found.height);
              }}
            >
              {caps.resolutions.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </Select>
          </StudioSettingsField>
          <StudioSettingsField label="FPS">
            <Select
              data-testid="video-fps"
              value={values.fps}
              disabled={disabled}
              onChange={(e) => update("fps", Number(e.target.value) as 12 | 16 | 24)}
            >
              {(caps.fps.length > 0 ? caps.fps : FPS_VALUES).map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </Select>
          </StudioSettingsField>
        </StudioSettingsSection>

        <StudioSettingsSection title="Sampling" testId="video-section-sampling">
          <StudioSettingsField label="Steps">
            <TextField
              testId="video-steps"
              type="number"
              min={caps.steps.min}
              max={caps.steps.max}
              step={caps.steps.step ?? 1}
              value={String(values.steps)}
              disabled={disabled}
              onChange={(v) => update("steps", clamp(Number(v), caps.steps.min, caps.steps.max))}
            />
          </StudioSettingsField>
          <StudioSettingsField
            label="CFG scale"
            {...(caps.cfgScale
              ? {}
              : {
                  hint: (
                    <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-muted)" }}>
                      {capabilityNote(caps, "cfgScale") ??
                        "This model is guidance-free; CFG has no effect."}
                    </span>
                  ),
                })}
          >
            <TextField
              testId="video-cfg"
              type="number"
              min={caps.cfgScale?.min ?? 0}
              max={caps.cfgScale?.max ?? 30}
              step={caps.cfgScale?.step ?? 0.1}
              value={String(values.cfgScale)}
              disabled={disabled || caps.cfgScale === null}
              onChange={(v) => update("cfgScale", Number(v))}
            />
          </StudioSettingsField>
          <StudioSettingsField label="Sampler">
            <Select
              data-testid="video-sampler"
              value={values.sampler}
              disabled={disabled}
              onChange={(e) => update("sampler", e.target.value)}
            >
              {(caps.samplers.length > 0 ? caps.samplers.map(runtimeSampler) : SAMPLERS).map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </StudioSettingsField>
          <StudioSettingsField label="Seed">
            <TextField
              testId="video-seed"
              type="number"
              min={0}
              value={String(values.seed)}
              disabled={disabled}
              onChange={(v) => update("seed", Number(v))}
            />
          </StudioSettingsField>
        </StudioSettingsSection>

        <StudioSettingsSection
          title="Prompting"
          hint="The composer sends the prompt; these carry across turns."
          testId="video-section-prompting"
        >
          <StudioSettingsField full label="Prompt">
            <TextField
              multiline
              testId="video-prompt"
              value={values.prompt}
              disabled={disabled}
              rows={3}
              onChange={(v) => update("prompt", v)}
            />
          </StudioSettingsField>
          <StudioSettingsField full label="Negative prompt">
            <TextField
              multiline
              testId="video-negative-prompt"
              value={values.negativePrompt}
              disabled={disabled}
              rows={2}
              onChange={(v) => update("negativePrompt", v)}
            />
          </StudioSettingsField>
        </StudioSettingsSection>

        {avatarAvailable ? (
          <StudioSettingsSection title="Talking head" testId="video-section-avatar">
            <StudioSettingsField full label="Local generation">
              <Switch
                testId="video-avatar-confirm"
                checked={values.confirmLocalAvatar}
                disabled={disabled}
                onChange={(on) => update("confirmLocalAvatar", on)}
                label="Generate talking-head locally. Photo and audio never leave this device."
              />
            </StudioSettingsField>
          </StudioSettingsSection>
        ) : null}

        <StudioSettingsSection title="VRAM budget" testId="video-memory-budget">
          <StudioSettingsField label="Max cache VRAM (GB)">
            <TextField
              testId="video-max-cache-vram"
              type="number"
              min={0.5}
              step={0.5}
              value={String(values.maxCacheVramGB)}
              disabled={disabled}
              onChange={(v) => update("maxCacheVramGB", Number(v))}
            />
          </StudioSettingsField>
          <StudioSettingsField label="Max cache RAM (GB)">
            <TextField
              testId="video-max-cache-ram"
              type="number"
              min={1}
              step={1}
              value={String(values.maxCacheRamGB)}
              disabled={disabled}
              onChange={(v) => update("maxCacheRamGB", Number(v))}
            />
          </StudioSettingsField>
          <StudioSettingsField label="Working reserve (GB)">
            <TextField
              testId="video-working-reserve"
              type="number"
              min={0}
              step={0.5}
              value={String(values.workingMemReserveGB)}
              disabled={disabled}
              onChange={(v) => update("workingMemReserveGB", Number(v))}
            />
          </StudioSettingsField>
          <StudioSettingsField full label="Layer streaming">
            <Switch
              testId="video-layer-streaming"
              checked={values.layerStreaming}
              disabled={disabled}
              onChange={(on) => update("layerStreaming", on)}
              label="Complete a previously too-small VRAM load"
            />
          </StudioSettingsField>
          {!budgetCheck.ok ? (
            <StudioSettingsField full label="Budget">
              <p
                data-testid="video-budget-error"
                style={{ color: "var(--accent-danger, #f87171)", margin: 0, fontSize: "var(--text-xs)" }}
              >
                {budgetCheck.errors.join(" ")}
              </p>
            </StudioSettingsField>
          ) : null}
          {budgetCheck.warnings.length > 0 ? (
            <StudioSettingsField full label="Notes">
              <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                {budgetCheck.warnings.map((warning) => (
                  <p
                    key={warning}
                    data-testid="video-budget-warning"
                    style={{ color: "var(--fg-muted)", margin: 0, fontSize: "var(--text-xs)" }}
                  >
                    {warning}
                  </p>
                ))}
              </div>
            </StudioSettingsField>
          ) : null}
        </StudioSettingsSection>
      </div>
    </StudioSettingsPanel>
  );
}

export function videoFormToRequest(
  values: VideoFormValues,
): Omit<import("./videoClient").VideoBaseRequest, "sourceImage"> {
  return {
    modelId: foldModelId(values.modelId),
    prompt: values.prompt,
    negativePrompt: values.negativePrompt || undefined,
    width: values.width,
    height: values.height,
    durationSeconds: values.durationSeconds,
    fps: values.fps,
    steps: values.steps,
    cfgScale: values.cfgScale,
    sampler: values.sampler,
    seed: values.seed,
    latentPreview: true,
    maxCacheVramGB: values.maxCacheVramGB,
    maxCacheRamGB: values.maxCacheRamGB,
    workingMemReserveGB: values.workingMemReserveGB,
    layerStreaming: values.layerStreaming,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}
