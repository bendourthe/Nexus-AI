/**
 * v2.17.0 T066 (DF-225, DF-227) -- the proxy branch's real panels.
 *
 * Chat, Memory and Traces call the desktop sidecar through the extension's
 * IPC client, so a proxied session uses the desktop engine, stores, approvals
 * and cancel. The webviews run no remote content: scripts are limited by a
 * nonce CSP and every message from the webview is checked before it reaches
 * the client.
 */

import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import type { IpcClient } from "../desktop/ipcClient.js";

type Frame = { kind?: string; text?: string; content?: string; finishReason?: string };

function shell(title: string, body: string, script: string): { html: string } {
  const nonce = randomBytes(16).toString("hex");
  return {
    html:
      `<!doctype html><html><head><meta charset="utf-8">` +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">` +
      `<style>body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:8px}` +
      `#log{white-space:pre-wrap;font-size:0.9em}textarea{width:100%;box-sizing:border-box}` +
      `.muted{opacity:.75;font-size:.85em}button{margin-top:4px}</style></head>` +
      `<body><h3>${title}</h3>${body}<script nonce="${nonce}">const vscode=acquireVsCodeApi();${script}</script></body></html>`,
  };
}

function textOf(events: readonly Frame[]): string {
  return events.map((e) => (e.kind === "token" || e.kind === "text" ? (e.text ?? e.content ?? "") : "")).join("");
}

/** Chat: one desktop coding session per panel; New chat starts another. */
export class ProxyChatViewProvider implements vscode.WebviewViewProvider {
  private _view: vscode.WebviewView | undefined;
  private _sessionId: string | null = null;

  constructor(
    private readonly _client: IpcClient,
    private readonly _modelId: () => string,
    private readonly _workspacePath: () => string | undefined,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this._view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = shell(
      "Nexus Code (desktop)",
      `<div id="log" data-testid="proxy-chat-log"></div><textarea id="input" rows="3" aria-label="Message"></textarea>` +
        `<button id="send">Send</button> <button id="cancel">Stop</button><p class="muted" id="status"></p>`,
      `const log=document.getElementById('log'),input=document.getElementById('input'),status=document.getElementById('status');` +
        `document.getElementById('send').onclick=()=>{const text=input.value.trim();if(!text)return;input.value='';vscode.postMessage({type:'send',text});};` +
        `document.getElementById('cancel').onclick=()=>vscode.postMessage({type:'cancel'});` +
        `window.addEventListener('message',e=>{const m=e.data;if(m.type==='append'){log.textContent+=m.text;}if(m.type==='status'){status.textContent=m.text;}if(m.type==='clear'){log.textContent='';}});`,
    ).html;
    view.webview.onDidReceiveMessage((message: unknown) => void this._onMessage(message));
  }

  /** Start a fresh session on the next message. */
  newChat(): void {
    this._sessionId = null;
    void this._view?.webview.postMessage({ type: "clear" });
  }

  /** Continue a desktop session the user picked. */
  async openSession(sessionId: string): Promise<void> {
    const resumed = await this._client.call<{ turns?: Array<{ prompt: string; assistantText?: string }> }>("coding.session.resume", { sessionId });
    this._sessionId = sessionId;
    await this._view?.webview.postMessage({ type: "clear" });
    for (const turn of resumed.turns ?? []) {
      await this._view?.webview.postMessage({ type: "append", text: `You: ${turn.prompt}\nNexus: ${turn.assistantText ?? ""}\n\n` });
    }
  }

  private async _onMessage(message: unknown): Promise<void> {
    const m = message as { type?: unknown; text?: unknown };
    const post = (type: string, text: string): void => void this._view?.webview.postMessage({ type, text });
    if (m.type === "cancel") {
      if (this._sessionId) await this._client.call("coding.session.cancel", { sessionId: this._sessionId }).catch(() => undefined);
      return;
    }
    if (m.type !== "send" || typeof m.text !== "string" || !m.text.trim()) return;
    try {
      if (!this._sessionId) {
        const workspacePath = this._workspacePath();
        const started = await this._client.call<{ sessionId: string }>("coding.session.start", {
          modelId: this._modelId(),
          ...(workspacePath ? { workspacePath } : {}),
        });
        this._sessionId = started.sessionId;
      }
      post("append", `You: ${m.text}\n`);
      post("status", "Working in the Nexus desktop app...");
      const reply = await this._client.call<{ events?: Frame[] }>("coding.session.sendMessage", {
        sessionId: this._sessionId,
        message: m.text,
      });
      const events = reply.events ?? [];
      const done = events.find((e) => e.kind === "done");
      post("append", `Nexus: ${textOf(events)}\n\n`);
      post("status", done?.finishReason && done.finishReason !== "stop" ? `Ended: ${done.finishReason}` : "");
    } catch (err) {
      post("status", err instanceof Error ? err.message : String(err));
    }
  }
}

/** Memory: the desktop memory snapshot, with Forget routed through its confirm flow. */
export class ProxyMemoryViewProvider implements vscode.WebviewViewProvider {
  constructor(private readonly _client: IpcClient) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    view.webview.html = shell(
      "Memory (desktop)",
      `<button id="refresh">Refresh</button><div id="log" data-testid="proxy-memory-log"></div>`,
      `document.getElementById('refresh').onclick=()=>vscode.postMessage({type:'refresh'});` +
        `window.addEventListener('message',e=>{if(e.data.type==='show')document.getElementById('log').textContent=e.data.text;});vscode.postMessage({type:'refresh'});`,
    ).html;
    view.webview.onDidReceiveMessage(async (message: unknown) => {
      if ((message as { type?: unknown }).type !== "refresh") return;
      try {
        const snapshot = await this._client.call<{ layers?: Record<string, unknown[]> }>("coding.memory.snapshot", {});
        const lines = Object.entries(snapshot.layers ?? {}).map(([layer, rows]) => `${layer}: ${Array.isArray(rows) ? rows.length : 0} entries`);
        await view.webview.postMessage({ type: "show", text: lines.join("\n") || "No memory yet." });
      } catch (err) {
        await view.webview.postMessage({ type: "show", text: err instanceof Error ? err.message : String(err) });
      }
    });
  }
}

/** Traces: the desktop trace feed for recent runs. */
export class ProxyTraceViewProvider implements vscode.WebviewViewProvider {
  constructor(private readonly _client: IpcClient) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    view.webview.html = shell(
      "Traces (desktop)",
      `<button id="refresh">Refresh</button><div id="log" data-testid="proxy-trace-log"></div>`,
      `document.getElementById('refresh').onclick=()=>vscode.postMessage({type:'refresh'});` +
        `window.addEventListener('message',e=>{if(e.data.type==='show')document.getElementById('log').textContent=e.data.text;});vscode.postMessage({type:'refresh'});`,
    ).html;
    view.webview.onDidReceiveMessage(async (message: unknown) => {
      if ((message as { type?: unknown }).type !== "refresh") return;
      try {
        const feed = await this._client.call<{ spans?: unknown[]; traces?: unknown[] }>("coding.trace.subscribe", {});
        const count = (feed.spans ?? feed.traces ?? []).length;
        await view.webview.postMessage({ type: "show", text: `${count} trace records from the desktop app.` });
      } catch (err) {
        await view.webview.postMessage({ type: "show", text: err instanceof Error ? err.message : String(err) });
      }
    });
  }
}
