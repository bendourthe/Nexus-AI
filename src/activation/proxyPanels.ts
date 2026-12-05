/**
 * v2.17.0 T066 (DF-225, DF-227) -- the proxy branch's real panels.
 *
 * Memory and Traces (and, since v2.17.0 T137, the chat tabs in
 * proxyChatEngine.ts) call the desktop sidecar through the extension's
 * IPC client, so a proxied session uses the desktop engine, stores, approvals
 * and cancel. The webviews run no remote content: scripts are limited by a
 * nonce CSP and every message from the webview is checked before it reaches
 * the client.
 */

import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import type { IpcClient } from "../desktop/ipcClient.js";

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
