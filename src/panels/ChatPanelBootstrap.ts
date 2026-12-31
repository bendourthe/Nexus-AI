import * as fs from "fs";
import type { ModelPinRegistry } from "../../core/registry/ModelPinRegistry.js";
import * as path from "path";
import * as vscode from "vscode";
import { createHookBus } from "../../core/lifecycle/HookBus.js";
import { attachSessionReflectionHook } from "../../core/lifecycle/SessionReflectionHook.js";
import { attachPreCompactWipHook } from "../../core/lifecycle/PreCompactHook.js";
import * as os from "os";
import { ScopedSkillCatalog } from "../../core/skills/ScopedSkillCatalog.js";
import { SkillsReloader } from "../../core/skills/SkillsReloader.js";
import { registerCuratorIdleTask, stopCuratorIdleTask } from "../../modules/coding/agents/curatorIdleTask.js";
import { catalogRoot, hubLayoutDir } from "../../core/storage/paths.js";
import { readHubVersionManifest, resolveHubLayout } from "../../core/storage/hubVersionManifest.js";
import { resolveLanguageRules } from "../../modules/coding/chat/LanguageRuleBuilder.js";
import { createCredentialVault } from "../../core/security/CredentialVault.js";
import type { PathScopedSkillSource } from "../../modules/coding/tools/AgentLoop.js";
import { ConversationManager } from "../../modules/coding/chat/ConversationManager.js";
import type { ContextCompactor } from "../../modules/coding/chat/ContextCompactor.js";
import { CompressionState } from "../../modules/coding/chat/state/CompressionState.js";
import type { StreamingPipeline } from "../../modules/coding/chat/StreamingPipeline.js";
import { PlanMode } from "../../modules/coding/chat/PlanMode.js";
import { PromptBuilder } from "../../modules/coding/chat/PromptBuilder.js";
import { CommandRouter } from "../../modules/coding/commands/CommandRouter.js";
import {
  defaultHarnessSelector,
  HarnessSessionOverride,
} from "../../modules/coding/orchestration/HarnessSelector.js";
import { HubCommandCatalogLoader } from "../../modules/coding/commands/HubCommandCatalogLoader.js";
import { SkillLoader } from "../../modules/coding/skills/SkillLoader.js";
import { SkillMetrics } from "../../modules/coding/skills/SkillMetrics.js";
import { CurationLoop, makeStaticInputs } from "../../modules/coding/skills/CurationLoop.js";
import { McpManager } from "../../modules/coding/mcp/McpManager.js";
import { McpServer } from "../../modules/coding/mcp/McpServer.js";
import {
  ChatController,
  buildOllamaTuning,
} from "./ChatController.js";
import { ChatStatusReporter } from "./ChatStatusReporter.js";
import { ChatMessageRouter } from "./ChatMessageRouter.js";
import { ToolActivationContext } from "./ToolActivationContext.js";
import {
  initStore,
  initToolOutputCache,
  initWebResponseCache,
  initOperationLog,
  buildMemorySubsystem,
  buildMemoryFiles,
} from "./ChatPanelInit.js";
import type { ChatHistoryStore } from "../../modules/coding/storage/ChatHistoryStore.js";
import type { MemoryStore } from "../../modules/coding/storage/MemoryStore.js";
import type { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem.js";
import type { MemoryFiles } from "../../modules/coding/storage/MemoryFiles.js";
import { MemorySnapshot } from "../../modules/coding/storage/MemorySnapshot.js";
import { PlanArchive } from "../../modules/coding/storage/PlanArchive.js";
import type { ToolOutputCache } from "../../modules/coding/storage/ToolOutputCache.js";
import type { WebResponseCache } from "../../modules/coding/tools/handlers/webCache.js";
import type { OperationLog } from "../../modules/coding/observability/OperationLog.js";
import type { WorkingMemory } from "../../modules/coding/storage/WorkingMemory.js";
import type { EpisodicMemory } from "../../modules/coding/storage/EpisodicMemory.js";
import type { GraphMemory } from "../../modules/coding/storage/GraphMemory.js";
import type { MemoryConsolidator } from "../../modules/coding/storage/MemoryConsolidator.js";
import type { UnifiedMemoryRetriever } from "../../modules/coding/storage/UnifiedMemoryRetriever.js";
import type { GemmaCodeSettings } from "../../modules/coding/config/settings.js";
import { TOOL_CATALOG } from "../../modules/coding/tools/ToolCatalog.js";
import type { DynamicToolMetadata } from "../../modules/coding/tools/ToolCatalog.js";
import type { HardwareTierConfig } from "../../modules/coding/config/HardwareTier.types.js";
import { getTierConfig } from "../../modules/coding/config/HardwareTier.js";
import { GitSafetyNet } from "../../modules/coding/guardrails/GitSafetyNet.js";
import type { Orchestrator } from "../../modules/coding/orchestration/Orchestrator.js";
import { buildPanelRouter } from "./buildPanelRouter.js";
import type { PanelRouter } from "../../modules/coding/llm/PanelRouter.js";
import type { SubAgentManager } from "../../modules/coding/agents/SubAgentManager.js";
import { WorktreeManager } from "../../modules/coding/agents/WorktreeManager.js";
import { HubAgentPersonaLoader } from "../../modules/coding/agents/HubAgentPersonaLoader.js";
import type { AgentLoop } from "../../modules/coding/tools/AgentLoop.js";
import { ConfirmationGate } from "../../modules/coding/tools/ConfirmationGate.js";
import { defaultPermissionOptions } from "./webview/render/permissionPrompt.js";
import type { ToolRegistry } from "../../modules/coding/tools/ToolRegistry.js";
import { buildToolRegistry } from "../../modules/coding/tools/ToolRegistryBuilder.js";
import { buildParseDocumentDeps } from "../../modules/coding/tools/parseDocumentWiring.js";
import { TodoState } from "../../modules/coding/tools/handlers/todos.js";
import { renderMarkdown } from "../../modules/coding/utils/MarkdownRenderer.js";
import { getLogger } from "../../modules/coding/utils/logger.js";
import type { NexusCodingRuntime } from "../../modules/coding/runtime/NexusCodingRuntime.js";
import type { EditMode } from "../../modules/coding/tools/types.js";
import type {
  WebviewToExtensionMessage,
  ExtensionToWebviewMessage,
} from "./messages.js";

/**
 * Late-binding hooks the panel exposes to the bootstrap so the helper graphs
 * see live mutable state (settings cache, mcp tools, edit mode, ollama
 * reachability, hardware tier). Extracted as part of v0.7.0 Phase 0
 * sub-task 0.4 so {@link NexusCodingPanel} no longer carries the wiring
 * graph as constructor body.
 */
export interface ChatPanelHooks {
  getSettings(): GemmaCodeSettings;
  invalidateSettingsCache(): void;
  getMcpTools(): DynamicToolMetadata[];
  setMcpTools(tools: DynamicToolMetadata[]): void;
  getCurrentEditMode(): EditMode;
  setCurrentEditMode(mode: EditMode): void;
  getOllamaReachable(): boolean;
  getTierConfig(): HardwareTierConfig | undefined;
  getOutputChannel(): vscode.OutputChannel;
  postRaw(msg: ExtensionToWebviewMessage): void;
  handleWebviewMessage(msg: WebviewToExtensionMessage): Promise<void>;
}

export interface ChatPanelBootstrapInput {
  readonly extensionUri: vscode.Uri;
  readonly runtime: NexusCodingRuntime;
  readonly globalStorageUri?: vscode.Uri;
  readonly workspaceState?: vscode.Memento;
  readonly hooks: ChatPanelHooks;
  readonly hostPostMessage: (msg: ExtensionToWebviewMessage) => void;
  /**
   * v2.17.0 T051 (DF-174): the extension's pin registry. Every inference is
   * sent its keep-alive (-1 for a pinned model) and records the load.
   */
  readonly modelPins?: ModelPinRegistry;
  /**
   * v2.17.0 T132 (OWNER-EXT-1): services shared by every chat tab in this
   * window. Absent, this engine creates them and owns their disposal.
   */
  readonly shared?: SharedChatServices;
}

/**
 * v2.17.0 T132 (OWNER-EXT-1): the window-wide half of the chat graph. One set
 * of SQLite handles, caches, memory, skill watchers and the stdio MCP server
 * serves every chat tab; each tab builds only its own session engine on top.
 */
export interface SharedChatServices {
  readonly store: ChatHistoryStore | null;
  readonly toolOutputCache: ToolOutputCache | null;
  readonly webResponseCache: WebResponseCache | null;
  readonly operationLog: OperationLog | null;
  readonly memorySubsystem: MemorySubsystem;
  readonly memoryFiles: MemoryFiles | null;
  readonly catalogDir: string;
  readonly skillLoader: SkillLoader;
  readonly scopedCatalog: ScopedSkillCatalog;
  readonly scopedSkillsReloader: SkillsReloader;
  readonly skillMetrics: SkillMetrics;
  readonly curationLoop: CurationLoop;
  readonly hubCommandLoader: HubCommandCatalogLoader;
  /** Started by the first engine when stdio mode is selected; one per window. */
  mcpServer: McpServer | null;
  dispose(): void;
}

export function createSharedChatServices(input: {
  readonly extensionUri: vscode.Uri;
  readonly runtime: NexusCodingRuntime;
  readonly globalStorageUri?: vscode.Uri;
  readonly settings: GemmaCodeSettings;
}): SharedChatServices {
  const { settings } = input;
  const store = initStore(input.globalStorageUri);
  const toolOutputCache = initToolOutputCache(settings);
  const webResponseCache = initWebResponseCache();
  const operationLog = initOperationLog(settings);
  const memorySubsystem = buildMemorySubsystem(settings, input.runtime.getOllamaClient(), toolOutputCache, input.globalStorageUri);
  // v0.7.0 Phase 2: file-backed memory (Instructions/Memory/Context) under ~/.nexus/memory/<workspace-id>/.
  const memoryFiles = buildMemoryFiles(settings);
  const catalogDir = path.join(input.extensionUri.fsPath ?? "", "modules", "coding", "skills", "catalog");
  const skillLoader = new SkillLoader(catalogDir);
  skillLoader.load();
  skillLoader.watch();
  // v2.17.0 T045 (DF-249/DF-195): the bundled, user and synced Hub roots, each its own namespace,
  // reloaded by the ACTIVE-pointer watcher after a sync-apply.
  const scopedCatalog = new ScopedSkillCatalog([
    { source: "builtin", dir: catalogDir },
    { source: "user", dir: path.join(os.homedir(), ".nexus", "skills") },
    { source: "nexus-hub", dir: path.join(catalogRoot(), "skills") },
  ]);
  const scopedSkillsReloader = new SkillsReloader({
    catalogRoot: catalogRoot(),
    catalog: scopedCatalog,
    onError: (err) => getLogger().warn("[SkillsReloader] reload failed; keeping the previous set:", err),
  });
  scopedSkillsReloader.start();
  // v0.8.0 Phase 5 sub-task 5.1: per-skill rolling 30-day metrics.
  const skillMetrics = new SkillMetrics(undefined, input.runtime.tracer);
  // v0.8.0 Phase 5 sub-task 5.2: dual-loop curator over the bundled catalog.
  const curationLoop = new CurationLoop(
    skillMetrics,
    makeStaticInputs({
      skills: skillLoader.listSkills().map((s) => s.name),
      resolveSkillSkillMdPath: (name) => path.join(catalogDir, name, "SKILL.md"),
    }),
    undefined,
    settings.curatorWorkerEnabled,
  );
  // v1.5.0 Phase 7 (HUB.P3.CMD): the Nexus-Hub command catalog; inert when not synced.
  const hubCommandLoader = (() => {
    const root = catalogRoot();
    const commandsDir = hubLayoutDir(root, "commands", resolveHubLayout(root));
    return new HubCommandCatalogLoader(fs.existsSync(commandsDir) ? commandsDir : null);
  })();
  const shared: SharedChatServices = {
    store,
    toolOutputCache,
    webResponseCache,
    operationLog,
    memorySubsystem,
    memoryFiles,
    catalogDir,
    skillLoader,
    scopedCatalog,
    scopedSkillsReloader,
    skillMetrics,
    curationLoop,
    hubCommandLoader,
    mcpServer: null,
    dispose() {
      skillLoader.stopWatching();
      scopedSkillsReloader.stop();
      stopCuratorIdleTask();
      store?.close();
      // MemoryStore, EpisodicMemory and GraphMemory share one Database owned by MemorySubsystem.
      memorySubsystem.close();
      toolOutputCache?.close();
      webResponseCache?.close();
      operationLog?.close();
      void shared.mcpServer?.stop();
      shared.mcpServer = null;
    },
  };
  return shared;
}

export interface BootstrappedPanel {
  readonly settings: GemmaCodeSettings;
  readonly store: ChatHistoryStore | null;
  readonly toolOutputCache: ToolOutputCache | null;
  readonly webResponseCache: WebResponseCache | null;
  readonly operationLog: OperationLog | null;
  readonly memorySubsystem: MemorySubsystem;
  readonly memoryStore: MemoryStore | null;
  readonly workingMemory: WorkingMemory | null;
  readonly episodicMemory: EpisodicMemory | null;
  readonly graphMemory: GraphMemory | null;
  readonly unifiedRetriever: UnifiedMemoryRetriever | null;
  readonly memoryConsolidator: MemoryConsolidator | null;
  readonly memoryFiles: MemoryFiles | null;
  readonly planMode: PlanMode;
  readonly planArchive: PlanArchive;
  readonly promptBuilder: PromptBuilder;
  readonly toolActivation: ToolActivationContext;
  readonly manager: ConversationManager;
  readonly confirmationGate: ConfirmationGate;
  readonly registry: ToolRegistry;
  readonly compactor: ContextCompactor;
  readonly subAgentManager: SubAgentManager;
  readonly gitSafetyNet: GitSafetyNet | null;
  readonly orchestrator: Orchestrator;
  readonly agentLoop: AgentLoop;
  readonly pipeline: StreamingPipeline;
  readonly skillLoader: SkillLoader;
  /** v2.17.0 T045: ACTIVE-pointer watcher for path-scoped skills; stopped with the panel. */
  readonly scopedSkillsReloader: SkillsReloader;
  /** v2.17.0 T044: reflection and pre-compact hook subscriptions, disposed with the panel. */
  readonly lifecycleHooks: readonly { dispose(): void }[];
  readonly skillMetrics: SkillMetrics;
  readonly curationLoop: CurationLoop;
  readonly commandRouter: CommandRouter;
  readonly statusReporter: ChatStatusReporter;
  readonly controller: ChatController;
  readonly messageRouter: ChatMessageRouter;
  readonly mcpManager: McpManager | null;
  readonly mcpServer: McpServer | null;
  /**
   * v1.6.0 adoption-openrouter-fusion Phase 5 (OF011) -- the opt-in budget-panel
   * router, or `null` when `nexus.llm.panelRouting` is off (the default) or
   * construction failed. `null` keeps the chat turn byte-identical.
   */
  readonly panelRouter: PanelRouter | null;
  /** v2.17.0 T132: the window-wide services this engine runs on. */
  readonly shared: SharedChatServices;
  /** True when this engine created `shared` and must dispose it. */
  readonly ownsShared: boolean;
}

/**
 * Build the entire chat-panel construction graph. The panel owns lifecycle
 * (resolveWebviewView, dispose, settings change subscription) and exposes
 * mutable state via {@link ChatPanelHooks}; everything else lives in
 * helper modules ({@link ChatStatusReporter}, {@link ChatMessageRouter},
 * {@link ToolActivationContext}, {@link ChatPanelInit}, the static
 * factories on {@link ChatController}).
 */
export function bootstrapChatPanel(input: ChatPanelBootstrapInput): BootstrappedPanel {
  const { extensionUri, runtime, globalStorageUri, workspaceState, hooks } = input;
  const settings = hooks.getSettings();

  // v2.17.0 T132: window-wide services come from the first tab; later tabs reuse them.
  const shared = input.shared ?? createSharedChatServices({ extensionUri, runtime, globalStorageUri, settings });
  const { store, toolOutputCache, webResponseCache, operationLog, memorySubsystem, memoryFiles } = shared;

  const client = runtime.getOllamaClient();

  // v0.8.0 Phase 2 (item A1): capture an immutable snapshot of the three
  // memory files at session start. `frozen` mode (default) keeps the
  // rendered prompt byte-stable for the lifetime of the session so the
  // LLM prefix cache survives mid-session writes; `live` mode preserves
  // the v0.7.0 behaviour of re-reading on every build.
  const memorySnapshot = memoryFiles
    ? MemorySnapshot.captureAtSessionStart(
        memoryFiles.workspaceId,
        memoryFiles,
        settings.memorySnapshotMode,
      )
    : null;

  const planMode = new PlanMode();
  const promptBuilder = new PromptBuilder(memoryFiles, memorySnapshot);

  // v0.8.0 Phase 3.2 (item A8): persistent plan-version archive. Reuses the
  // memory-file workspace id so the archive sits under
  // `~/.nexus/plans/<workspace>/` next to the memory files. Falling back
  // to `default` when no workspace is loaded preserves the local-only path.
  const planArchive = new PlanArchive({
    workspaceId: memoryFiles?.workspaceId,
  });

  // The ToolActivation reads late-binding state via callbacks so prompt
  // rebuilds reflect the latest mcpTools, settings, ollama reachability and
  // tier config without a full panel reconstruction.
  let registry: ToolRegistry | null = null;
  // v1.5.0 Phase 7 (HUB.P3.RULES): resolve the workspace's Hub language rules
  // from the synced catalog (`~/.nexus-ai/catalog/rules`), memoized by (catalog
  // version, workspace) so the filesystem read happens once per change rather
  // than per prompt rebuild. Inert by default: with no synced catalog the rules
  // dir does not exist, so this returns undefined and no rules section is added.
  let cachedLanguageRules: { key: string; value: string | undefined } | null = null;
  const resolveHubLanguageRules = (): string | undefined => {
    try {
      const root = catalogRoot();
      const version = readHubVersionManifest(root)?.version ?? "";
      const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
      const key = `${version}::${workspacePath}`;
      if (cachedLanguageRules && cachedLanguageRules.key === key) {
        return cachedLanguageRules.value;
      }
      let value: string | undefined;
      const rulesRoot = hubLayoutDir(root, "rules", resolveHubLayout(root));
      if (fs.existsSync(rulesRoot)) {
        value =
          resolveLanguageRules({
            workspacePath: workspacePath || undefined,
            rulesRoot,
          }) ?? undefined;
      }
      cachedLanguageRules = { key, value };
      return value;
    } catch {
      return undefined;
    }
  };
  const harnessSession = new HarnessSessionOverride();
  const toolActivation = new ToolActivationContext({
    planMode,
    getSettings: () => hooks.getSettings(),
    getRegistry: () => registry,
    getMcpTools: () => hooks.getMcpTools(),
    getOllamaReachable: () => hooks.getOllamaReachable(),
    getTierConfig: () => hooks.getTierConfig(),
    getWorkingMemory: () => memorySubsystem.workingMemory,
    getUnifiedRetriever: () => memorySubsystem.unifiedRetriever,
    getLanguageRules: resolveHubLanguageRules,
    getHarnessSelector: () => defaultHarnessSelector,
    getHarnessSession: () => harnessSession,
  });

  const initialPrompt = promptBuilder.buildSync(toolActivation.buildPromptContext());
  const manager = new ConversationManager(initialPrompt, store ?? undefined);

  const postWithRender = (msg: ExtensionToWebviewMessage): void => {
    if (msg.type === "messageComplete" && !msg.renderedHtml) {
      const history = manager.getHistory();
      const found = history.find((m) => m.id === msg.messageId);
      input.hostPostMessage({
        ...msg,
        renderedHtml: found ? renderMarkdown(found.content) : "",
      });
      return;
    }
    input.hostPostMessage(msg);
  };

  const confirmationGate = new ConfirmationGate(postWithRender, defaultPermissionOptions);

  // v0.7.0 Phase 3: per-session CompressionState owns block IDs and runs.
  const compressionState = new CompressionState();

  // v0.7.0 Phase 4.4 / v0.8.0 Phase 0.5 (closes 10.O.3): per-session TodoState
  // holds the latest published todo list; the `update_todos` tool reads it and
  // the completion-report renderer (Phase 4.7) consumes the latest snapshot.
  const todoState = new TodoState();

  // v1.4.0 Phase 8 (gap 5.3.P2.R) + v2.17.0 T006 (WN-24): the operator
  // `.nexus/permissions.deny` of every open workspace folder is re-read on each
  // tool call, so edits and folder changes apply at once. A missing file allows;
  // an unreadable or malformed file denies the call.
  const permissionsDenyRoots = (): readonly string[] =>
    (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);

  registry = buildToolRegistry({
    gate: confirmationGate,
    editMode: settings.editMode,
    secretPathDenyExtra: settings.secretPathDenyExtra,
    permissionOverrides: settings.permissionOverrides,
    toolOutputCache,
    webResponseCache,
    permissionsDenyRoots,
    // v2.17.0 T007: browser sessions are isolated per workspace project.
    browserProjectId: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "vscode-no-workspace",
    compress: {
      deps: {
        conversation: manager,
        state: compressionState,
        protectedTools: settings.compactionProtectedTools,
        protectUserMessages: false,
      },
      experimentalMessageMode: settings.compactExperimentalMessageMode,
    },
    todos: {
      state: todoState,
      post: input.hostPostMessage,
    },
    parseDocument: buildParseDocumentDeps({
      parseDocumentEnabled: settings.parseDocumentEnabled === true,
      parseDocumentMemoryIngestEnabled: settings.parseDocumentMemoryIngestEnabled === true,
      memoryStore: memorySubsystem.memoryStore,
      sessionId: () => manager.sessionId,
      configuredContextTokens: () => runtime.settings.maxTokens,
    }),
  });

  const ollamaOptions = buildOllamaTuning(settings);
  const ollamaTools = toolActivation.buildOllamaTools();

  const compactor = ChatController.buildContextCompactor({
    manager,
    client,
    settings,
    ollamaOptions,
    memoryStore: memorySubsystem.memoryStore,
    memoryConsolidator: memorySubsystem.memoryConsolidator,
    tracer: runtime.tracer,
    getSettings: () => runtime.settings,
  });

  const subAgentManager = ChatController.buildSubAgentManager({
    client,
    promptBuilder,
    memoryStore: memorySubsystem.memoryStore,
    ollamaOptions,
    modelName: settings.modelName,
    tracer: runtime.tracer,
  });

  const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const gitSafetyNet = workspacePath ? new GitSafetyNet(workspacePath) : null;

  // v1.5.0 Phase 4 (T010, closes v1.4.0 T018.P3.A): live-wire worktree isolation
  // into the sub-agent dispatch path. With this set, a sub-agent dispatched with
  // `isolate: true` (the DAGExecutor sets it for write-capable swarm nodes) runs
  // its file-mutating tool calls in a dedicated detached git worktree. Degrades
  // gracefully to the shared workspace when the workspace is not a git repo.
  if (workspacePath) {
    subAgentManager.setWorktreeManager(new WorktreeManager(workspacePath));
  }

  // v2.17.0 T006 (DF-247, WN-24): child registries enforce the same operator
  // deny files as the parent, and explore children read the operator's
  // read-only command and trusted MCP settings live on every dispatch.
  subAgentManager.setPermissionsDenyRoots(permissionsDenyRoots);
  subAgentManager.setExploreConfig(() => ({
    readOnlyCommands: runtime.settings.subAgentExploreReadOnlyCommands,
    trustedMcpTools: runtime.settings.subAgentExploreTrustedMcpTools,
  }));

  // v1.5.0 Phase 7 (HUB.P3.AGENT): expose the Nexus-Hub agent personas from the
  // synced catalog so a sub-agent can be dispatched with a persona name. Inert
  // when the catalog is not synced (the agents dir simply does not exist).
  {
    const root = catalogRoot();
    const agentsDir = hubLayoutDir(root, "agents", resolveHubLayout(root));
    subAgentManager.setPersonaLoader(
      new HubAgentPersonaLoader(fs.existsSync(agentsDir) ? agentsDir : null),
    );
  }

  const initialTier = getTierConfig(settings.gpuTierOverride ?? 2);

  const orchestrator = ChatController.buildOrchestrator({
    client,
    modelName: settings.modelName,
    ollamaOptions,
    subAgentManager,
    hardwareTier: initialTier,
    memoryStore: memorySubsystem.memoryStore,
    postMessage: input.hostPostMessage,
    // v1.5.0 Phase 4 (item 36, T011): opt-in planner/critic/worker swarm.
    swarmEnabled: settings.swarmOrchestrationEnabled,
    // v1.6.0 Phase 4 (A2): share the runtime tracer so planner/worker/critic
    // sub-runs nest in one trace in the dashboard + A4 export.
    tracer: runtime.tracer,
  });

  const { catalogDir, skillLoader } = shared;

  // v1.6.0 adoption-openrouter-fusion Phase 5 (OF011): live-wire the opt-in
  // budget-panel router into the chat-turn path via the extracted, unit-tested
  // `buildPanelRouter` factory. OPT-IN / DEFAULT-OFF: when `nexus.llm.panelRouting`
  // is off (the default) the factory returns a null router, so the chat turn is
  // byte-identical to the pre-OF011 path; any construction failure also returns a
  // null router (fail-safe), so panel routing degrading never breaks chat startup.
  const { router: panelRouter, panelSpecProvider } = buildPanelRouter({
    enabled: settings.panelRoutingEnabled,
    getClient: () => runtime.getOllamaClient(),
    modelName: settings.modelName,
    ollamaOptions,
    catalogDir,
  });

  // v1.4.0 Phase 8 (gap 5.4.P3.T): a single in-process lifecycle bus per
  // session. The reflection hook subscribes here; AgentLoop emits
  // `lifecycle.session.reflection` at session end (see AgentLoop._emitSessionStop),
  // so the hook drafts <nexusHome>/reflections/<sessionId>.md for human review.
  const hookBus = createHookBus();
  // v2.17.0 T044 (DF-251): keep the disposables so the panel detaches both
  // hooks when it closes (they were discarded, leaking a listener per panel).
  const lifecycleHooks = [attachSessionReflectionHook(hookBus)];

  // v1.5.0 Phase 4 (T013, closes v1.4.0 T016.P3.A): now that a session HookBus
  // exists, attach the A8 PreCompact WIP hook alongside the reflection hook and
  // wire the same bus into the ContextCompactor, which emits
  // `lifecycle.context.preCompact` at the real compaction boundary. The hook
  // then detects uncommitted edits, persists a restorable checkpoint, and warns
  // (non-blocking) before the compaction buries in-flight work. The git probe is
  // rooted at the workspace so it sees the right working tree.
  lifecycleHooks.push(attachPreCompactWipHook(hookBus, workspacePath ? { cwd: workspacePath } : {}));
  compactor.setHookBus(hookBus);

  // v1.4.0 Phase 8 (gap 5.2.P3.Q): a path-scoped skill source backed by the
  // SkillLoader. AgentLoop calls reevaluatePathScope at the start of each run
  // (via activeEditPathProvider) so path-scoped skills activate / deactivate as
  // the editing focus changes. Skills with no `pathScope` frontmatter stay
  // global. Provenance is reported as `user` (the loader's user/catalog dirs).
  // v2.17.0 T045 (DF-249/DF-195): the same core catalog the desktop sidecar
  // uses, over the bundled, user and synced Hub roots (each its own
  // namespace), reloaded by the ACTIVE-pointer watcher after a sync-apply.
  // AgentLoop re-selects before every request and places the active bodies
  // in that request's system message.
  const { scopedCatalog, scopedSkillsReloader } = shared;
  const skillCatalog: PathScopedSkillSource = {
    reevaluatePathScope(currentPath) {
      return scopedCatalog
        .select(currentPath)
        .ids.map((id) => ({ id, provenance: { source: id.split("/")[0] as "builtin" | "user" | "nexus-hub" } }));
    },
    scopedText(currentPath) {
      return scopedCatalog.select(currentPath).text;
    },
  };
  const activeEditPathProvider = (): string | null => {
    const editorPath = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!editorPath || !workspacePath) return null;
    const rel = path.relative(workspacePath, editorPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.replace(/\\/g, "/");
  };

  // v2.17.0 T051 (DF-174): one resolver for the agent loop (the real
  // inference path) and the pipeline; each request records the model's load
  // so the Memory panel's Models tab lists it.
  const modelPins = input.modelPins;
  const resolveKeepAlive = modelPins
    ? (model: string): number | string => {
        modelPins.recordLoad(model);
        return modelPins.keepAliveFor(model);
      }
    : undefined;
  const agentLoop = ChatController.buildAgentLoop({
    client,
    manager,
    registry,
    modelName: settings.modelName,
    maxIterations: initialTier.maxAgentIterations,
    compactor,
    ollamaOptions,
    ollamaTools,
    subAgentManager,
    settings,
    workingMemory: memorySubsystem.workingMemory,
    episodicMemory: memorySubsystem.episodicMemory,
    gitSafetyNet,
    tracer: runtime.tracer,
    operationLog,
    hookBus,
    skillCatalog,
    activeEditPathProvider,
    ...(resolveKeepAlive ? { resolveKeepAlive } : {}),
  });

  const pipeline = ChatController.buildStreamingPipeline({
    client,
    manager,
    modelName: settings.modelName,
    agentLoop,
    ollamaOptions,
    ollamaTools,
    ...(resolveKeepAlive ? { resolveKeepAlive } : {}),
  });

  const { skillMetrics, curationLoop } = shared;
  subAgentManager.setCurationLoop(curationLoop);
  // v2.17.0 T044 (DF-163/MT-49): the idle scheduler is the curator's only
  // production entry; registering again replaces the previous scheduler, so
  // the most recently opened tab's sub-agent manager runs it (T132).
  registerCuratorIdleTask({
    enabled: settings.curatorWorkerEnabled,
    subAgentManager,
    activitySource: {
      onDidChangeTextDocument: (listener) => vscode.workspace.onDidChangeTextDocument(() => listener()),
      onDidChangeActiveTextEditor: (listener) => vscode.window.onDidChangeActiveTextEditor(() => listener()),
    },
  });

  const { hubCommandLoader } = shared;
  const commandRouter = new CommandRouter(
    () =>
      skillLoader.listSkills().map((s) => ({
        name: s.name,
        description: s.description,
        argumentHint: s.argumentHint || undefined,
      })),
    () => hubCommandLoader.descriptors(),
    () => hooks.getSettings().skillsPreferUpstream,
  );

  const statusReporter = new ChatStatusReporter({
    manager,
    compactor,
    getSettings: () => hooks.getSettings(),
    getMemoryStore: () => memorySubsystem.memoryStore,
    getMcpManager: () => mcpManager,
    getMcpTools: () => hooks.getMcpTools(),
    postMessage: input.hostPostMessage,
  });

  const controller = new ChatController({
    manager,
    planMode,
    promptBuilder,
    compactor,
    commandRouter,
    runtime,
    subAgentManager,
    agentLoop,
    pipeline,
    orchestrator,
    skillLoader,
    planArchive,
    // v1.6.0 adoption-openrouter-fusion Phase 5 (OF011): both null/undefined by
    // default (panel routing off), so the controller's consult is a no-op and
    // the chat turn is byte-identical.
    panelRouter,
    ...(panelSpecProvider ? { panelSpecProvider } : {}),
    getStore: () => store,
    getMemoryStore: () => memorySubsystem.memoryStore,
    getMemoryFiles: () => memoryFiles,
    getToolOutputCache: () => toolOutputCache,
    getOperationLog: () => operationLog,
    getCompressionState: () => compressionState,
    getMcpManager: () => mcpManager,
    getMcpTools: () => hooks.getMcpTools(),
    setMcpTools: (tools) => hooks.setMcpTools(tools),
    getUnifiedRetriever: () => memorySubsystem.unifiedRetriever,
    getSettings: () => hooks.getSettings(),
    getSkillMetrics: () => skillMetrics,
    getCurationLoop: () => curationLoop,
    getHubCommand: (name: string) => hubCommandLoader.get(name),
    getHarnessSession: () => harnessSession,
    getHarnessSelector: () => defaultHarnessSelector,
    buildPromptContext: (memoryContext) =>
      toolActivation.buildPromptContext(memoryContext),
    postMessage: input.hostPostMessage,
    postHistory: () => statusReporter.postHistory(),
    postTokenCount: () => statusReporter.postTokenCount(),
    postMemoryStatus: () => statusReporter.postMemoryStatus(),
    postMcpStatus: () => statusReporter.postMcpStatus(),
  });
  lifecycleHooks.push(...controller.attachRestart(hookBus, async text => {
    let result = "";
    for await (const chunk of runtime.getOllamaClient().streamChat({
      model: runtime.settings.modelName, stream: true,
      messages: [{ role: "user", content: "Summarize these notes under the same five Markdown headings. Keep under 400 words.\n" + text }],
    }, AbortSignal.timeout(30000))) result += chunk.message.content;
    return result;
  }));


  const messageRouter = new ChatMessageRouter({
    controller,
    status: statusReporter,
    manager,
    planMode,
    promptBuilder,
    commandRouter,
    confirmationGate,
    agentLoop,
    gitSafetyNet,
    getSettings: () => hooks.getSettings(),
    getCurrentEditMode: () => hooks.getCurrentEditMode(),
    setCurrentEditMode: (mode) => hooks.setCurrentEditMode(mode),
    buildPromptContext: (memoryContext) =>
      toolActivation.buildPromptContext(memoryContext),
    postMessage: input.hostPostMessage,
    getOutputChannel: () => hooks.getOutputChannel(),
  });

  // MCP wiring: the McpManager is constructed when enabled, and its async
  // initialize() is fired-and-forgotten. McpServer is started when stdio
  // mode is selected.
  let mcpManager: McpManager | null = null;
  if (settings.mcpEnabled) {
    // v1.5.0 Phase 1 (T002) -- wire the OS-keychain credential vault as the
    // source for `${vault}` env references so MCP secrets never read from
    // plaintext mcp.json. The vault logger only ever receives redacted text.
    const credentialVault = createCredentialVault({
      logger: (level, message) => {
        const log = getLogger();
        if (level === "error") log.error(message);
        else if (level === "warn") log.warn(message);
        else log.debug(message);
      },
    });
    mcpManager = new McpManager(
      registry,
      workspacePath,
      workspaceState,
      undefined,
      credentialVault,
    );
    // v2.17.0 T006 (DF-248): explore children may receive trusted MCP tools.
    subAgentManager.setMcpToolSource(mcpManager.subAgentToolSource());
    void mcpManager
      .initialize()
      .then(() => {
        const tools = mcpManager?.getAllToolMetadata() ?? [];
        hooks.setMcpTools(tools);
        const prompt = promptBuilder.build(toolActivation.buildPromptContext());
        manager.rebuildSystemPrompt(prompt);
      })
      .catch((err) => {
        getLogger().warn("[McpManager] Initialization failed:", err);
      });
  }
  // v2.17.0 T132: one stdio server per window, started by the first engine.
  if (settings.mcpServerMode === "stdio" && !shared.mcpServer) {
    const server = new McpServer(registry, TOOL_CATALOG, settings.mcpExposedTools);
    shared.mcpServer = server;
    void server.start().catch((err) => {
      getLogger().warn("[McpServer] Failed to start:", err);
    });
  }
  const mcpServer = shared.mcpServer;

  return {
    settings,
    store,
    toolOutputCache,
    webResponseCache,
    operationLog,
    memorySubsystem,
    memoryStore: memorySubsystem.memoryStore,
    workingMemory: memorySubsystem.workingMemory,
    episodicMemory: memorySubsystem.episodicMemory,
    graphMemory: memorySubsystem.graphMemory,
    unifiedRetriever: memorySubsystem.unifiedRetriever,
    memoryConsolidator: memorySubsystem.memoryConsolidator,
    memoryFiles,
    planMode,
    planArchive,
    promptBuilder,
    toolActivation,
    manager,
    confirmationGate,
    registry,
    compactor,
    subAgentManager,
    gitSafetyNet,
    orchestrator,
    agentLoop,
    pipeline,
    skillLoader,
    scopedSkillsReloader,
    lifecycleHooks,
    skillMetrics,
    curationLoop,
    commandRouter,
    statusReporter,
    controller,
    messageRouter,
    mcpManager,
    mcpServer,
    panelRouter,
    shared,
    ownsShared: input.shared === undefined,
  };
}
