// v2.17.0 T137 (OWNER-EXT-1): desktop proxy mode uses the same tabbed chat, one desktop session per tab.
import * as vscode from "vscode";
import { describe, expect, it, vi } from "vitest";

import { ProxyChatEngine, ProxySessionSource } from "../../../src/activation/proxyChatEngine.js";
import type { IpcClient } from "../../../src/desktop/ipcClient.js";

function fakeClient(responses: Record<string, unknown>) {
  const calls: { method: string; params: unknown }[] = [];
  const client = {
    call: vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      const value = responses[method];
      if (value instanceof Error) throw value;
      return value;
    }),
  } as unknown as IpcClient;
  return { client, calls };
}

function attach(engine: ProxyChatEngine) {
  const panel = vscode.window.createWebviewPanel("nexus.coding.chatEditor", "", 1);
  let receive: (msg: unknown) => void = () => undefined;
  vi.mocked(panel.webview.onDidReceiveMessage).mockImplementation(((listener: (msg: unknown) => void) => {
    receive = listener;
    return { dispose: vi.fn() };
  }) as never);
  engine.attachToWebviewPanel(panel);
  const posted = () => vi.mocked(panel.webview.postMessage).mock.calls.map((call) => call[0] as Record<string, unknown>);
  return { panel, send: (msg: unknown) => receive(msg), posted };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ProxyChatEngine", () => {
  it("renders the shared chat page and runs a turn in a new desktop session", async () => {
    const { client, calls } = fakeClient({
      "coding.session.start": { sessionId: "desk-1" },
      "coding.session.sendMessage": { events: [{ kind: "token", text: "All **done**." }, { kind: "done", finishReason: "stop" }] },
    });
    const engine = new ProxyChatEngine({ client, modelId: () => "gemma-4-12b-it-gguf", workspacePath: () => undefined });
    const tab = attach(engine);
    expect(tab.panel.webview.html).toContain('id="attachments"');
    tab.send({ type: "sendMessage", text: "Fix the tests" });
    await settle();
    await settle();
    expect(calls.map((c) => c.method)).toEqual(["coding.session.start", "coding.session.sendMessage"]);
    expect(engine.sessionId).toBe("desk-1");
    const messages = tab.posted();
    expect(messages).toContainEqual({ type: "tabSession", sessionId: "desk-1" });
    expect(messages).toContainEqual({ type: "token", value: "All **done**." });
    expect(messages.find((m) => m.type === "messageComplete")?.renderedHtml).toContain("<strong>done</strong>");
    expect(messages.at(-1)).toEqual({ type: "status", state: "idle" });
  });

  it("restores a desktop session's turns as history", async () => {
    const { client } = fakeClient({ "coding.session.resume": { title: "Old", turns: [{ prompt: "Hi", assistantText: "Hello" }] } });
    const engine = new ProxyChatEngine({ client, modelId: () => "m", workspacePath: () => undefined });
    const tab = attach(engine);
    await engine.loadSession("desk-9");
    const history = tab.posted().find((m) => m.type === "history") as { messages: { role: string; content: string }[] };
    expect(history.messages.map((m) => `${m.role}:${m.content}`)).toEqual(["user:Hi", "assistant:Hello"]);
    expect(engine.getStore().getSession("desk-9")).toEqual({ title: "Old" });
  });

  it("cancels through the desktop and explains images it cannot send", async () => {
    const { client, calls } = fakeClient({ "coding.session.start": { sessionId: "desk-2" }, "coding.session.sendMessage": { events: [] }, "coding.session.cancel": {} });
    const engine = new ProxyChatEngine({ client, modelId: () => "m", workspacePath: () => undefined });
    const tab = attach(engine);
    tab.send({ type: "sendMessage", text: "Look", attachments: [{ kind: "image", name: "a.png", mimeType: "image/png", base64: "iVBORw0KGgo=" }] });
    await settle();
    await settle();
    expect(tab.posted()).toContainEqual(expect.objectContaining({ type: "error", text: expect.stringMatching(/does not read images/) }));
    tab.send({ type: "cancelStream" });
    await settle();
    expect(calls).toContainEqual({ method: "coding.session.cancel", params: { sessionId: "desk-2" } });
  });
});

describe("ProxySessionSource", () => {
  it("lists desktop sessions for the sidebar and tells it to redraw", async () => {
    const onChange = vi.fn();
    const { client } = fakeClient({ "coding.session.list": { sessions: [{ sessionId: "s1", title: "Agent run", updatedAt: "2026-11-27T20:00:00Z", messageCount: 4 }] } });
    const source = new ProxySessionSource(client, onChange);
    await source.refresh();
    expect(source.listSessions()).toEqual([{ id: "s1", title: "Agent run", updatedAt: Date.parse("2026-11-27T20:00:00Z"), messages: { length: 4 } }]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
