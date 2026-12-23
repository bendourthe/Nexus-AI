import { appendFileSync, mkdirSync } from "node:fs";
import { measureActivation, flushLaunchMarks } from "../modules/coding/observability/launchMarks.js";
/**
 * v1.1.0 Phase 10 -- VS Code extension thin-adapter entry point.
 *
 * The activator inspects whether the Nexus desktop daemon is reachable and
 * dispatches into one of two branches:
 *
 *   - {@link activateProxy} -- daemon detected; every command and panel is a
 *     thin webview shell that forwards through the daemon IPC client. The
 *     extension owns no in-process engine state.
 *   - {@link activateExtensionOnly} -- daemon absent; the legacy v0.X.0 /
 *     v1.0.0 in-process engine activation runs (kept for compatibility,
 *     targeted for removal in v1.2.0).
 *
 * Both branches share the legacy `gemma-code.<cmd>` keybinding compat shim
 * at {@link installCompatShim} so previously-bound user keybindings continue
 * to fire the renamed handlers and emit a single deprecation log per session.
 *
 * Discovery logic lives in {@link discoverDesktopDaemon}; the two activation
 * branches live in `./activation/*.ts`; this file orchestrates only.
 */

import * as vscode from "vscode";
import { discoverDesktopDaemon } from "./desktop/daemonDiscovery.js";
import { ControlSurfaceIpcClient, discoverControlSurface } from "./desktop/controlSurfaceClient.js";
import type { IpcClient } from "./desktop/ipcClient.js";
import { getSettings } from "../modules/coding/config/settings.js";
import { activateProxy } from "./activation/proxy.js";
import {
  activateExtensionOnly,
  stopOllamaPoller,
} from "./activation/extensionOnly.js";
import { installCompatShim } from "./activation/compatShim.js";
import { registerFallbacks } from "./activation/safeMode.js";
import { disposeEncoder as disposeTokenEncoder } from "../modules/coding/config/PromptBudget.js";
import { initTreeSitter } from "../core/codegraph/scanner/index.js";
import { createNexusSettingsMirror } from "../modules/coding/config/settings.js";
import { SqliteSettingsStore } from "../modules/coding/storage/SqliteSettingsStore.js";
import { nexusHome } from "../core/storage/paths.js";
import { reconcileAtActivation, writeEditorChanges, type SharedSettingsSyncDeps } from "./activation/sharedSettingsSync.js";
import * as path from "node:path";

const SHARED_SETTINGS_SHOWN_KEY = "nexus.sharedSettings.conflictShown";

/**
 * v2.17.0 T085 (DF-228): join the desktop's settings store. Never blocks or
 * fails activation; a locked or unreadable store is reported and skipped.
 */
function startSharedSettingsSync(context: vscode.ExtensionContext, channel: vscode.OutputChannel): void {
  const contributed = (context.extension.packageJSON as {
    contributes?: { configuration?: { properties?: Record<string, unknown> } | { properties?: Record<string, unknown> }[] };
  }).contributes?.configuration;
  const sections = Array.isArray(contributed) ? contributed : contributed ? [contributed] : [];
  const keys = sections.flatMap((section) => Object.keys(section.properties ?? {}));
  const mirror = createNexusSettingsMirror(keys);
  const home = nexusHome();
  const deps: SharedSettingsSyncDeps = {
    mirror,
    openStore: () => new SqliteSettingsStore(path.join(home, "settings.sqlite"), path.join(home, "settings.json")),
    ask: async (conflicts) => {
      const names = conflicts.map((c) => c.key).join(", ");
      const picked = await vscode.window.showWarningMessage(
        `${conflicts.length} Nexus setting(s) differ between VS Code and the desktop app: ${names}. The desktop value is in use until you choose.`,
        "Use desktop values",
        "Use VS Code values",
      );
      return picked === "Use desktop values" ? "desktop" : picked === "Use VS Code values" ? "editor" : undefined;
    },
    shown: {
      get: () => context.globalState.get<string>(SHARED_SETTINGS_SHOWN_KEY),
      set: (fingerprint) => context.globalState.update(SHARED_SETTINGS_SHOWN_KEY, fingerprint),
    },
    log: (line) => channel.appendLine(line),
  };
  const report = (step: string) => (err: unknown) =>
    channel.appendLine(`[Nexus Code] Shared settings ${step} skipped: ${err instanceof Error ? err.message : String(err)}`);
  void reconcileAtActivation(deps).catch(report("reconcile"));
  context.subscriptions.push(
    mirror.onUserChange((changed) => {
      try {
        writeEditorChanges(changed, deps);
      } catch (err) {
        report("write")(err);
      }
    }),
  );
}

let outputChannel: vscode.OutputChannel | undefined;

process.on("unhandledRejection", (reason: unknown) => {
  const message =
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  outputChannel?.appendLine(`[Nexus Code] Unhandled promise rejection: ${message}`);
});

export async function activate(context: vscode.ExtensionContext): Promise<{ mode: string; probedPath: string }> {
  return measureActivation(context.extension?.packageJSON?.version ?? "unknown", (line) => {
    outputChannel?.appendLine(line);
    const logs = path.join(nexusHome(), "logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(path.join(logs, "launch-marks.jsonl"), line + "\n");
  }, () => activateNexus(context));
}

async function activateNexus(context: vscode.ExtensionContext): Promise<{ mode: string; probedPath: string }> {
  outputChannel = vscode.window.createOutputChannel("Nexus Code");
  context.subscriptions.push(outputChannel);

  let discovery = discoverDesktopDaemon();
  // v2.17.0 T066 (DF-224): with nexus.coding.desktopProxy on, a running
  // desktop app is reached over its local control surface (loopback, its own
  // token). Off by default, so the in-editor engine stays the default.
  let desktopClient: IpcClient | undefined;
  if (discovery.mode !== "proxy" && getSettings().desktopProxy) {
    const found = await discoverControlSurface();
    if (found.endpoint) {
      desktopClient = new ControlSurfaceIpcClient(found.endpoint);
      discovery = { mode: "proxy", probedPath: found.endpoint.baseUrl, detected: true, reason: found.reason };
    } else {
      outputChannel.appendLine(`[Nexus Code] Desktop proxy is on but unavailable (${found.reason}); using the in-editor engine.`);
    }
  }
  outputChannel.appendLine(
    `[Nexus Code] Daemon discovery: mode=${discovery.mode}, path=${discovery.probedPath}. ` +
      discovery.reason,
  );

  // v1.15.0 Phase 7 (Issue 6): contain activation failures. The engine branch
  // constructs heavy subsystems (an Ollama client, a chat panel, SQLite-backed
  // memory + trace stores); before this guard a single throw aborted activate()
  // BEFORE `nexus.coding.newChat` and the three webview providers registered,
  // producing "command 'nexus.coding.newChat' not found" plus sidebar views that
  // load forever. Now a failure is logged and safe-mode handlers fill in every
  // declared command / view so the UI always responds and explains itself.
  let activationError: unknown = null;
  try {
    if (discovery.mode === "proxy") {
      activateProxy(context, outputChannel, discovery, desktopClient);
    } else {
      activateExtensionOnly(context, outputChannel);
    }
  } catch (err) {
    activationError = err;
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    outputChannel.appendLine(
      `[Nexus Code] Activation failed; starting in safe mode. ${message}`,
    );
  }

  void registerFallbacks(
    context,
    outputChannel,
    activationError instanceof Error
      ? activationError.message
      : activationError
        ? String(activationError)
        : "The local engine did not finish starting.",
  ).then(({ commands, views }) => {
    if (commands.length > 0 || views.length > 0) {
      outputChannel?.appendLine(
        `[Nexus Code] Safe-mode fallbacks registered -- commands: ` +
          `${commands.join(", ") || "none"}; views: ${views.join(", ") || "none"}.`,
      );
    }
  });

  try {
    installCompatShim(context, outputChannel);
  } catch (err) {
    outputChannel.appendLine(
      `[Nexus Code] Compat shim install failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    startSharedSettingsSync(context, outputChannel);
  } catch (err) {
    outputChannel.appendLine(
      `[Nexus Code] Shared settings sync not started: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // v1.4.0 Phase 7 (T022 / gap 3.3.P2.G): warm up the Tree-sitter codegraph
  // scanner so extractSymbols() uses the WASM parse path instead of the regex
  // fallback once a scan/ingest runs. Fire-and-forget and graceful -- it never
  // rejects (returns false when the runtime/grammars are unavailable, e.g. the
  // grammar .wasm is not yet bundled into the packaged extension), in which
  // case extractSymbols transparently falls back to the regex extractor.
  void initTreeSitter().then((ready) => {
    outputChannel?.appendLine(
      `[Nexus Code] Tree-sitter codegraph scanner: ${ready ? "ready" : "unavailable (regex fallback)"}.`,
    );
  });
  // v2.17.0 T066: which engine this activation chose, for other extensions and
  // the installed-VSIX check (no secrets: the mode and the probed address).
  return { mode: discovery.mode, probedPath: discovery.probedPath };
}

export async function deactivate(): Promise<void> {
  flushLaunchMarks();
  stopOllamaPoller();
  // Phase 5 (v0.5.0): release the cached tiktoken encoder so its native
  // handle is freed when the extension shuts down.
  disposeTokenEncoder();
}
