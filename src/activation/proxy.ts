/**
 * v1.1.0 Phase 10 + Phase 11 -- proxy activation branch.
 *
 * When `discoverDesktopDaemon()` reports a live Nexus daemon, every command
 * handler and every panel is a thin webview shell that forwards
 * `postMessage` calls into the daemon IPC client. The branch is intentionally
 * minimal: the daemon owns the conversation manager, the memory hub, the
 * tracer, the model registry, the skill catalog, the MCP harness; the
 * extension owns nothing but the webview chrome.
 *
 * v1.1.0 Phase 11 wires the seven Nexus-VS-Code-extension surfaces (multi-
 * model picker, plan mode, auto mode, memory panel, slash autocomplete,
 * sub-agent + sessions, MCP, settings sync) on top of this branch:
 *
 *   - `installNexusIpcClient` builds the structural `IpcClient` placeholder.
 *     The cross-process transport (named pipe / UNIX socket) is the upstream
 *     Phase 2 deliverable tracked under known-gap 10.1.P1.Z; the proxy
 *     installs a `NoopIpcClient` today so every Phase 11 panel boots
 *     cleanly and degrades to an "open the desktop app" hint when called.
 *   - `registerPhase11Panels` registers the three Phase 11 webview view
 *     providers (`nexus.coding.chatView`, `nexus.coding.memoryPanel`,
 *     `nexus.coding.traceDashboard`) with proxy shells whose HTML payload
 *     points the user at the desktop app until the IPC client lands.
 *
 * The extension-only fallback is at {@link ./extensionOnly.ts}. The two
 * branches share the keybinding compat shim at {@link ./compatShim.ts}.
 */

import * as vscode from "vscode";
import type { DaemonDiscoveryResult } from "../desktop/daemonDiscovery.js";
import { NoopIpcClient, type IpcClient } from "../desktop/ipcClient.js";
import { registerOwnedAgenticModelSurface } from "./ownedAgenticPicker.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { hookFilePath } from "../../modules/coding/chat/ImprovementHook.js";
import { getSettings } from "../../modules/coding/config/settings.js";
import { ProxyMemoryViewProvider, ProxyTraceViewProvider } from "./proxyPanels.js";
import { ProxyChatEngine, ProxySessionSource } from "./proxyChatEngine.js";
import { CHAT_TAB_VIEW_TYPE, ChatTabManager, chatTabIconPath, type ChatTabState } from "../panels/ChatTabManager.js";
import { SessionListPanel } from "../panels/SessionListPanel.js";

/**
 * v2.17.0 T066 (DF-224, DF-225, DF-227): the six commands and three panels
 * acting through the desktop client.
 */
function registerLiveProxy(
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
  client: IpcClient,
): void {
  // v2.17.0 T137 (OWNER-EXT-1): the same tabbed chat as in-process mode, one
  // desktop coding session per tab; the sidebar lists the desktop sessions.
  const engineOptions = {
    client,
    modelId: () => getSettings().modelName,
    workspacePath: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
  };
  const chatTabs = new ChatTabManager({
    extensionUri: context.extensionUri,
    base: new ProxyChatEngine(engineOptions),
    createEngine: () => new ProxyChatEngine(engineOptions),
    iconPath: chatTabIconPath(context.extensionUri),
  });
  let sessionList: SessionListPanel | null = null;
  const desktopSessions = new ProxySessionSource(client, () => sessionList?.refreshSessions());
  sessionList = new SessionListPanel(
    context.extensionUri,
    desktopSessions,
    () => { chatTabs.openNew(); },
    (sessionId) => { chatTabs.openSession(sessionId); },
  );
  void desktopSessions.refresh();
  const [chatViewId, memoryViewId, traceViewId] = PHASE_11_VIEW_IDS;
  context.subscriptions.push(
    chatTabs,
    vscode.window.registerWebviewPanelSerializer(CHAT_TAB_VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
        chatTabs.restore(panel, (state ?? undefined) as ChatTabState | undefined);
      },
    }),
    vscode.window.registerWebviewViewProvider(chatViewId!, sessionList),
    vscode.window.registerWebviewViewProvider(memoryViewId!, new ProxyMemoryViewProvider(client)),
    vscode.window.registerWebviewViewProvider(traceViewId!, new ProxyTraceViewProvider(client)),
  );
  const report = (err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    channel.appendLine(`[Nexus Code] Proxy: ${message}`);
    void vscode.window.showErrorMessage(message);
  };
  const handlers: Record<string, () => Promise<unknown>> = {
    "nexus.coding.ping": async () => {
      const pong = await client.call<{ ok?: boolean; pid?: number }>("ping");
      void vscode.window.showInformationMessage(`Nexus desktop app is reachable (pid ${pong.pid ?? "unknown"}).`);
    },
    "nexus.coding.newChat": async () => {
      chatTabs.openNew();
    },
    "nexus.coding.focusSidebar": async () => {
      await vscode.commands.executeCommand("workbench.view.extension.nexus");
    },
    "nexus.coding.openSession": async () => {
      const list = await client.call<{ sessions?: Array<{ sessionId: string; title?: string }> }>("coding.session.list");
      const pick = await vscode.window.showQuickPick(
        (list.sessions ?? []).map((s) => ({ label: s.title || s.sessionId, sessionId: s.sessionId })),
        { placeHolder: "Open a Nexus desktop session" },
      );
      if (!pick) return;
      chatTabs.openSession(pick.sessionId);
      void desktopSessions.refresh();
    },
    "nexus.coding.detectGpu": async () => {
      const sample = await client.call<Record<string, unknown>>("gpu.sample");
      void vscode.window.showInformationMessage(`Nexus desktop GPU: ${JSON.stringify(sample).slice(0, 300)}`);
    },
    // The hook file is shared by both engines through the same ~/.nexus home.
    "nexus.coding.hooks.editPlanModeHook": async () => {
      const filePath = hookFilePath("enterplanmode-improve");
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      try {
        fs.writeFileSync(filePath, "# Plan-mode improvement rules\n\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(filePath), { preview: false });
    },
  };
  // Contributed outside the six: index the open folder's code in the desktop app.
  handlers["nexus.memory.ingestWorkspaceCode"] = async () => {
    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspacePath) {
      void vscode.window.showWarningMessage("Open a folder to index its code.");
      return;
    }
    await client.call("memory.code.ingest", { workspacePath });
    void vscode.window.showInformationMessage("The Nexus desktop app indexed this folder's code.");
  };
  for (const commandId of [...PROXIED_COMMAND_IDS, "nexus.memory.ingestWorkspaceCode"]) {
    const handler = handlers[commandId];
    if (!handler) continue;
    context.subscriptions.push(
      vscode.commands.registerCommand(commandId, async () => {
        try {
          await handler();
        } catch (err) {
          report(err);
        }
      }),
    );
  }
}

export const PROXIED_COMMAND_IDS: ReadonlyArray<string> = Object.freeze([
  "nexus.coding.ping",
  "nexus.coding.newChat",
  "nexus.coding.focusSidebar",
  "nexus.coding.openSession",
  "nexus.coding.detectGpu",
  "nexus.coding.hooks.editPlanModeHook",
]);

/**
 * v1.1.0 Phase 11 -- panel view IDs the proxy branch registers as
 * thin shells. The view container IDs are declared in `package.json`
 * (`contributes.views.nexus`); the proxy registers a
 * `WebviewViewProvider` for each so VS Code's sidebar renders the
 * Nexus icons without an empty-pane gap.
 */
export const PHASE_11_VIEW_IDS: ReadonlyArray<string> = Object.freeze([
  "nexus.coding.chatView",
  "nexus.coding.memoryPanel",
  "nexus.coding.traceDashboard",
]);

const PROXY_PLACEHOLDER_HTML =
  '<!doctype html><html><body style="font-family:sans-serif;padding:12px;color:var(--vscode-foreground)">' +
  "<h3>Nexus Code</h3>" +
  "<p>Connected to the Nexus desktop daemon. Open the Nexus desktop window for the full agentic surface.</p>" +
  '<p style="font-size:0.85em;opacity:0.75">The daemon IPC client is wired by the upstream Phase 2 sidecar widening (v1.1.0 known-gap 10.1.P1.Z); this panel will switch to the live Phase 11 surfaces once that client lands.</p>' +
  "</body></html>";

class ProxyPlaceholderViewProvider implements vscode.WebviewViewProvider {
  resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = { enableScripts: false };
    webviewView.webview.html = PROXY_PLACEHOLDER_HTML;
  }
}

/**
 * Install the Phase 11 IPC client. Today this returns a `NoopIpcClient`
 * because the cross-process transport (10.1.P1.Z) is deferred to the
 * Phase 2 sidecar widening. The function shape is kept stable so the
 * single switch from `new NoopIpcClient()` -> `new SocketIpcClient(...)`
 * lands cleanly when the transport ships.
 */
export function installNexusIpcClient(): IpcClient {
  return new NoopIpcClient();
}

/**
 * Register the Phase 11 view providers. Each view is currently a thin
 * placeholder; once the IPC client lands, the placeholders swap to live
 * webview bundles that forward through the daemon. The structural
 * surface (view IDs, sidebar layout, output-channel announcements) is
 * already correct, which is what the parity tests assert.
 */
export function registerPhase11Panels(
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
): void {
  const provider = new ProxyPlaceholderViewProvider();
  for (const viewId of PHASE_11_VIEW_IDS) {
    const disposable = vscode.window.registerWebviewViewProvider(
      viewId,
      provider,
    );
    context.subscriptions.push(disposable);
  }
  channel.appendLine(
    `[Nexus Code] Phase 11 proxy panels registered: ${PHASE_11_VIEW_IDS.length} views.`,
  );
}

/**
 * Activate the extension in proxy mode. Every command registered here
 * forwards through the daemon; no in-process engine state is constructed.
 */
export function activateProxy(
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
  discovery: DaemonDiscoveryResult,
  client?: IpcClient,
): void {
  channel.appendLine(
    `[Nexus Code] Proxy mode: forwarding to daemon at ${discovery.probedPath}.`,
  );

  const ipcClient = client ?? installNexusIpcClient();
  // Tear the client down on extension deactivation so any future
  // socket-backed implementation closes its handle cleanly.
  context.subscriptions.push({
    dispose: () => ipcClient.close(),
  });

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBarItem.text = "$(plug) Nexus: daemon connected";
  statusBarItem.tooltip = `Nexus daemon socket: ${discovery.probedPath}`;
  statusBarItem.command = "nexus.coding.focusSidebar";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Snapshot lives on disk either way; the picker does not need the daemon.
  registerOwnedAgenticModelSurface(context);

  // v2.17.0 T066: with a live desktop client, the six commands and three
  // panels act through it; the pipe path has no transport yet and keeps the hint.
  if (client) {
    registerLiveProxy(context, channel, client);
    channel.appendLine(
      `[Nexus Code] Proxy mode ready over the desktop control surface. ${PROXIED_COMMAND_IDS.length} commands and ${PHASE_11_VIEW_IDS.length} panels are live.`,
    );
    return;
  }

  for (const commandId of [...PROXIED_COMMAND_IDS, "nexus.memory.ingestWorkspaceCode"]) {
    const disposable = vscode.commands.registerCommand(commandId, async () => {
      channel.appendLine(
        `[Nexus Code] Proxy: '${commandId}' would forward through the daemon. ` +
          "The desktop IPC client lands as part of the Phase 2 sidecar widening.",
      );
      void vscode.window.showInformationMessage(
        "Nexus Code is proxying to the desktop app. Open the Nexus desktop window to interact with this command.",
      );
    });
    context.subscriptions.push(disposable);
  }

  registerPhase11Panels(context, channel);

  channel.appendLine(
    `[Nexus Code] Proxy mode ready. ${PROXIED_COMMAND_IDS.length} commands forwarded; ${PHASE_11_VIEW_IDS.length} Phase 11 panels registered.`,
  );
}
