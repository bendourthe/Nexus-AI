// @vitest-environment jsdom
// v2.17.0 T138: a confirmation the host skipped after its timeout stops looking (and acting) live.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getWebviewHtml } from "../../../../src/panels/webview/index.js";

const posted: unknown[] = [];

function loadChatWebview(): void {
  const html = getWebviewHtml("nonce-test", "vscode-resource:", "gemma4:12b");
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.body.innerHTML = parsed.body.innerHTML;
  const script = [...parsed.querySelectorAll("script")].map((s) => s.textContent ?? "").join("\n");
  const api = { postMessage: (msg: unknown) => posted.push(msg), getState: () => undefined, setState: () => undefined };
  new Function("acquireVsCodeApi", script)(() => api);
}

const send = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }));

beforeEach(() => {
  posted.length = 0;
  loadChatWebview();
});

describe("expired confirmation cards", () => {
  it("replaces an expired confirm card's buttons with a skipped note and leaves other cards live", () => {
    send({ type: "confirmationRequest", id: "c1", description: "This will execute a shell command: node --test" });
    send({ type: "confirmationRequest", id: "c2", description: "This will execute a shell command: npm test" });
    send({ type: "confirmationExpired", id: "c1" });
    const [first, second] = [...document.querySelectorAll<HTMLElement>(".confirm-card")];
    expect(first?.classList.contains("expired")).toBe(true);
    expect(first?.querySelectorAll("button")).toHaveLength(0);
    expect(first?.textContent).toContain("node --test");
    expect(first?.textContent).toContain("No answer within 60 seconds, so this was skipped.");
    expect(second?.querySelectorAll("button")).toHaveLength(2);
  });

  it("stops an expired permission prompt from taking the next Enter typed in the composer", () => {
    send({
      type: "renderPermissionPrompt",
      id: "p1",
      toolName: "run_terminal",
      description: "Run a shell command",
      commandEcho: "node --test",
      options: [
        { key: "1", label: "Yes", value: "yes", aliases: ["y"] },
        { key: "3", label: "No", value: "no", aliases: ["n"] },
      ],
    });
    send({ type: "confirmationExpired", id: "p1" });
    const card = document.querySelector<HTMLElement>(".permission-prompt");
    expect(card?.querySelectorAll("button")).toHaveLength(0);
    expect(card?.textContent).toContain("so this was skipped");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    document.getElementById("input")!.dispatchEvent(enter);
    expect(posted.some((msg) => (msg as { type?: string }).type === "permissionPromptResponse")).toBe(false);
  });

  it("says a card was stopped when the user pressed Stop while it waited (DF-298)", () => {
    send({ type: "confirmationRequest", id: "c9", description: 'Write file "notes/b.txt"?' });
    send({ type: "confirmationExpired", id: "c9", reason: "cancelled" });
    const card = document.querySelector<HTMLElement>(".confirm-card")!;
    expect(card.querySelectorAll("button")).toHaveLength(0);
    expect(card.textContent).toContain("Stopped before this was answered, so it was skipped.");
  });

  it("ignores an expiry for a card it never showed", () => {
    expect(() => send({ type: "confirmationExpired", id: "unknown" })).not.toThrow();
  });
});

vi.stubGlobal("scrollTo", () => undefined);
