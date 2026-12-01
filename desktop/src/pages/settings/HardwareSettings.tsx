import { useEffect, useMemo, useState } from "react";
import { Button, Select, Switch } from "../../components/ui";
import "./HardwareSettings.css";
import { DIFFUSION_TIER_CONFIGS, resolveDiffusionTier, type DiffusionTierId } from "../../../../core/config/DiffusionTier";
import { createIpcModelsClient } from "./ipcModelsClient";
import type { ModelsClient } from "./ModelsSettings";
import type { ListedModelDto } from "./modelsTypes";
import { createHardwareSettingsClient, type HardwareSettingsClient, type HardwareTierSetting } from "./hardwareSettingsClient";

export interface HardwareSettingsProps {
  readonly client?: HardwareSettingsClient;
  readonly modelsClient?: ModelsClient;
  readonly hostVramGB?: number | null;
}

export function HardwareSettings({ client: injected, modelsClient: injectedModels, hostVramGB = null }: HardwareSettingsProps): JSX.Element {
  const client = useMemo(() => injected ?? createHardwareSettingsClient(), [injected]);
  const modelsClient = useMemo(() => injectedModels ?? createIpcModelsClient(), [injectedModels]);
  const [setting, setSetting] = useState<HardwareTierSetting | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [models, setModels] = useState<readonly ListedModelDto[]>([]);
  const [pins, setPins] = useState<Readonly<Record<string, boolean>>>({});
  const [pinsReady, setPinsReady] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pendingPin, setPendingPin] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setSetting(null);
    setError(null);
    setStatus("");
    void client.read().then(
      next => { if (live) setSetting(next); },
      failure => { if (live) setError(String(failure instanceof Error ? failure.message : failure)); },
    );
    return () => { live = false; };
  }, [client, reload]);

  useEffect(() => {
    let live = true;
    setPinsReady(false);
    setPinError(null);
    void (async () => {
      try {
        const installed = (await modelsClient.list()).filter(model => model.installed && model.type === "llm" && model.source !== "catalog-only");
        if (!modelsClient.isPinned || !modelsClient.pin) throw new Error("Model residency controls are unavailable. Reconnect the desktop backend and reload.");
        const entries = await Promise.all(installed.map(async model => [model.id, await modelsClient.isPinned!(model.id)] as const));
        if (live) {
          setModels(installed);
          setPins(Object.fromEntries(entries));
          setPinsReady(true);
        }
      } catch (failure) {
        if (live) setPinError(String(failure instanceof Error ? failure.message : failure));
      }
    })();
    return () => { live = false; };
  }, [modelsClient, reload]);

  async function saveTier(raw: string): Promise<void> {
    if (!setting) return;
    const override = raw === "auto" ? null : raw as DiffusionTierId;
    if (override !== null && !Object.hasOwn(DIFFUSION_TIER_CONFIGS, override)) return;
    setSaving(true);
    setStatus("");
    setError(null);
    try {
      setSetting(await client.save(override, setting.revision));
      setStatus("Hardware preference saved.");
    } catch (failure) {
      setError(String(failure instanceof Error ? failure.message : failure));
    } finally {
      setSaving(false);
    }
  }

  async function savePin(id: string, pinned: boolean): Promise<void> {
    if (!modelsClient.pin || !modelsClient.isPinned) return;
    setPendingPin(id);
    setPinError(null);
    try {
      await modelsClient.pin(id, pinned);
      const stored = await modelsClient.isPinned(id);
      setPins(previous => ({ ...previous, [id]: stored }));
      // Pin writes share the settings revision with the tier preference.
      setSetting(await client.read());
    } catch (failure) {
      setPinError(String(failure instanceof Error ? failure.message : failure));
    } finally {
      setPendingPin(null);
    }
  }

  const resolved = resolveDiffusionTier(hostVramGB ?? 0, setting?.override);
  const effective = DIFFUSION_TIER_CONFIGS[resolved.effective];
  return (
    <section className="hardware-settings" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "var(--space-6, 24px)", display: "flex", flexDirection: "column", gap: "var(--space-4, 16px)" }}>
      <h1 style={{ margin: 0 }}>Hardware</h1>
      <p>{hostVramGB === null ? "GPU memory detection is unavailable." : `${hostVramGB.toFixed(1)} GB VRAM detected. Your GPU classifies as ${DIFFUSION_TIER_CONFIGS[resolved.detected].label}.`}</p>
      <label htmlFor="hardware-tier">Image and video hardware tier</label>
      <Select id="hardware-tier" value={setting?.override ?? "auto"} disabled={!setting || saving || pendingPin !== null} onChange={event => { void saveTier(event.target.value); }}>
        <option value="auto">Automatic (detected hardware)</option>
        {Object.values(DIFFUSION_TIER_CONFIGS).map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
      </Select>
      {setting ? <p>Effective tier: {effective.label}. {effective.video.enabled ? "Video generation is enabled." : "Video generation is disabled on this tier."} {effective.parallelJobs ? "Parallel work is eligible when the scheduler has enough memory." : "GPU jobs run sequentially."}</p> : null}
      <p>An override changes studio defaults. It does not install models or increase available GPU memory.</p>
      {error ? <p role="alert">Could not save or read Hardware settings: {error}</p> : null}
      <p role="status" aria-live="polite">{status || (!setting && !error ? "Loading Hardware settings..." : "")}</p>
      <h2>Model residency</h2>
      <p>Keep selected installed language models loaded between requests. This reserves memory that image and video jobs may need.</p>
      {pinsReady && models.length === 0 ? <p>No installed language models are available.</p> : null}
      {!pinsReady && !pinError ? <p role="status">Loading model residency...</p> : null}
      {models.map(model => <Switch key={model.id} checked={pins[model.id] === true} disabled={!pinsReady || pendingPin !== null || saving} onChange={next => { void savePin(model.id, next); }} label={`Keep ${model.displayName} loaded in VRAM`} />)}
      {pinError ? <p role="alert">Could not read or save model residency: {pinError}</p> : null}
      <Button type="button" aria-label="Reload Hardware settings" disabled={saving || pendingPin !== null} onClick={() => setReload(previous => previous + 1)}>Reload</Button>
    </section>
  );
}
