/**
 * v1.0.0 Phase 5.5 -- Settings shell.
 * v1.0.0 Phase 10.4 -- adds a "Skills" tab next to Models.
 */

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ipcCall } from "../../lib/ipc";
import {
  formatDesktopPayloadLabel,
  type DesktopPayloadIdentity,
} from "../../../../core/storage/desktopPayload";
import { DataSettings } from "./DataSettings";
import { HardwareSettings } from "./HardwareSettings";
import type { HardwareSettingsClient } from "./hardwareSettingsClient";
import { VideoSettings } from "./VideoSettings";
import type { VideoSettingsClient } from "./videoSettingsTypes";
import { createMockVideoSettingsClient } from "./mockVideoSettingsClient";

import { PreferencesSettings } from "./PreferencesSettings";
import { PersonasSettings } from "./PersonasSettings";
import { ModelsSettings, type ModelsClient } from "./ModelsSettings";
import { SkillsSettings, type SkillsSettingsClient } from "./SkillsSettings";
import { SkillOptimizerSettings, type SkillOptimizerClient } from "./SkillOptimizerSettings";
import { CredentialsSettings } from "./CredentialsSettings";
import type { CredentialsClient } from "./credentialsTypes";
import { ServingSettings } from "./ServingSettings";
import type { ServingClient } from "./servingTypes";
import { FineTuningSettings } from "./FineTuningSettings";
import type { FineTuningClient } from "./fineTuningTypes";
import { McpRegistrySettings } from "./McpRegistrySettings";
import type { McpRegistryClient } from "./mcpTypes";
import { SecuritySettings, type AuditLogClient, type SecuritySettingsClient } from "./SecuritySettings";
import { createMockModelsClient } from "./mockModelsClient";
import { createMockSkillsClient } from "./mockSkillsClient";
import { createMockSkillOptimizerClient } from "./mockSkillOptimizerClient";
import { createMockCredentialsClient } from "./mockCredentialsClient";
import { createMockServingClient } from "./mockServingClient";
import { createMockFineTuningClient } from "./mockFineTuningClient";
import { createMockMcpRegistryClient } from "./mockMcpRegistryClient";
import type { ArchivedChatsClient } from "./ArchivedChatsSettings";

// v2.2.0 Phase 7: "data" hosts export/import; the retired User Profile page
// redirects here rather than rendering a placeholder that read nothing.
type SettingsTab =
  // v2.4.8 follow-up: Preferences leads, and is where Settings opens.
  | "preferences"
  | "personas"
  | "models"
  | "hardware"
  | "skills"
  | "optimizer"
  | "credentials"
  | "serving"
  | "tuning"
  | "mcp"
  | "security"
  | "data"
  | "video";

/** Everything a tab body may need; built once per render of the page. */
interface SettingsTabContext {
  readonly models: ModelsClient;
  readonly modelsClient: ModelsClient | undefined;
  readonly hardwareClient: HardwareSettingsClient | undefined;
  readonly skills: SkillsSettingsClient;
  readonly skillOptimizer: SkillOptimizerClient;
  readonly credentials: CredentialsClient;
  readonly serving: ServingClient;
  readonly fineTuning: FineTuningClient;
  readonly mcp: McpRegistryClient;
  readonly video: VideoSettingsClient;
  readonly securityClient: SecuritySettingsClient | undefined;
  readonly auditClient: AuditLogClient | undefined;
  readonly archivedChatsClient: ArchivedChatsClient | undefined;
  readonly hostVramGB: number | null;
  readonly hostGpuVendor: string | null;
}

interface SettingsTabEntry {
  readonly id: SettingsTab;
  readonly label: string;
  /** Rendered only while the tab is active; inactive tabs are never mounted. */
  readonly render: (context: SettingsTabContext) => JSX.Element;
}

/**
 * v2.17.0 T085 (DF-90): the one declarative tab registry. The strip order, the
 * addressable ids (`/settings?tab=<id>`) and the bodies all come from here.
 */
export const SETTINGS_TAB_REGISTRY: readonly SettingsTabEntry[] = [
  { id: "preferences", label: "Preferences", render: () => <PreferencesSettings /> },
  { id: "personas", label: "Personas", render: () => <PersonasSettings /> },
  { id: "models", label: "Models", render: (c) => <ModelsSettings client={c.models} hostVramGB={c.hostVramGB} gpuVendor={c.hostGpuVendor} /> },
  { id: "hardware", label: "Hardware", render: (c) => <HardwareSettings client={c.hardwareClient} modelsClient={c.modelsClient} hostVramGB={c.hostVramGB} /> },
  { id: "skills", label: "Skills", render: (c) => <SkillsSettings client={c.skills} /> },
  { id: "optimizer", label: "Skill Optimizer", render: (c) => <SkillOptimizerSettings client={c.skillOptimizer} /> },
  { id: "credentials", label: "Credentials", render: (c) => <CredentialsSettings client={c.credentials} /> },
  { id: "serving", label: "Local API server", render: (c) => <ServingSettings client={c.serving} /> },
  { id: "tuning", label: "Training", render: (c) => <FineTuningSettings client={c.fineTuning} hostVramGB={c.hostVramGB} gpuVendor={c.hostGpuVendor} /> },
  { id: "video", label: "Video", render: (c) => <VideoSettings client={c.video} /> },
  { id: "mcp", label: "MCP", render: (c) => <McpRegistrySettings client={c.mcp} /> },
  { id: "security", label: "Security", render: (c) => <SecuritySettings client={c.securityClient} auditClient={c.auditClient} /> },
  { id: "data", label: "Data", render: (c) => <DataSettings archivedChatsClient={c.archivedChatsClient} /> },
];

/** Retired ids that still resolve, so old links land on the right tab. */
const SETTINGS_TAB_ALIASES: Readonly<Record<string, SettingsTab>> = { archives: "data" };

function parseSettingsTab(raw: string | null): SettingsTab | null {
  if (raw === null) return null;
  const id = SETTINGS_TAB_ALIASES[raw] ?? raw;
  return SETTINGS_TAB_REGISTRY.some((entry) => entry.id === id) ? (id as SettingsTab) : null;
}

export interface SettingsPageProps {
  modelsClient?: ModelsClient;
  hardwareClient?: HardwareSettingsClient;
  skillsClient?: SkillsSettingsClient;
  skillOptimizerClient?: SkillOptimizerClient;
  credentialsClient?: CredentialsClient;
  /** v1.16.0 Phase 1.5 -- Local API server (serving gateway) section. */
  servingClient?: ServingClient;
  /** v2.1.0 Phase 5 -- local Unsloth Core fine-tuning. */
  fineTuningClient?: FineTuningClient;
  /** v1.18.0 Phase 3 (OW-A5) -- per-tool MCP deny. */
  mcpClient?: McpRegistryClient;
  securityClient?: SecuritySettingsClient;
  auditClient?: AuditLogClient;
  videoClient?: VideoSettingsClient;
  archivedChatsClient?: ArchivedChatsClient;
  initialTab?: SettingsTab | "archives";
  /** v1.16.0 Phase 5 (A4) -- host VRAM for the Models page tier-fit filter. */
  hostVramGB?: number | null;
  hostGpuVendor?: string | null;
  /** v2.4.6 Phase 1 -- installer payload identity. Undefined loads via IPC. */
  payloadIdentity?: DesktopPayloadIdentity | null;
}

export function SettingsPage({
  modelsClient,
  hardwareClient,
  skillsClient,
  skillOptimizerClient,
  credentialsClient,
  servingClient,
  fineTuningClient,
  mcpClient,
  securityClient,
  auditClient,
  videoClient,
  archivedChatsClient,
  initialTab = "preferences",
  hostVramGB = null,
  hostGpuVendor = null,
  payloadIdentity,
}: SettingsPageProps = {}): JSX.Element {
  // v2.17.0 T085 (DF-55, DF-90): the URL is the single source of the active
  // tab, so a deep link opens it fresh or mounted and back/forward move
  // between tabs. A missing tab shows the default; an unknown one is replaced
  // in the URL by the default instead of leaving a stale tab on screen.
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const defaultTab: SettingsTab = parseSettingsTab(initialTab) ?? "preferences";
  const tab: SettingsTab = parseSettingsTab(rawTab) ?? defaultTab;
  const identityInjected = payloadIdentity !== undefined;
  const [identity, setIdentity] = useState<DesktopPayloadIdentity | null>(
    payloadIdentity ?? null,
  );

  useEffect(() => {
    if (identityInjected) {
      setIdentity(payloadIdentity ?? null);
      return;
    }
    void ipcCall<{ identity: DesktopPayloadIdentity | null }>(
      "runtime.desktopPayload",
    ).then((reply) => {
      setIdentity(reply.ok ? reply.value.identity : null);
    });
  }, [identityInjected, payloadIdentity]);

  useEffect(() => {
    // Normalize an unknown or retired id in place (no extra history entry).
    if (rawTab === null || rawTab === tab) return;
    setSearchParams(
      (prev) => {
        const copy = new URLSearchParams(prev);
        copy.set("tab", tab);
        return copy;
      },
      { replace: true },
    );
  }, [rawTab, tab, setSearchParams]);

  function setTab(next: SettingsTab): void {
    if (next === tab && rawTab === next) return;
    // A new history entry per tab, so browser and mouse back/forward work.
    setSearchParams((prev) => {
      const copy = new URLSearchParams(prev);
      copy.set("tab", next);
      return copy;
    });
  }
  const models = useMemo<ModelsClient>(
    () => modelsClient ?? createMockModelsClient(),
    [modelsClient],
  );
  const skills = useMemo<SkillsSettingsClient>(
    () => skillsClient ?? createMockSkillsClient(),
    [skillsClient],
  );
  const skillOptimizer = useMemo<SkillOptimizerClient>(
    () => skillOptimizerClient ?? createMockSkillOptimizerClient(),
    [skillOptimizerClient],
  );
  const credentials = useMemo<CredentialsClient>(
    () => credentialsClient ?? createMockCredentialsClient(),
    [credentialsClient],
  );
  const serving = useMemo<ServingClient>(
    () => servingClient ?? createMockServingClient(),
    [servingClient],
  );
  const fineTuning = useMemo<FineTuningClient>(
    () => fineTuningClient ?? createMockFineTuningClient(),
    [fineTuningClient],
  );
  const mcp = useMemo<McpRegistryClient>(
    () => mcpClient ?? createMockMcpRegistryClient(),
    [mcpClient],
  );
  const video = useMemo<VideoSettingsClient>(
    () => videoClient ?? createMockVideoSettingsClient(),
    [videoClient],
  );

  return (
    <div data-testid="settings-shell" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div data-testid="settings-tabs" role="tablist" aria-label="Settings sections" style={tabsStyle}>
        {SETTINGS_TAB_REGISTRY.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            data-testid={`settings-tab-${entry.id}`}
            onClick={() => setTab(entry.id)}
            style={tabButtonStyle(tab === entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {SETTINGS_TAB_REGISTRY.find((entry) => entry.id === tab)!.render({
        models, modelsClient, hardwareClient, skills, skillOptimizer, credentials, serving, fineTuning,
        mcp, video, securityClient, auditClient, archivedChatsClient, hostVramGB, hostGpuVendor,
      })}
      <p
        data-testid="settings-payload-fingerprint"
        style={{
          margin: 0,
          padding: "var(--space-2, 8px) var(--space-6, 24px)",
          color: "var(--fg-muted)",
          fontSize: 12,
          borderTop: "1px solid var(--border-1, #2a2a2a)",
        }}
      >
        {formatDesktopPayloadLabel(identity)}
      </p>
    </div>
  );
}

const tabsStyle: React.CSSProperties = {
  display: "flex",
  overflowX: "auto",
  flexShrink: 0,
  gap: "var(--space-2, 8px)",
  padding: "var(--space-3, 12px) var(--space-6, 24px) 0",
  borderBottom: "1px solid var(--border-1, #2a2a2a)",
};

function tabButtonStyle(active: boolean): React.CSSProperties {
  return {
    padding: "var(--space-2, 8px) var(--space-3, 12px)",
    border: "none",
    borderBottom: active ? "2px solid var(--accent-primary, #6366f1)" : "2px solid transparent",
    background: "transparent",
    color: active ? "var(--fg-0)" : "var(--fg-muted)",
    fontWeight: active ? 600 : 400,
    cursor: "pointer",
  };
}
