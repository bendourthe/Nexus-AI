// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { getWebviewHtml } from "../../../../src/panels/webview/index.js";

it("names the restart review, cancels without saving and ignores drafts for the previous tab", () => {
  const html = getWebviewHtml("nonce-test", "vscode-resource:", "gemma4:12b");
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.body.innerHTML = parsed.body.innerHTML;
  const script = [...parsed.querySelectorAll("script")].map(s => s.textContent).join("\n");
  let state = { sessionId: "first-session" };
  const postMessage = vi.fn();
  const api = { postMessage, getState: () => state, setState: (next: typeof state) => { state = next; } };
  new Function("acquireVsCodeApi", script)(() => api);
  const send = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }));
  const draft = { type: "restartResult", result: { sessionId: state.sessionId, key: "review-key", text: "Fix the test" } };
  const prototype = HTMLDialogElement.prototype;
  const descriptors = Object.getOwnPropertyDescriptors(prototype);
  try {
    prototype.showModal = function () { this.open = true; };
    prototype.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
    send({ ...draft, result: { ...draft.result, files: ["example.ts"], activityIncomplete: true } });
    const dialog = document.querySelector<HTMLDialogElement>("#restart-review")!;
    expect(dialog.querySelector("pre")?.textContent).toBe(
      "example.ts not reverted (discard them in git if needed)\n" +
      "This restored session may omit earlier file edits and terminal commands. Restarting leaves those changes in place."
    );
    expect(dialog.open).toBe(true);
    const label = dialog.getAttribute("aria-labelledby");
    expect(document.getElementById(label!)?.textContent).toBe("Restart fresh");
    const editor = dialog.querySelector("textarea")!;
    expect(editor.getAttribute("aria-label")).toBe("Reviewed lessons");
    editor.value = "Discard this edit";
    const cancel = [...dialog.querySelectorAll("button")].find(button => button.textContent === "Cancel");
    cancel!.click();
    expect(dialog.isConnected).toBe(false);
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "restartFresh" }));
    send(draft);
    expect(document.querySelector("#restart-review")).toBeTruthy();
    expect(document.querySelector("#restart-review")?.textContent).not.toContain("may omit earlier");
    send({ type: "tabSession", sessionId: "second-session" });
    send(draft);
    expect(document.querySelector("#restart-review")).toBeNull();
  } finally {
    for (const method of ["showModal", "close"] as const) {
      if (descriptors[method]) Object.defineProperty(prototype, method, descriptors[method]);
      else Reflect.deleteProperty(prototype, method);
    }
  }
});
