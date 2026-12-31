# cdp.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/cdp.mjs`.

SHA-256 of the 3655 source bytes is `15879c33db1b5e651b05c0cb26797744646974c7ef9b20d7357e03686b4744f7`.

````javascript
// Minimal CDP client for the installed Nexus shell's WebView2 debug port (Node 22+, built-in WebSocket).
import { writeFileSync } from "node:fs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function connect(port, urlPattern = /tauri\.localhost/) {
  const deadline = Date.now() + 120000;
  let page = null;
  while (!page && Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      page = list.find((t) => t.type === "page" && urlPattern.test(String(t.url)));
    } catch { /* not listening yet */ }
    if (!page) await sleep(1000);
  }
  if (!page) throw new Error("debug-port-timeout");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "evaluate failed");
    return r.result?.result?.value;
  };
  const rectOf = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()`);
  const mouseClick = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  const click = async (selector) => {
    const r = await rectOf(selector);
    if (!r || r.w === 0) throw new Error(`not clickable: ${selector}`);
    await mouseClick(r.x, r.y);
    return r;
  };
  // Click a button whose visible text matches, inside an optional container selector.
  const clickText = async (text, within = "body") => {
    const marker = `t118-${Date.now()}`;
    const ok = await evaluate(`(() => { const root = document.querySelector(${JSON.stringify(within)}); if (!root) return false; const b = [...root.querySelectorAll("button")].find((x) => x.innerText.trim() === ${JSON.stringify(text)}); if (!b) return false; b.setAttribute("data-t118", ${JSON.stringify(marker)}); return true; })()`);
    if (!ok) throw new Error(`button not found: ${text}`);
    return click(`[data-t118="${marker}"]`);
  };
  const type = async (selector, text) => {
    await click(selector);
    await send("Input.insertText", { text });
  };
  const screenshot = async (file) => {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    if (shot.result?.data) writeFileSync(file, Buffer.from(shot.result.data, "base64"));
    return Boolean(shot.result?.data);
  };
  const ipc = (method, params = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke("ipc_call", { method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)} })`);
  return { page, ws, send, evaluate, click, clickText, type, screenshot, ipc, rectOf, close: () => ws.close() };
}
````
