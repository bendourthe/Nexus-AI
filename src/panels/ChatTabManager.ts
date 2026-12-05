/**
 * v2.17.0 T133 (OWNER-EXT-1): one editor tab per chat session.
 *
 * Every tab owns its own session engine (a {@link NexusCodingPanel} built on
 * the window's shared services, T132), so several sessions stream at once and
 * each tab's tokens, tool cards and approvals reach only that tab. A base
 * engine created at activation owns the shared services and serves the
 * sidebar; it is never shown in a tab.
 */

import * as vscode from "vscode";
import type { HardwareTierConfig } from "../../modules/coding/config/HardwareTier.types.js";

/**
 * What a chat tab needs from its engine: the in-process {@link NexusCodingPanel}
 * and the desktop proxy engine (T137) both satisfy it.
 */
export interface ChatTabEngine {
  readonly sessionId: string | null;
  clearChat(): void;
  loadSession(sessionId: string): void | Promise<void>;
  attachToWebviewPanel(panel: vscode.WebviewPanel): void;
  updateTierConfig(tier: HardwareTierConfig): void;
  setOllamaReachable(reachable: boolean): void | Promise<void>;
  postStatus(state: "idle" | "streaming" | "thinking"): void;
  postError(message: string): void;
  getStore(): { getSession(id: string): { title?: string } | null } | null;
  dispose(): void;
}

export const CHAT_TAB_VIEW_TYPE = "nexus.coding.chatEditor";
export const DEFAULT_TAB_TITLE = "Nexus AI Studio";
/** Placeholder titles the session store gives an untitled session. */
const UNTITLED_SESSION_TITLES: readonly string[] = ["New conversation", "New Session", ""];

/** v2.17.0 T134: the Nexus AI Studio brand mark on every chat tab. */
export function chatTabIconPath(extensionUri: vscode.Uri): { readonly light: vscode.Uri; readonly dark: vscode.Uri } {
  return {
    light: vscode.Uri.joinPath(extensionUri, "assets", "icon.png"),
    dark: vscode.Uri.joinPath(extensionUri, "assets", "icon.png"),
  };
}

export interface ChatTabState {
  readonly sessionId?: string | null;
}

export interface ChatTabManagerOptions {
  readonly extensionUri: vscode.Uri;
  /** The activation-time engine (owns the shared services in-process); never shown in a tab. */
  readonly base: ChatTabEngine;
  /** Builds a new session engine for one tab (in-process: on the base engine's shared services). */
  readonly createEngine: () => ChatTabEngine;
  /** Light/dark icon shown on each chat tab. */
  readonly iconPath?: vscode.Uri | { readonly light: vscode.Uri; readonly dark: vscode.Uri };
}

interface OpenTab {
  readonly panel: vscode.WebviewPanel;
  readonly engine: ChatTabEngine;
}

export class ChatTabManager implements vscode.Disposable {
  private readonly _tabs: OpenTab[] = [];
  private _column: vscode.ViewColumn | undefined;
  private _tier: HardwareTierConfig | undefined;
  private _reachable: boolean | undefined;

  constructor(private readonly _options: ChatTabManagerOptions) {}

  /** Number of open chat tabs. */
  get size(): number {
    return this._tabs.length;
  }

  /** Session ids of the open tabs, in opening order. */
  openSessionIds(): (string | null)[] {
    return this._tabs.map((tab) => tab.engine.sessionId);
  }

  /** Open a new tab with a fresh session. */
  openNew(): vscode.WebviewPanel {
    return this._open((engine) => engine.clearChat());
  }

  /** Focus the tab already showing this session, else open one bound to it. */
  openSession(sessionId: string): vscode.WebviewPanel {
    const existing = this._tabs.find((tab) => tab.engine.sessionId === sessionId);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn);
      return existing.panel;
    }
    return this._open((engine) => engine.loadSession(sessionId));
  }

  /** Restore a tab VS Code kept across a window reload. */
  restore(panel: vscode.WebviewPanel, state: ChatTabState | undefined): void {
    const sessionId = state?.sessionId;
    this._adopt(panel, (engine) => {
      if (sessionId) void engine.loadSession(sessionId);
      else engine.clearChat();
    });
  }

  /** Apply the detected hardware tier to every engine, including tabs opened later. */
  updateTierConfig(tier: HardwareTierConfig): void {
    this._tier = tier;
    this._engines().forEach((engine) => engine.updateTierConfig(tier));
  }

  /** Apply runtime reachability to every engine, including tabs opened later. */
  setOllamaReachable(reachable: boolean): void {
    this._reachable = reachable;
    this._engines().forEach((engine) => void engine.setOllamaReachable(reachable));
  }

  /** Post a status or error to every open tab. */
  postStatus(state: "idle" | "streaming" | "thinking"): void {
    this._tabs.forEach((tab) => tab.engine.postStatus(state));
  }

  postError(message: string): void {
    this._tabs.forEach((tab) => tab.engine.postError(message));
  }

  dispose(): void {
    for (const tab of [...this._tabs]) tab.panel.dispose();
    this._tabs.length = 0;
  }

  private _engines(): ChatTabEngine[] {
    return [this._options.base, ...this._tabs.map((tab) => tab.engine)];
  }

  private _open(bind: (engine: ChatTabEngine) => void): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
      CHAT_TAB_VIEW_TYPE,
      DEFAULT_TAB_TITLE,
      { viewColumn: this._column ?? vscode.ViewColumn.Beside, preserveFocus: false },
      {
        enableScripts: true,
        // Hidden tabs keep streaming and keep their scroll and composer state.
        retainContextWhenHidden: true,
        localResourceRoots: [this._options.extensionUri],
      },
    );
    this._adopt(panel, bind);
    return panel;
  }

  private _adopt(panel: vscode.WebviewPanel, bind: (engine: ChatTabEngine) => void): void {
    const engine = this._options.createEngine();
    if (this._tier) engine.updateTierConfig(this._tier);
    if (this._reachable !== undefined) void engine.setOllamaReachable(this._reachable);
    bind(engine);
    if (this._options.iconPath) panel.iconPath = this._options.iconPath;
    engine.attachToWebviewPanel(panel);
    const tab: OpenTab = { panel, engine };
    this._tabs.push(tab);
    this._column = panel.viewColumn ?? this._column;
    this._retitle(tab);
    panel.onDidChangeViewState(() => {
      if (panel.viewColumn) this._column = panel.viewColumn;
      this._retitle(tab);
    });
    // The first message names an untitled tab, as the chat header already does.
    panel.webview.onDidReceiveMessage((message: unknown) => {
      const m = message as { type?: unknown; text?: unknown } | null;
      if (m?.type !== "sendMessage" || typeof m.text !== "string" || !m.text.trim() || m.text.trim().startsWith("/")) return;
      if (panel.title === DEFAULT_TAB_TITLE) panel.title = truncate(m.text.trim(), 40);
    });
    panel.onDidDispose(() => {
      const index = this._tabs.indexOf(tab);
      if (index >= 0) this._tabs.splice(index, 1);
      engine.dispose();
    });
  }

  private _retitle(tab: OpenTab): void {
    const sessionId = tab.engine.sessionId;
    const stored = sessionId ? tab.engine.getStore()?.getSession(sessionId)?.title?.trim() : undefined;
    // The store's placeholder title means "untitled": keep the product name until a message names it.
    const title = stored && !UNTITLED_SESSION_TITLES.includes(stored) ? stored : null;
    if (title) tab.panel.title = truncate(title, 40);
    else if (!tab.panel.title || UNTITLED_SESSION_TITLES.includes(tab.panel.title)) tab.panel.title = DEFAULT_TAB_TITLE;
    // v2.17.0 T138: the title also names the chat header of a restored or reopened tab.
    void tab.panel.webview.postMessage({ type: "tabSession", sessionId: sessionId ?? null, title });
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
