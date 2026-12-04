// @vitest-environment jsdom
// v2.17.0 T138 (DF-289): the chat CSP sets require-trusted-types-for 'script'. In VS Code a
// plain string written to innerHTML throws, so restored history, rendered replies and diffs
// never appeared. jsdom has no Trusted Types, so this test enforces the same rule.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getWebviewHtml } from "../../../../src/panels/webview/index.js";

interface TrustedHtml { readonly trusted: string }
const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!;
const policies: string[] = [];

function enforceTrustedTypes(): void {
  Object.defineProperty(Element.prototype, "innerHTML", {
    configurable: true,
    get: descriptor.get,
    set(this: Element, value: unknown) {
      if (typeof value === "string") {
        throw new TypeError("Failed to set the 'innerHTML' property on 'Element': This document requires 'TrustedHTML' assignment.");
      }
      descriptor.set!.call(this, (value as TrustedHtml).trusted);
    },
  });
}

function loadChatWebview(): void {
  const html = getWebviewHtml("nonce-test", "vscode-resource:", "gemma4:12b");
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.body.innerHTML = parsed.body.innerHTML;
  const script = [...parsed.querySelectorAll("script")].map((s) => s.textContent ?? "").join("\n");
  const api = { postMessage: () => undefined, getState: () => undefined, setState: () => undefined };
  new Function("acquireVsCodeApi", script)(() => api);
}

const send = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }));

beforeEach(() => {
  policies.length = 0;
  vi.stubGlobal("trustedTypes", {
    createPolicy: (name: string, rules: { createHTML: (s: string) => string }) => {
      policies.push(name);
      return { createHTML: (s: string): TrustedHtml => ({ trusted: rules.createHTML(s) }) };
    },
  });
  loadChatWebview();
  enforceTrustedTypes();
});

afterEach(() => {
  Object.defineProperty(Element.prototype, "innerHTML", descriptor);
  vi.unstubAllGlobals();
});

describe("chat webview under Trusted Types", () => {
  it("creates one named policy", () => {
    expect(policies).toEqual(["nexus-chat"]);
  });

  it("draws a restored session's history", () => {
    send({
      type: "history",
      messages: [
        { id: "u1", role: "user", content: "Fix the failing tests" },
        { id: "a1", role: "assistant", content: "Done." },
      ],
      renderedHtmlMap: { a1: "<p><strong>Done.</strong></p>" },
    });
    const bubbles = document.querySelectorAll("#messages .msg");
    expect(bubbles).toHaveLength(2);
    expect(bubbles[1]?.querySelector("strong")?.textContent).toBe("Done.");
  });

  it("replaces the streamed text with the rendered reply", () => {
    send({ type: "status", state: "streaming" });
    send({ type: "token", value: "**ok**" });
    send({ type: "messageComplete", messageId: "m1", renderedHtml: "<p><strong>ok</strong></p>" });
    expect(document.querySelector("#messages .msg.assistant strong")?.textContent).toBe("ok");
  });

  it("draws a diff preview", () => {
    send({ type: "diffPreview", callId: "c1", filePath: "src/price.js", diff: "-a\n+b", requiresConfirmation: false });
    expect(document.getElementById("messages")!.textContent).toContain("src/price.js");
  });
});

describe("webview scripts write HTML only through their policy", () => {
  it.each(["src/panels/webview/runtime.ts", "src/panels/webview/traceDashboard.ts"])("%s", (file) => {
    const source = readFileSync(path.resolve(file), "utf8");
    const writes = source.split("\n").filter((line) => /\.innerHTML\s*=/.test(line));
    expect(writes.map((line) => line.trim())).toEqual(["el.innerHTML = htmlPolicy ? htmlPolicy.createHTML(html) : html;"]);
  });
});
