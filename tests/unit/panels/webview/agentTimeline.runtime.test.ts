// @vitest-environment jsdom
// v2.17.0 T138: agent work in the chat panel reads as activity, not as user bubbles,
// and the model's thinking is available but collapsed.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getWebviewHtml } from "../../../../src/panels/webview/index.js";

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
  loadChatWebview();
});

describe("chat panel agent timeline", () => {
  it("shows thinking in a collapsed block above the reply and closes it when the reply starts", () => {
    send({ type: "status", state: "streaming" });
    send({ type: "reasoningDelta", text: "The user greets me. " });
    send({ type: "reasoningDelta", text: "Reply briefly." });
    const block = document.querySelector<HTMLDetailsElement>("#messages details.reasoning-block")!;
    expect(block.open).toBe(false);
    expect(block.querySelector("summary")!.textContent).toBe("Thinking…");
    expect(block.querySelector(".reasoning-body")!.textContent).toBe("The user greets me. Reply briefly.");
    expect(block.nextElementSibling?.classList.contains("streaming")).toBe(true);

    send({ type: "token", value: "Hello! I'm Nexus." });
    expect(block.querySelector("summary")!.textContent).toMatch(/^Thought for \d+s$/);
    expect(document.querySelector("#messages .msg.assistant")!.textContent).toBe("Hello! I'm Nexus.");
    // A later thinking span (the next agent step) opens its own block.
    send({ type: "reasoningDelta", text: "Next step." });
    expect(document.querySelectorAll("#messages details.reasoning-block")).toHaveLength(2);
  });

  it("keeps thinking, narration and tools in step order across agent steps", () => {
    const step = (thought: string, text: string, callId: string) => {
      send({ type: "status", state: "streaming" });
      send({ type: "reasoningDelta", text: thought });
      send({ type: "token", value: text });
      send({ type: "toolUse", callId, toolName: "read_file" });
      send({ type: "toolResult", callId, success: true, summary: "ok" });
    };
    step("Plan A.", "I'll read price.js.", "c1");
    step("Plan B.", "Now slug.js.", "c2");
    send({ type: "status", state: "streaming" });
    send({ type: "token", value: "Both fixed." });
    send({ type: "messageComplete", messageId: "m1", renderedHtml: "<p>Both fixed.</p>" });
    const rows = [...document.querySelectorAll("#messages > *")]
      .filter((el) => el.matches("details.reasoning-block, .msg.assistant, details.tool-result"))
      .map((el) => (el.matches("details.reasoning-block") ? "think" : el.matches(".msg.assistant") ? `say:${el.textContent}` : "tool"));
    expect(rows).toEqual(["think", "say:I'll read price.js.", "tool", "think", "say:Now slug.js.", "tool", "say:Both fixed."]);
    // Each tool row names its tool, as Claude Code does.
    expect([...document.querySelectorAll("#messages details.tool-result summary")].map((s) => s.textContent)).toEqual(["✓ read_file", "✓ read_file"]);
  });

  it("restores a loop note as an activity row, not as a message the user typed", () => {
    send({
      type: "history",
      messages: [
        { id: "u1", role: "user", content: "Fix it" },
        { id: "n1", role: "user", content: "[SYSTEM] Task cannot complete without verification. Run a verification tool." },
      ],
      renderedHtmlMap: {},
    });
    expect(document.querySelectorAll("#messages .msg.user")).toHaveLength(1);
    const note = document.querySelector("#messages .agent-note")!;
    expect(note.textContent).toBe("Task cannot complete without verification. Run a verification tool.");
  });

  it("draws the thinking indicator as three dots, not period characters", () => {
    send({ type: "renderThoughtMetaRow", status: "thinking", durationMs: null });
    const bullet = document.querySelector("#messages .thought-meta-row .thought-meta-bullet")!;
    expect(bullet.querySelectorAll(".thought-meta-dot")).toHaveLength(3);
    expect(bullet.textContent).toBe("");
  });
});

vi.stubGlobal("scrollTo", () => undefined);
