// @vitest-environment jsdom
// v2.17.0 T135 (OWNER-EXT-1): the chat webview's composer accepts pasted images and Explorer-dropped files.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getWebviewHtml } from "../../../../src/panels/webview/index.js";

const posted: unknown[] = [];
let state: unknown = undefined;

function loadChatWebview(): void {
  const html = getWebviewHtml("nonce-test", "vscode-resource:", "gemma4:12b");
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.body.innerHTML = parsed.body.innerHTML;
  const script = [...parsed.querySelectorAll("script")].map((s) => s.textContent ?? "").join("\n");
  const api = {
    postMessage: (msg: unknown) => posted.push(msg),
    getState: () => state,
    setState: (next: unknown) => { state = next; },
  };
  // The runtime is the page's only script; run it with a stub of the VS Code webview API.
  new Function("acquireVsCodeApi", script)(() => api);
}

function input(): HTMLTextAreaElement {
  return document.getElementById("input") as HTMLTextAreaElement;
}

function pasteImage(name: string, type = "image/png"): void {
  const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type });
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { items: [{ kind: "file", type, getAsFile: () => file }] } });
  input().dispatchEvent(event);
}

function dropUris(uris: readonly string[]): void {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: { getData: (kind: string) => (kind === "application/vnd.code.uri-list" ? uris.join("\r\n") : ""), files: [] },
  });
  document.getElementById("footer")!.dispatchEvent(event);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  posted.length = 0;
  state = undefined;
  loadChatWebview();
});

describe("chat composer attachments", () => {
  it("shows a pasted image and an Explorer-dropped file, then sends both with the text", async () => {
    pasteImage("screenshot.png");
    dropUris(["file:///c%3A/ws/src/price.js"]);
    await settle();
    const chips = document.querySelectorAll("#attachments .attachment-chip");
    expect(chips).toHaveLength(2);
    expect(document.querySelector("#attachments .attachment-chip.image img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(document.querySelector("#attachments .attachment-chip.file")?.textContent).toContain("price.js");

    input().value = "Fix the bug";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    const sent = posted.find((msg) => (msg as { type?: string }).type === "sendMessage") as { text: string; attachments: { kind: string }[] };
    expect(sent.text).toBe("Fix the bug");
    // Images are read asynchronously, so attachment order follows readiness; the agent does not depend on it.
    expect(sent.attachments.map((a) => a.kind).sort()).toEqual(["file", "image"]);
    expect(sent.attachments.find((a) => a.kind === "image")).toMatchObject({ kind: "image", name: "screenshot.png", mimeType: "image/png" });
    expect(sent.attachments.find((a) => a.kind === "file")).toEqual({ kind: "file", uri: "file:///c%3A/ws/src/price.js" });
    expect(document.getElementById("attachments")!.hidden).toBe(true);
  });

  it("removes an attachment before sending and refuses unsupported pasted types", async () => {
    pasteImage("vector.svg", "image/svg+xml");
    dropUris(["file:///c%3A/ws/a.ts", "https://example.com/not-a-file"]);
    await settle();
    expect(document.querySelectorAll("#attachments .attachment-chip")).toHaveLength(1);
    expect(document.getElementById("messages")!.textContent).toMatch(/vector\.svg is not a PNG, JPEG, WebP or GIF image/);
    (document.querySelector("#attachments .attachment-remove") as HTMLButtonElement).click();
    expect(document.querySelectorAll("#attachments .attachment-chip")).toHaveLength(0);
    input().value = "Plain question";
    (document.getElementById("send-btn") as HTMLButtonElement).click();
    expect(posted).toContainEqual({ type: "sendMessage", text: "Plain question" });
  });

  it("shows one reply when the host restarts the stream before completing it", () => {
    const send = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }));
    send({ type: "status", state: "streaming" });
    send({ type: "token", value: "4" });
    send({ type: "status", state: "streaming" });
    send({ type: "token", value: "4" });
    send({ type: "messageComplete", messageId: "m1", renderedHtml: "<p>4</p>" });
    const replies = document.querySelectorAll("#messages .msg.assistant");
    expect(replies).toHaveLength(1);
    expect(replies[0]?.textContent).toBe("4");
  });

  it("keeps the tab's session id in webview state for restore after a reload", () => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "tabSession", sessionId: "s-42" } }));
    expect(state).toMatchObject({ sessionId: "s-42" });
    expect(document.getElementById("session-title")!.textContent).toBe("New Session");
  });

  it("names the header after a restored session's title", () => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "tabSession", sessionId: "s-42", title: "Fix the failing tests" } }));
    expect(document.getElementById("session-title")!.textContent).toBe("Fix the failing tests");
  });

  it("restores stored tool results as collapsed rows, not as messages the user typed", () => {
    const ok = `<|tool_result>\n${JSON.stringify({ name: "read_file", response: { success: true, output: "export function applyDiscount() {}" } })}\n<tool_result|>`;
    const failed = `<|tool_result>\n${JSON.stringify({ name: "edit_file", response: { success: false, output: "", error: "Edit of path src/price.js rejected by user." } })}\n<tool_result|>`;
    window.dispatchEvent(new MessageEvent("message", {
      data: {
        type: "history",
        messages: [
          { id: "u1", role: "user", content: "Fix the failing tests" },
          { id: "t1", role: "user", content: ok },
          { id: "t2", role: "user", content: failed },
        ],
        renderedHtmlMap: {},
      },
    }));
    expect(document.querySelectorAll("#messages .msg.user")).toHaveLength(1);
    const rows = [...document.querySelectorAll("#messages details.tool-result")];
    expect(rows.map((row) => row.querySelector("summary")!.textContent)).toEqual(["✓ read_file", "✗ edit_file"]);
    expect(rows[0]!.querySelector("pre")!.textContent).toBe("export function applyDiscount() {}");
    expect(rows[1]!.querySelector("pre")!.textContent).toBe("Edit of path src/price.js rejected by user.");
    expect(document.getElementById("messages")!.textContent).not.toContain("<|tool_result>");
  });
});

vi.stubGlobal("scrollTo", () => undefined);
