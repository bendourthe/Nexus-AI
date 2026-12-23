/**
 * v1.1.0 Phase 10 -- extension-only activation branch (legacy in-process
 * engine).
 *
 * This module is the activation path the extension takes when
 * `discoverDesktopDaemon()` reports no live Nexus daemon. The branch
 * preserves the v0.X.0 / v1.0.0 behaviour: a full conversation manager,
 * memory hub, tracer, GPU detector, and Ollama poller are constructed
 * in-process and the panels host webviews that talk to them directly.
 *
 * The branch is kept for compatibility through v1.2.0; the proxy branch
 * (./proxy.ts) is the canonical path once every user host runs the
 * desktop daemon. See [docs/archive/v1/v1.1/plans/phase-10-vscode-thin-adapter-and-republish.md]
 * for the migration plan.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { formatForUser } from "../../modules/coding/utils/errors.js";
import { NexusCodingPanel } from "../panels/NexusCodingPanel.js";
import { CHAT_TAB_VIEW_TYPE, ChatTabManager, chatTabIconPath, type ChatTabState } from "../panels/ChatTabManager.js";
import { ModelPinRegistry } from "../../core/registry/ModelPinRegistry.js";
import { mementoSettingsStore } from "./mementoSettingsStore.js";
import { getLogger } from "../../modules/coding/utils/logger.js";
import {
  SessionListPanel,
  SESSION_VIEW_ID,
} from "../panels/SessionListPanel.js";
import { getGpuDetector } from "../../modules/coding/config/GpuDetector.js";
import {
  classifyTier,
  getTierConfig,
} from "../../modules/coding/config/HardwareTier.js";
import type { HardwareTierId } from "../../modules/coding/config/HardwareTier.types.js";
import { TraceStore } from "../../modules/coding/observability/TraceStore.js";
import { MetricsCollector } from "../../modules/coding/observability/MetricsCollector.js";
import {
  TraceDashboardPanel,
  TRACE_DASHBOARD_VIEW_ID,
} from "../panels/TraceDashboardPanel.js";
import { MemoryPanel, MEMORY_PANEL_VIEW_ID } from "../panels/MemoryPanel.js";
import { LocalEmbedder } from "../../core/memory/LocalEmbedder.js";
import { WorkspaceCodeIngest, codeIngestIndexDir } from "../../core/memory/WorkspaceCodeIngest.js";
import { resolveMemoryStorageTier } from "../../core/config/MemoryStorageTier.js";
import { getSettings } from "../../modules/coding/config/settings.js";
import {
  OtlpExporter,
  parseOtlpHeaders,
} from "../../modules/coding/observability/OtlpExporter.js";
import { NexusCodingRuntime } from "../../modules/coding/runtime/NexusCodingRuntime.js";
import { hookFilePath } from "../../modules/coding/chat/ImprovementHook.js";
import { registerOwnedAgenticModelSurface } from "./ownedAgenticPicker.js";

// Fast cadence while the server is unreachable so the UI reconnects quickly.
const OLLAMA_POLL_FAST_MS = 5_000;
// Slow cadence once healthy; just a keep-alive for a lightweight change signal.
const OLLAMA_POLL_SLOW_MS = 30_000;

let ollamaPoller: NodeJS.Timeout | undefined;

/** v2.17.0 T133: every open chat tab hears runtime reachability changes. */
interface ReachabilityTarget {
  setOllamaReachable(reachable: boolean): void | Promise<void>;
  postStatus(state: "idle" | "streaming" | "thinking"): void;
  postError(message: string): void;
}

function startOllamaPoller(
  panel: ReachabilityTarget,
  channel: vscode.OutputChannel,
  runtime: NexusCodingRuntime,
): void {
  let ollamaWasReachable = false;
  const client = runtime.getOllamaClient();

  const tick = async (): Promise<void> => {
    const healthy = await client.checkHealth().catch(() => false);

    void panel.setOllamaReachable(healthy);

    if (healthy && !ollamaWasReachable) {
      ollamaWasReachable = true;
      channel.appendLine(
        "[Nexus Code] Ollama is now reachable -- resuming normal operation.",
      );
      panel.postStatus("idle");
    } else if (!healthy && ollamaWasReachable) {
      ollamaWasReachable = false;
      channel.appendLine("[Nexus Code] Ollama became unreachable.");
      panel.postError(
        "Ollama is not reachable. Make sure `ollama serve` is running, then it will reconnect automatically.",
      );
    }

    const next = ollamaWasReachable ? OLLAMA_POLL_SLOW_MS : OLLAMA_POLL_FAST_MS;
    ollamaPoller = setTimeout(() => void tick(), next);
  };

  ollamaPoller = setTimeout(() => void tick(), OLLAMA_POLL_FAST_MS);
}

/** Stop the Ollama poller; exposed so `deactivate()` can clear the timer. */
export function stopOllamaPoller(): void {
  if (ollamaPoller !== undefined) {
    clearTimeout(ollamaPoller);
    ollamaPoller = undefined;
  }
}

export function activateExtensionOnly(
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
): void {
  const runtime = new NexusCodingRuntime(() => getGpuDetector().freeVramBytes());
  context.subscriptions.push({ dispose: () => runtime.dispose() });
  const settings = runtime.settings;

  // ── Ping command ─────────────────────────────────────────────────────────
  const pingCommand = vscode.commands.registerCommand(
    "nexus.coding.ping",
    async () => {
      channel.show(true);
      channel.appendLine("[Nexus Code] Pinging Ollama...");

      const client = runtime.getOllamaClient();

      const healthy = await client.checkHealth().catch(() => false);
      if (!healthy) {
        channel.appendLine(
          "[Nexus Code] ERROR: Ollama is not reachable. Make sure `ollama serve` is running.",
        );
        void vscode.window
          .showErrorMessage(
            "Nexus Code: Ollama is not reachable. Run `ollama serve` and try again.",
            "Open Ollama docs",
          )
          .then((choice) => {
            if (choice === "Open Ollama docs") {
              void vscode.env.openExternal(
                vscode.Uri.parse("https://ollama.com/download"),
              );
            }
          });
        return;
      }

      channel.appendLine(
        "[Nexus Code] Ollama is healthy. Streaming test message...\n",
      );

      try {
        const stream = client.streamChat({
          model: settings.modelName,
          messages: [{ role: "user", content: "Say hello briefly." }],
          stream: true,
          options: {
            num_ctx: settings.maxTokens,
            temperature: settings.temperature,
          },
        });

        for await (const chunk of stream) {
          if (chunk.message.content) {
            channel.append(chunk.message.content);
          }
        }
        channel.appendLine("\n\n[Nexus Code] Stream complete.");
      } catch (err) {
        const msg = formatForUser(err);
        channel.appendLine(`[Nexus Code] ERROR: ${msg}`);

        if (msg.includes("not found") || msg.includes("model")) {
          void vscode.window
            .showErrorMessage(
              `Nexus Code: Model "${settings.modelName}" not found. Run: ollama pull ${settings.modelName}`,
              "Pull model",
            )
            .then((choice) => {
              if (choice === "Pull model") {
                const terminal = vscode.window.createTerminal(
                  "Nexus Code -- Model Pull",
                );
                terminal.sendText(`ollama pull ${settings.modelName}`);
                terminal.show();
              }
            });
        }
      }
    },
  );
  context.subscriptions.push(pingCommand);

  // ── Chat panel (used by both sidebar fallback and editor panel) ──────────
  // v2.17.0 T051 (DF-174): one pin registry per user (globalState
  // `nexus.llm.modelPins`). Coding inferences send its keep-alive (-1 keeps a
  // pinned model resident); the Memory panel's Models tab pins and unloads.
  const modelPins = new ModelPinRegistry({ settings: mementoSettingsStore(context.globalState) });
  void modelPins.hydrate().catch((err: unknown) => {
    getLogger().warn("[ModelPins] Could not load pinned models; none are pinned this session:", err);
  });
  const chatPanel = new NexusCodingPanel(
    context.extensionUri,
    runtime,
    context.globalStorageUri,
    context.workspaceState,
    modelPins,
  );
  // v2.17.0 T133 (OWNER-EXT-1): one editor tab per chat session, each with its
  // own session engine on the base panel's shared services.
  const chatTabs = new ChatTabManager({
    extensionUri: context.extensionUri,
    base: chatPanel,
    createEngine: () => new NexusCodingPanel(
      context.extensionUri, runtime, context.globalStorageUri, context.workspaceState, modelPins, chatPanel.getShared(),
    ),
    iconPath: chatTabIconPath(context.extensionUri),
  });
  context.subscriptions.push(
    chatTabs,
    vscode.window.registerWebviewPanelSerializer(CHAT_TAB_VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
        chatTabs.restore(panel, (state ?? undefined) as ChatTabState | undefined);
      },
    }),
  );

  // ── GPU detection and tier classification ──────────────────────────────
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBarItem.text = "$(circuit-board) Detecting GPU...";
  statusBarItem.command = "nexus.coding.detectGpu";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // v2.4.6 Phase 4 -- owned agentic picker (AD-13 allowlist, not ollama list).
  registerOwnedAgenticModelSurface(context);

  if (settings.autoDetectGpu) {
    void (async () => {
      try {
        const detector = getGpuDetector();
        const result = await detector.detect();
        const vramMb = result.primaryGpu?.totalVramMb ?? 0;
        const tierId: HardwareTierId =
          (settings.gpuTierOverride as HardwareTierId | null) ??
          classifyTier(vramMb);
        const tierConfig = getTierConfig(tierId);

        channel.appendLine(
          `[Nexus Code] GPU detected: ${result.primaryGpu?.name ?? "none"}, ` +
            `VRAM: ${vramMb} MB, Tier: ${tierId} (${tierConfig.name})`,
        );

        chatTabs.updateTierConfig(tierConfig);
        statusBarItem.text = `$(circuit-board) Tier ${tierId} (${tierConfig.name})`;
        statusBarItem.tooltip = `GPU: ${result.primaryGpu?.name ?? "none"} | VRAM: ${vramMb} MB`;
      } catch (err) {
        const msg = formatForUser(err);
        channel.appendLine(`[Nexus Code] GPU detection failed: ${msg}`);
        statusBarItem.text = "$(circuit-board) Tier 2 (default)";
      }
    })();
  } else if (settings.gpuTierOverride != null) {
    const tierConfig = getTierConfig(settings.gpuTierOverride);
    chatTabs.updateTierConfig(tierConfig);
    statusBarItem.text = `$(circuit-board) Tier ${settings.gpuTierOverride} (${tierConfig.name})`;
  } else {
    statusBarItem.text = "$(circuit-board) Tier 2 (default)";
  }

  // ── Detect GPU command ──────────────────────────────────────────────────
  const detectGpuCommand = vscode.commands.registerCommand(
    "nexus.coding.detectGpu",
    async () => {
      const detector = getGpuDetector();
      detector.refresh();
      const result = await detector.detect();
      const vramMb = result.primaryGpu?.totalVramMb ?? 0;
      const tierId = classifyTier(vramMb);
      const tierConfig = getTierConfig(tierId);

      chatTabs.updateTierConfig(tierConfig);
      statusBarItem.text = `$(circuit-board) Tier ${tierId} (${tierConfig.name})`;
      statusBarItem.tooltip = `GPU: ${result.primaryGpu?.name ?? "none"} | VRAM: ${vramMb} MB`;

      void vscode.window.showInformationMessage(
        `Nexus Code: ${result.primaryGpu?.name ?? "No GPU"}, ${vramMb} MB VRAM -- Tier ${tierId} (${tierConfig.name})`,
      );
    },
  );
  context.subscriptions.push(detectGpuCommand);

  // ── Session list sidebar ────────────────────────────────────────────────
  // v2.17.0 T133: New Session opens a tab; a listed session focuses its tab or opens one.
  const sessionListPanel = new SessionListPanel(
    context.extensionUri,
    chatPanel.getStore(),
    () => {
      chatTabs.openNew();
    },
    (sessionId: string) => {
      chatTabs.openSession(sessionId);
    },
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SESSION_VIEW_ID,
      sessionListPanel,
    ),
  );

  // ── Observability: TraceStore, Tracer, Trace Dashboard ────────────────────
  const traceDbPath = path.join(context.globalStorageUri.fsPath, "traces.db");
  let traceStore: TraceStore | null = null;
  let metricsCollector: MetricsCollector | null = null;

  try {
    traceStore = new TraceStore(traceDbPath);
    metricsCollector = new MetricsCollector(traceStore);
    const tracer = runtime.tracer;
    tracer.init(traceStore);

    if (settings.otlpEnabled) {
      const otlpExporter = new OtlpExporter({
        endpoint: settings.otlpEndpoint,
        headers: parseOtlpHeaders(settings.otlpHeaders),
      });
      tracer.setExporter(otlpExporter);
      context.subscriptions.push({ dispose: () => otlpExporter.dispose() });
      channel.appendLine(
        `[Nexus Code] OTLP export enabled -> ${settings.otlpEndpoint}`,
      );
    }

    channel.appendLine("[Nexus Code] Trace store initialized.");
    context.subscriptions.push({
      dispose: () => {
        traceStore?.close();
      },
    });
  } catch (err) {
    const msg = formatForUser(err);
    channel.appendLine(`[Nexus Code] Trace store init failed: ${msg}`);
  }

  const traceDashboardPanel = new TraceDashboardPanel(
    context.extensionUri,
    traceStore,
    metricsCollector,
    {
      toolOutputCache: chatPanel.getToolOutputCache(),
      webResponseCache: chatPanel.getWebResponseCache(),
    },
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      TRACE_DASHBOARD_VIEW_ID,
      traceDashboardPanel,
    ),
  );

  // v0.7.0 Phase 5: Memory panel webview.
  const memoryPanel = new MemoryPanel(context.extensionUri, {
    getMemoryFiles: () => chatPanel.getMemoryFiles(),
    getMemoryStore: () => chatPanel.getMemoryStore(),
    getModelPins: () => modelPins,
    getOllamaUrl: () => getSettings().ollamaUrl,
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      MEMORY_PANEL_VIEW_ID,
      memoryPanel,
    ),
  );

  context.subscriptions.push(chatPanel);

  // ── New Chat command (editor title bar icon) ─────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("nexus.coding.newChat", () => {
      chatTabs.openNew();
    }),
  );

  // v2.17.0 T048 (DF-245): explicit workspace code ingest through
  // HybridRetriever.ingestFile, sharing the sidecar's index folder layout.
  context.subscriptions.push(
    vscode.commands.registerCommand("nexus.memory.ingestWorkspaceCode", async () => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) {
        void vscode.window.showWarningMessage("Open a folder to index its code.");
        return;
      }
      const tier = resolveMemoryStorageTier(getSettings().memoryStorageTier);
      try {
        const report = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Indexing workspace code into memory" },
          async () => {
            const ingest = await WorkspaceCodeIngest.open({ root, indexDir: codeIngestIndexDir(root, tier), tier, embedder: new LocalEmbedder() });
            return ingest.ingestWorkspace();
          },
        );
        void vscode.window.showInformationMessage(
          `Indexed ${report.indexedFiles} files (${report.indexedChunks} chunks, ${report.astChunks} new AST chunks) in the ${tier} tier.`,
        );
      } catch (err) {
        void vscode.window.showErrorMessage(`Code indexing failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );

  // ── Focus sidebar command ────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("nexus.coding.focusSidebar", () => {
      void vscode.commands.executeCommand(`${SESSION_VIEW_ID}.focus`);
    }),
  );

  // ── Open session command ─────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "nexus.coding.openSession",
      (sessionId?: string) => {
        if (sessionId) chatTabs.openSession(sessionId);
        else chatTabs.openNew();
      },
    ),
  );

  // ── v0.8.0 Phase 3.4: open the plan-mode improvement-hook file ───────────
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "nexus.coding.hooks.editPlanModeHook",
      async () => {
        const filePath = hookFilePath("enterplanmode-improve");
        try {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          try {
            const fd = fs.openSync(filePath, "wx", 0o600);
            fs.writeFileSync(
              fd,
              "# Plan-mode improvement rules\n\n" +
                "Add user-supplied rules below. Lines are appended verbatim to the prompt as a system message after the plan-mode addendum and capabilities reminder.\n\n" +
                "Examples:\n" +
                "- When the plan touches the storage layer, always include a migration step.\n" +
                "- When the plan involves git operations, always include a backup checkpoint.\n",
            );
            fs.closeSync(fd);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          }
          const doc = await vscode.workspace.openTextDocument(filePath);
          await vscode.window.showTextDocument(doc, { preview: false });
        } catch (err) {
          const message = formatForUser(err);
          channel.appendLine(
            `[Nexus Code] Failed to open plan-mode hook ${filePath}: ${message}`,
          );
          void vscode.window.showErrorMessage(
            `Failed to open plan-mode improvement-hook file: ${message}`,
          );
        }
      },
    ),
  );

  // ── Ollama availability poller ────────────────────────────────────────────
  startOllamaPoller(chatTabs, channel, runtime);

  context.subscriptions.push({
    dispose: () => {
      stopOllamaPoller();
    },
  });

  // ── Initial Ollama health check ───────────────────────────────────────────
  runtime
    .getOllamaClient()
    .checkHealth()
    .then((healthy) => {
      chatTabs.setOllamaReachable(healthy);
      if (!healthy) {
        channel.appendLine(
          "[Nexus Code] Ollama is not reachable at startup. Polling for availability...",
        );
        chatTabs.postError(
          "Ollama is not reachable. Start it with `ollama serve`. Nexus Code will reconnect automatically.",
        );
      } else {
        channel.appendLine(
          "[Nexus Code] Ollama is reachable. Extension ready.",
        );
      }
    })
    .catch(() => {
      channel.appendLine("[Nexus Code] Ollama health check failed at startup.");
    });
}
