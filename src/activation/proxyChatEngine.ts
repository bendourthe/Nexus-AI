/**
 * v2.17.0 T137 (OWNER-EXT-1): one desktop coding session per chat tab.
 *
 * When the Nexus desktop app is connected, a chat tab shows the same chat page
 * as the in-process engine, but every turn runs in the desktop engine through
 * the IPC client (its models, approvals, stores and cancel). Replies arrive as
 * the desktop's event list and are drawn as a streamed message plus rendered
 * Markdown. The webview's messages are checked before they reach the client.
 */

import * as vscode from "vscode";
import { randomBytes } from "node:crypto";

import type { IpcClient } from "../desktop/ipcClient.js";
import type { HardwareTierConfig } from "../../modules/coding/config/HardwareTier.types.js";
import { renderMarkdown } from "../../modules/coding/utils/MarkdownRenderer.js";
import { getWebviewHtml } from "../panels/webview/index.js";
import { composeTurnText, resolveComposerAttachments } from "../panels/composerAttachments.js";
import type { ChatTabEngine } from "../panels/ChatTabManager.js";

type Frame = { kind?: string; text?: string; content?: string; finishReason?: string; error?: string };
type Turn = { prompt: string; assistantText?: string };

/** v2.17.0 T137: the desktop's coding sessions, cached for the sessions sidebar. */
export class ProxySessionSource {
  private _sessions: { id: string; title: string; updatedAt: number; messages: { length: number } }[] = [];

  constructor(private readonly _client: IpcClient, private readonly _onChange: () => void) {}

  listSessions(limit = 50): readonly { id: string; title: string; updatedAt: number; messages: { length: number } }[] {
    return this._sessions.slice(0, limit);
  }

  async refresh(): Promise<void> {
    try {
      const list = await this._client.call<{ sessions?: Array<{ sessionId: string; title?: string; createdAt?: string; updatedAt?: string; messageCount?: number }> }>("coding.session.list");
      this._sessions = (list.sessions ?? []).map((s) => ({
        id: s.sessionId,
        title: s.title || "Desktop session",
        updatedAt: Date.parse(s.updatedAt ?? s.createdAt ?? "") || 0,
        messages: { length: s.messageCount ?? 0 },
      }));
    } catch {
      this._sessions = [];
    }
    this._onChange();
  }
}

export interface ProxyChatEngineOptions {
  readonly client: IpcClient;
  readonly modelId: () => string;
  readonly workspacePath: () => string | undefined;
}

export class ProxyChatEngine implements ChatTabEngine {
  private _sessionId: string | null = null;
  private _panel: vscode.WebviewPanel | null = null;
  private _title: string | null = null;
  private _busy = false;
  private readonly _subscriptions: vscode.Disposable[] = [];

  constructor(private readonly _options: ProxyChatEngineOptions) {}

  get sessionId(): string | null {
    return this._sessionId;
  }

  clearChat(): void {
    this._sessionId = null;
    this._title = null;
    this._post({ type: "history", messages: [], renderedHtmlMap: {} });
  }

  async loadSession(sessionId: string): Promise<void> {
    this._sessionId = sessionId;
    try {
      const resumed = await this._options.client.call<{ title?: string; turns?: Turn[] }>("coding.session.resume", { sessionId });
      this._title = resumed.title ?? null;
      const messages: { id: string; role: "user" | "assistant"; content: string; timestamp: number }[] = [];
      const renderedHtmlMap: Record<string, string> = {};
      (resumed.turns ?? []).forEach((turn, index) => {
        messages.push({ id: `u${index}`, role: "user", content: turn.prompt, timestamp: 0 });
        const id = `a${index}`;
        const content = turn.assistantText ?? "";
        messages.push({ id, role: "assistant", content, timestamp: 0 });
        renderedHtmlMap[id] = renderMarkdown(content);
        renderedHtmlMap[`u${index}`] = renderMarkdown(turn.prompt);
      });
      this._post({ type: "history", messages, renderedHtmlMap });
    } catch (err) {
      this.postError(`Could not open the desktop session: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  attachToWebviewPanel(panel: vscode.WebviewPanel): void {
    this._panel = panel;
    panel.webview.options = { enableScripts: true };
    const model = this._options.modelId();
    panel.webview.html = getWebviewHtml(randomBytes(16).toString("hex"), panel.webview.cspSource, model);
    this._subscriptions.push(panel.webview.onDidReceiveMessage((message: unknown) => void this._onMessage(message)));
  }

  updateTierConfig(_tier: HardwareTierConfig): void {
    // The desktop engine applies its own hardware tier.
  }

  setOllamaReachable(_reachable: boolean): void {
    // The desktop engine owns its runtime connection.
  }

  postStatus(state: "idle" | "streaming" | "thinking"): void {
    this._post({ type: "status", state });
  }

  postError(message: string): void {
    this._post({ type: "error", text: message });
  }

  getStore(): { getSession(id: string): { title?: string } | null } {
    return { getSession: (id) => (id === this._sessionId && this._title ? { title: this._title } : null) };
  }

  dispose(): void {
    if (this._busy && this._sessionId) void this._options.client.call("coding.session.cancel", { sessionId: this._sessionId }).catch(() => undefined);
    for (const subscription of this._subscriptions.splice(0)) subscription.dispose();
    this._panel = null;
  }

  private _post(message: Record<string, unknown>): void {
    void this._panel?.webview.postMessage(message);
  }

  private async _onMessage(message: unknown): Promise<void> {
    const m = (message ?? {}) as { type?: unknown; text?: unknown; attachments?: unknown };
    if (m.type === "cancelStream") {
      if (this._sessionId) await this._options.client.call("coding.session.cancel", { sessionId: this._sessionId }).catch(() => undefined);
      return;
    }
    if (m.type === "clearChat") {
      this.clearChat();
      return;
    }
    if (m.type !== "sendMessage" || typeof m.text !== "string" || this._busy) return;
    const workspacePath = this._options.workspacePath();
    const attachments = resolveComposerAttachments(m.attachments, {
      workspaceRoots: workspacePath ? [workspacePath] : [],
      // The desktop coding session takes text; images are refused with a notice rather than silently dropped.
      visionCapable: false,
      modelName: "The Nexus desktop coding session",
    });
    for (const notice of attachments.notices) this.postError(notice);
    const text = composeTurnText(m.text, attachments.files).trim();
    if (!text) return;
    this._busy = true;
    this.postStatus("streaming");
    try {
      if (!this._sessionId) {
        const started = await this._options.client.call<{ sessionId: string }>("coding.session.start", {
          modelId: this._options.modelId(),
          ...(workspacePath ? { workspacePath } : {}),
        });
        this._sessionId = started.sessionId;
        this._title = m.text.slice(0, 60);
        this._post({ type: "tabSession", sessionId: this._sessionId });
      }
      const reply = await this._options.client.call<{ events?: Frame[] }>("coding.session.sendMessage", {
        sessionId: this._sessionId,
        message: text,
      });
      const events = reply.events ?? [];
      const answer = events.map((e) => (e.kind === "token" || e.kind === "text" ? (e.text ?? e.content ?? "") : "")).join("");
      const done = events.find((e) => e.kind === "done");
      this._post({ type: "token", value: answer });
      this._post({ type: "messageComplete", messageId: `proxy-${Date.now()}`, renderedHtml: renderMarkdown(answer || "_No reply text._") });
      if (done?.finishReason && !["stop", "done"].includes(done.finishReason)) {
        this.postError(done.error ? `The desktop run ended (${done.finishReason}): ${done.error}` : `The desktop run ended: ${done.finishReason}`);
      }
    } catch (err) {
      this.postError(err instanceof Error ? err.message : String(err));
    } finally {
      this._busy = false;
      this.postStatus("idle");
    }
  }
}
