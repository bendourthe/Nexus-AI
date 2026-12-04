import * as vscode from "vscode";
import type { EditMode } from "../tools/types.js";
import type { PromptStyle } from "../chat/PromptBuilder.types.js";
import type { HardwareTierId } from "./HardwareTier.types.js";
import { SettingsCompat } from "./SettingsCompat.js";

export {
  enumerateOwnedAgenticModels,
  defaultOwnedAgenticId,
  resolveOwnedAgenticId,
  resolveCodingModelSelection,
} from "../../../core/registry/ownedAgentic.js";

export type ToolConfirmationMode = "always" | "ask" | "never";

/**
 * v1.0.0 Phase 2.1: the type was renamed from `GemmaCodeSettings` ->
 * `NexusSettings` so cross-module callers do not need to know about the old
 * brand. A type-only re-export of the old name is kept for one cycle so
 * downstream files continue to compile while they migrate. Removed in
 * v1.1.0.
 */
export interface NexusSettings {
  ollamaUrl: string;
  modelName: string;
  maxTokens: number;
  temperature: number;
  topP: number;
  topK: number;
  requestTimeout: number;
  toolConfirmationMode: ToolConfirmationMode;
  maxAgentIterations: number;
  editMode: EditMode;
  thinkingMode: boolean;
  promptStyle: PromptStyle;
  systemPromptBudgetPercent: number;
  compactionKeepRecent: number;
  compactionToolResultsKeep: number;
  memoryEnabled: boolean;
  embeddingModel: string;
  memoryMaxEntries: number;
  memoryCorroborationThreshold: number;
  ollamaEmbeddingThreshold: number;
  heuristicEmbeddingThreshold: number;
  mcpEnabled: boolean;
  mcpServerMode: "stdio" | "off";
  mcpExposedTools: string[];
  verificationEnabled: boolean;
  verificationThreshold: number;
  subAgentMaxIterations: number;
  /** v2.17.0 T006: extra bare command names an explore sub-agent may run. */
  subAgentExploreReadOnlyCommands: string[];
  /** v2.17.0 T006: operator trust entries admitting MCP tools to explore sub-agents. */
  subAgentExploreTrustedMcpTools: string[];
  autoDetectGpu: boolean;
  gpuTierOverride: HardwareTierId | null;
  permissionOverrides: Record<string, number>;
  otlpEnabled: boolean;
  otlpEndpoint: string;
  otlpHeaders: string;
  secretPathDenyExtra: string[];
  egressDenyExtra: string[];
  terminalEnvScrub: boolean;
  terminalEnvScrubAllowlist: string[];
  operationLogEnabled: boolean;
  memoryAutoArchive: "off" | "weekly" | "monthly";
  contextLimitsPerModel: Record<
    string,
    { maxTokens?: number; minContextLimit?: number }
  >;
  compactionProtectedTools: string[];
  compactionErrorPurgeTurns: number;
  compactionProtectedFilePatterns: string[];
  compactExperimentalMessageMode: boolean;
  memoryHnswThreshold: number;
  auditWorkerEnabled: boolean;
  testgapsWorkerEnabled: boolean;
  curatorWorkerEnabled: boolean;
  /** v2.17.0 T048: `standard` or `pruned` index tier for workspace code ingest. */
  memoryStorageTier: string;
  /** v2.17.0 T049: on a same-name collision, run the Nexus-Hub command instead of your skill. */
  skillsPreferUpstream: boolean;
  /**
   * v2.17.0 T051 (DF-36): opt-in. A short, high-confidence command such as
   * "run the tests" runs directly (normal confirmation) without a model call;
   * a failure or refusal escalates to the agent. Off by default.
   */
  commandRouterEnabled: boolean;
  /** v2.17.0 T066: use the running desktop app's engine over its local control surface. Off by default. */
  desktopProxy: boolean;
  preToolCompression: boolean;
  passStateGating: boolean;
  passStateSubAgentCredit: boolean;
  hooksScanInjection: boolean;
  /** v1.16.0 Phase 4 (A6): register the `parse_document` tool. Default false. */
  parseDocumentEnabled: boolean;
  /** v1.16.0 Phase 4 (A6): store parsed-document text in memory. Default false. */
  parseDocumentMemoryIngestEnabled: boolean;
  /**
   * v1.18.0 Phase 6 (OI-A1): wrap `run_terminal` in an OS process sandbox.
   * Off by default (rollout). When off, or when the OS backend is missing,
   * execution stays on the pre-existing guardrails and the UI/logs state
   * "unconfined".
   */
  execSandbox: boolean;
  inboundClassifierEnabled: boolean;
  inboundClassifierDeepScan: boolean;
  /**
   * v1.19.1 Phase 2.5 -- named security-posture dial. Composes confirmation
   * frequency and inbound screening over the existing permission-tier floor.
   * Default `standard`. Unattended never auto-approves DANGEROUS tools.
   */
  securityPosture: "strict" | "standard" | "unattended";
  /** v1.19.1 Phase 2.4 -- last N human user messages EmergencyTrim must keep. */
  compactionUserMessageTail: number;
  swarmOrchestrationEnabled: boolean;
  panelRoutingEnabled: boolean;
  harnessSelectorEnabled: boolean;
  patientTierEnabled: boolean;
  patientTierTimeoutMs: number;
  /**
   * v1.19.2 -- RAM-budget expectation preset for the patient tier. Copy only:
   * changing this does not reconfigure the user-registered offload adapter.
   */
  patientTierRamPreset: "laptop" | "workstation" | "max";
  memorySnapshotMode: "frozen" | "live";
  /**
   * LLM backend selector. Known values are `ollama` | `lmstudio` | `auto`;
   * v1.6.0 Phase 5 (item A3) widens this to any string so a user-registered
   * local adapter (see `localAdapters`) is selectable by its manifest name.
   * An unknown / unregistered value falls back to the `auto` resolution in
   * `NexusCodingRuntime._resolveBackend`.
   */
  llmBackend: string;
  lmStudioBaseUrl: string;
  /**
   * v1.6.0 Phase 5 (item A3) -- raw, unvalidated local-runtime adapter
   * manifests from `nexus.llm.localAdapters`. Each entry is validated and
   * loopback-checked by the `LocalAdapterRegistry` at the composition root;
   * carried as `unknown[]` here because config is untrusted until validated.
   */
  localAdapters: unknown[];
  thinkingModePreset: "nothink" | "think" | "think-max";
  memoryScoringMethod: "rrf" | "weighted";
  memoryScoringDefault: "legacy" | "hybrid";
  memoryAnticipatoryCache: boolean;
  reflectWorkerEnabled: boolean;
  traceAutoEnable: boolean;
}

/**
 * Backwards-compat type alias for one cycle. Existing call sites that
 * imported `GemmaCodeSettings` keep working without churn while they migrate
 * to `NexusSettings`. Removed in v1.1.0 alongside the package-rename pass.
 */
export type GemmaCodeSettings = NexusSettings;

/**
 * Lazily-built shim instance. The factory is bound to
 * `vscode.workspace.getConfiguration` so tests can construct their own
 * `SettingsCompat` directly without going through this module.
 */
let _compat: SettingsCompat | null = null;
function getCompat(): SettingsCompat {
  if (!_compat) {
    _compat = new SettingsCompat((section) =>
      vscode.workspace.getConfiguration(section ?? undefined),
    );
  }
  return _compat;
}

/**
 * v2.17.0 T085 (DF-228): VS Code's user-level view of the shared `nexus.*`
 * settings, for syncing with the desktop's store. Only values the user set at
 * the user (global) level count: defaults never overwrite the shared store,
 * and workspace values stay with their workspace. Lives here because this is
 * the one module that reads VS Code configuration.
 */
export interface SettingsMirror {
  readonly keys: readonly string[];
  /** The user-level value, or undefined when the user never set it. */
  userValue(key: string): unknown;
  setUserValue(key: string, value: unknown): Thenable<void>;
  /** Called with the mirrored keys a user-level change touched. */
  onUserChange(listener: (keys: readonly string[]) => void): vscode.Disposable;
}

export function createNexusSettingsMirror(keys: readonly string[]): SettingsMirror {
  const mirrored = keys.filter((key) => key.startsWith("nexus."));
  return {
    keys: mirrored,
    userValue: (key) => vscode.workspace.getConfiguration().inspect(key)?.globalValue,
    setUserValue: (key, value) =>
      vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global),
    onUserChange: (listener) =>
      vscode.workspace.onDidChangeConfiguration((event) => {
        const touched = mirrored.filter((key) => event.affectsConfiguration(key));
        if (touched.length > 0) listener(touched);
      }),
  };
}

/**
 * Test-only hook used by unit tests that swap the global compat instance.
 */
export function _setSettingsCompatForTesting(
  compat: SettingsCompat | null,
): void {
  _compat = compat;
}

export function getSettings(): NexusSettings {
  const c = getCompat();
  const gpuTier = c.get<number | null>("nexus.gpuTierOverride", null);
  return {
    ollamaUrl: c.get<string>("nexus.llm.ollamaUrl", "http://localhost:11434"),
    // v2.4.6 Phase 4: activation and /model keep this on the owned agentic allowlist.
    modelName: c.get<string>("nexus.llm.modelName", "gemma4:e4b"),
    maxTokens: c.get<number>("nexus.llm.maxTokens", 131072),
    temperature: c.get<number>("nexus.llm.temperature", 1.0),
    topP: c.get<number>("nexus.llm.topP", 0.95),
    topK: c.get<number>("nexus.llm.topK", 64),
    requestTimeout: c.get<number>("nexus.llm.requestTimeout", 60000),
    toolConfirmationMode: c.get<ToolConfirmationMode>(
      "nexus.coding.toolConfirmationMode",
      "ask",
    ),
    maxAgentIterations: c.get<number>("nexus.coding.maxAgentIterations", 20),
    editMode: c.get<EditMode>("nexus.coding.editMode", "ask"),
    thinkingMode: c.get<boolean>("nexus.coding.thinkingMode", true),
    promptStyle: c.get<PromptStyle>("nexus.coding.promptStyle", "concise"),
    systemPromptBudgetPercent: c.get<number>(
      "nexus.coding.systemPromptBudgetPercent",
      10,
    ),
    compactionKeepRecent: c.get<number>(
      "nexus.coding.compactionKeepRecent",
      10,
    ),
    compactionToolResultsKeep: c.get<number>(
      "nexus.coding.compactionToolResultsKeep",
      8,
    ),
    memoryEnabled: c.get<boolean>("nexus.memory.enabled", true),
    embeddingModel: c.get<string>(
      "nexus.memory.embeddingModel",
      "embeddinggemma",
    ),
    memoryMaxEntries: c.get<number>("nexus.memory.maxEntries", 10000),
    memoryCorroborationThreshold: clamp(
      c.get<number>("nexus.memory.corroborationThreshold", 2),
      1,
      5,
    ),
    ollamaEmbeddingThreshold: clamp(
      c.get<number>("nexus.memory.ollamaEmbeddingThreshold", 0.85),
      0,
      1,
    ),
    heuristicEmbeddingThreshold: clamp(
      c.get<number>("nexus.memory.heuristicEmbeddingThreshold", 0.95),
      0,
      1,
    ),
    mcpEnabled: c.get<boolean>("nexus.mcp.enabled", false),
    mcpServerMode: c.get<"stdio" | "off">("nexus.mcp.serverMode", "off"),
    mcpExposedTools: c.get<string[]>("nexus.mcp.exposedTools", [
      "read_file",
      "list_directory",
      "grep_codebase",
    ]),
    verificationEnabled: c.get<boolean>(
      "nexus.coding.verificationEnabled",
      true,
    ),
    verificationThreshold: c.get<number>(
      "nexus.coding.verificationThreshold",
      3,
    ),
    subAgentMaxIterations: c.get<number>(
      "nexus.coding.subAgentMaxIterations",
      10,
    ),
    subAgentExploreReadOnlyCommands: c.get<string[]>("nexus.coding.subAgentExploreReadOnlyCommands", []),
    subAgentExploreTrustedMcpTools: c.get<string[]>("nexus.coding.subAgentExploreTrustedMcpTools", []),
    autoDetectGpu: c.get<boolean>("nexus.autoDetectGpu", true),
    gpuTierOverride:
      gpuTier === 1 || gpuTier === 2 || gpuTier === 3
        ? (gpuTier as HardwareTierId)
        : null,
    permissionOverrides: c.get<Record<string, number>>(
      "nexus.coding.permissionOverrides",
      {},
    ),
    otlpEnabled: c.get<boolean>("nexus.otlp.enabled", false),
    otlpEndpoint: c.get<string>(
      "nexus.otlp.endpoint",
      "http://localhost:4318/v1/traces",
    ),
    otlpHeaders: c.get<string>("nexus.otlp.headers", ""),
    secretPathDenyExtra: c.get<string[]>("nexus.secretPathDenyExtra", []),
    egressDenyExtra: c.get<string[]>("nexus.coding.egressDenyExtra", []),
    terminalEnvScrub: c.get<boolean>("nexus.coding.terminalEnvScrub", true),
    terminalEnvScrubAllowlist: c.get<string[]>(
      "nexus.coding.terminalEnvScrubAllowlist",
      [],
    ),
    operationLogEnabled: c.get<boolean>("nexus.operationLog.enabled", false),
    memoryAutoArchive: (() => {
      const raw = c.get<string>("nexus.memory.autoArchive", "off");
      return raw === "weekly" || raw === "monthly" ? raw : "off";
    })(),
    contextLimitsPerModel: c.get<
      Record<string, { maxTokens?: number; minContextLimit?: number }>
    >("nexus.coding.contextLimitsPerModel", {}),
    compactionProtectedTools: c.get<string[]>(
      "nexus.coding.compactionProtectedTools",
      [
        "compress_range",
        "compress_message",
        "verify",
        "research",
        "memory",
        "write_file",
        "edit_file",
        "create_file",
        "delete_file",
      ],
    ),
    compactionErrorPurgeTurns: clamp(
      c.get<number>("nexus.coding.compactionErrorPurgeTurns", 4),
      1,
      50,
    ),
    compactionProtectedFilePatterns: c.get<string[]>(
      "nexus.coding.compactionProtectedFilePatterns",
      [],
    ),
    compactExperimentalMessageMode: c.get<boolean>(
      "nexus.coding.compactExperimentalMessageMode",
      false,
    ),
    memoryHnswThreshold: clamp(
      c.get<number>("nexus.memory.hnswThreshold", 1000),
      0,
      1_000_000,
    ),
    auditWorkerEnabled: c.get<boolean>("nexus.workers.audit.enabled", false),
    testgapsWorkerEnabled: c.get<boolean>(
      "nexus.workers.testgaps.enabled",
      false,
    ),
    // v2.17.0 T044 (DF-163): read the key the extension declares
    // (`nexus.curator.enabled`, default true). The old undeclared key
    // `nexus.workers.curator.enabled` defaulted to false, so the declared
    // toggle had no effect and the curator never ran.
    curatorWorkerEnabled: c.get<boolean>("nexus.curator.enabled", true),
    memoryStorageTier: c.get<string>("nexus.memory.storageTier", "standard"),
    skillsPreferUpstream: c.get<boolean>("nexus.skills.preferUpstream", false),
    commandRouterEnabled: c.get<boolean>("nexus.coding.commandRouter.enabled", false),
    desktopProxy: c.get<boolean>("nexus.coding.desktopProxy", false),
    preToolCompression: c.get<boolean>("nexus.coding.preToolCompression", true),
    passStateGating: c.get<boolean>("nexus.coding.passStateGating", true),
    passStateSubAgentCredit: c.get<boolean>(
      "nexus.coding.passStateGating.subAgentCredit",
      true,
    ),
    hooksScanInjection: c.get<boolean>("nexus.hooks.scanInjection", true),
    parseDocumentEnabled: c.get<boolean>(
      "nexus.coding.parseDocument.enabled",
      false,
    ),
    parseDocumentMemoryIngestEnabled: c.get<boolean>(
      "nexus.coding.parseDocument.memoryIngest.enabled",
      false,
    ),
    inboundClassifierEnabled: c.get<boolean>(
      "nexus.coding.inboundClassifier.enabled",
      true,
    ),
    execSandbox: c.get<boolean>("nexus.coding.execSandbox", false),
    inboundClassifierDeepScan: c.get<boolean>(
      "nexus.coding.inboundClassifier.deepScan",
      false,
    ),
    securityPosture: (() => {
      const raw = c.get<string>("nexus.coding.securityPosture", "standard");
      return raw === "strict" || raw === "unattended" ? raw : "standard";
    })(),
    compactionUserMessageTail: clamp(
      c.get<number>("nexus.coding.compactionUserMessageTail", 3),
      1,
      20,
    ),
    swarmOrchestrationEnabled: c.get<boolean>(
      "nexus.coding.swarmOrchestration.enabled",
      false,
    ),
    panelRoutingEnabled: c.get<boolean>("nexus.llm.panelRouting", false),
    harnessSelectorEnabled: c.get<boolean>(
      "nexus.coding.harnessSelector.enabled",
      false,
    ),
    patientTierEnabled: c.get<boolean>("nexus.llm.patientTier.enabled", false),
    patientTierTimeoutMs: c.get<number>(
      "nexus.llm.patientTier.timeoutMs",
      3_600_000,
    ),
    patientTierRamPreset: (() => {
      const raw = c.get<string>("nexus.llm.patientTier.ramPreset", "laptop");
      return raw === "workstation" || raw === "max" ? raw : "laptop";
    })(),
    memorySnapshotMode: (() => {
      const raw = c.get<string>("nexus.memory.snapshotMode", "frozen");
      return raw === "live" ? "live" : "frozen";
    })(),
    llmBackend: (() => {
      const raw = c.get<string>("nexus.llm.backend", "ollama");
      return typeof raw === "string" && raw.trim().length > 0
        ? raw.trim()
        : "ollama";
    })(),
    lmStudioBaseUrl: c.get<string>(
      "nexus.llm.lmstudio.baseUrl",
      "http://127.0.0.1:1234",
    ),
    localAdapters: c.get<unknown[]>("nexus.llm.localAdapters", []),
    thinkingModePreset: (() => {
      const raw = c.get<string>("nexus.coding.thinkingModePreset", "nothink");
      return raw === "think" || raw === "think-max" ? raw : "nothink";
    })(),
    memoryScoringMethod: (() => {
      const raw = c.get<string>("nexus.memory.scoringMethod", "rrf");
      return raw === "weighted" ? "weighted" : "rrf";
    })(),
    memoryScoringDefault: (() => {
      const raw = c.get<string>("nexus.memory.scoringDefault", "hybrid");
      return raw === "legacy" ? "legacy" : "hybrid";
    })(),
    memoryAnticipatoryCache: c.get<boolean>(
      "nexus.memory.anticipatoryCache",
      false,
    ),
    reflectWorkerEnabled: c.get<boolean>("nexus.workers.reflect.enabled", true),
    traceAutoEnable: c.get<boolean>("nexus.trace.autoEnable", false),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * v1.0.0 Phase 2.1: notify when EITHER namespace changes. During the one-
 * cycle compat window we listen to both `nexus` (canonical) and `gemma-code`
 * (legacy) so users in the middle of migrating their `settings.json` keep
 * getting the same reactive behaviour.
 */
export function onSettingsChange(
  callback: (settings: NexusSettings) => void,
): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration("nexus") ||
      event.affectsConfiguration("gemma-code")
    ) {
      callback(getSettings());
    }
  });
}
