// v2.17.0 T133 (OWNER-EXT-1): one editor tab and one session engine per chat session.
import * as vscode from "vscode";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CHAT_TAB_VIEW_TYPE, ChatTabManager, DEFAULT_TAB_TITLE, type ChatTabEngine } from "../../../src/panels/ChatTabManager.js";

let nextSession = 0;

function fakeEngine(shared: object) {
  let sessionId: string | null = null;
  return {
    shared,
    getShared: () => shared,
    get sessionId() { return sessionId; },
    clearChat: vi.fn(() => { sessionId = `new-${++nextSession}`; }),
    loadSession: vi.fn((id: string) => { sessionId = id; }),
    attachToWebviewPanel: vi.fn(),
    updateTierConfig: vi.fn(),
    setOllamaReachable: vi.fn(async () => undefined),
    postStatus: vi.fn(),
    postError: vi.fn(),
    getStore: () => ({ getSession: (id: string) => (id === "s-known" ? { title: "Fix the failing tests" } : null) }),
    dispose: vi.fn(),
  };
}

type FakeEngine = ReturnType<typeof fakeEngine>;

function setup() {
  const shared = {};
  const base = fakeEngine(shared);
  const engines: FakeEngine[] = [];
  const manager = new ChatTabManager({
    extensionUri: { fsPath: "/ext" } as vscode.Uri,
    base: base as unknown as ChatTabEngine,
    // In-process activation builds each tab's engine on the base engine's shared services.
    createEngine: () => {
      const engine = fakeEngine(shared);
      engines.push(engine);
      return engine as unknown as ChatTabEngine;
    },
  });
  return { manager, base, engines, shared };
}

beforeEach(() => {
  vi.mocked(vscode.window.createWebviewPanel).mockClear();
});

describe("ChatTabManager", () => {
  it("opens each new chat in its own tab with its own engine on the shared services", () => {
    const { manager, engines, shared } = setup();
    manager.openNew();
    manager.openNew();
    expect(manager.size).toBe(2);
    expect(engines).toHaveLength(2);
    expect(engines[0]).not.toBe(engines[1]);
    expect(engines.every((engine) => engine.shared === shared)).toBe(true);
    expect(engines.every((engine) => engine.clearChat.mock.calls.length === 1)).toBe(true);
    expect(new Set(manager.openSessionIds()).size).toBe(2);
    const created = vi.mocked(vscode.window.createWebviewPanel).mock.calls;
    expect(created.every((call) => call[0] === CHAT_TAB_VIEW_TYPE)).toBe(true);
    expect(created.every((call) => (call[3] as vscode.WebviewPanelOptions).retainContextWhenHidden === true)).toBe(true);
  });

  it("focuses the tab already showing a session instead of opening a second one", () => {
    const { manager, engines } = setup();
    const panel = manager.openSession("s-known");
    expect(panel.title).toBe("Fix the failing tests");
    expect(vi.mocked(panel.webview.postMessage)).toHaveBeenCalledWith({ type: "tabSession", sessionId: "s-known", title: "Fix the failing tests" });
    const again = manager.openSession("s-known");
    expect(again).toBe(panel);
    expect(manager.size).toBe(1);
    expect(engines).toHaveLength(1);
    expect(vi.mocked(panel.reveal)).toHaveBeenCalled();
  });

  it("disposes a tab's engine when its tab closes, leaving the others running", () => {
    const { manager, engines } = setup();
    const first = manager.openNew();
    manager.openNew();
    first.dispose();
    expect(engines[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(engines[1]?.dispose).not.toHaveBeenCalled();
    expect(manager.size).toBe(1);
  });

  it("restores a reloaded tab to its saved session, or a new one without state", () => {
    const { manager, engines } = setup();
    manager.restore(vscode.window.createWebviewPanel(CHAT_TAB_VIEW_TYPE, "", 1), { sessionId: "s-known" });
    manager.restore(vscode.window.createWebviewPanel(CHAT_TAB_VIEW_TYPE, "", 1), undefined);
    expect(engines[0]?.loadSession).toHaveBeenCalledWith("s-known");
    expect(engines[1]?.clearChat).toHaveBeenCalledTimes(1);
    expect(manager.size).toBe(2);
  });

  it("applies tier and reachability to the base, open tabs and tabs opened later", () => {
    const { manager, base, engines } = setup();
    manager.openNew();
    const tier = { id: 2 } as never;
    manager.updateTierConfig(tier);
    manager.setOllamaReachable(false);
    manager.openNew();
    for (const engine of [base, ...engines]) {
      expect(engine.updateTierConfig).toHaveBeenCalledWith(tier);
      expect(engine.setOllamaReachable).toHaveBeenCalledWith(false);
    }
  });

  it("titles a tab after its session, falling back to the default", () => {
    const { manager } = setup();
    expect(manager.openNew().title).toBe(DEFAULT_TAB_TITLE);
  });

  it("names an untitled tab from its first message", () => {
    const { manager } = setup();
    const panel = manager.openNew();
    const listener = vi.mocked(panel.webview.onDidReceiveMessage).mock.calls.at(-1)?.[0] as (msg: unknown) => void;
    listener({ type: "sendMessage", text: "/clear" });
    expect(panel.title).toBe(DEFAULT_TAB_TITLE);
    listener({ type: "sendMessage", text: "Fix the failing price test" });
    expect(panel.title).toBe("Fix the failing price test");
    listener({ type: "sendMessage", text: "Second message" });
    expect(panel.title).toBe("Fix the failing price test");
  });
});
