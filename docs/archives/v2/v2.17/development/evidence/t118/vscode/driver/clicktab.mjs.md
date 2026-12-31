# clicktab.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/clicktab.mjs`.

SHA-256 of the 1697 source bytes is `8f72b543bfb3fd33db29ac356b015225992b461c17803e7d50a50cc0f68cf3a9`.

````javascript
// Click a workbench editor tab whose label starts with the given text, then save a window screenshot.
// Usage: node clicktab.mjs <port> <labelPrefix> <screenshotPath>
import { writeFileSync } from "node:fs";
const [port, prefix, shotPath] = process.argv.slice(2);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const bench = list.find((t) => t.type === "page" && /workbench\.html/.test(String(t.url)));
const ws = new WebSocket(bench.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
const clicked = await send("Runtime.evaluate", {
  expression: `(() => { const t = [...document.querySelectorAll('.tabs-container .tab')].find(x => (x.getAttribute('aria-label') || '').startsWith(${JSON.stringify(prefix)})); if (!t) return false; t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); t.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 })); t.click(); return t.getAttribute('aria-label'); })()`,
  returnByValue: true,
});
console.log(JSON.stringify({ clicked: clicked.result?.result?.value }));
await new Promise((r) => setTimeout(r, 6000));
const shot = await send("Page.captureScreenshot", { format: "png" });
if (shot.result?.data && shotPath) writeFileSync(shotPath, Buffer.from(shot.result.data, "base64"));
ws.close();
````
