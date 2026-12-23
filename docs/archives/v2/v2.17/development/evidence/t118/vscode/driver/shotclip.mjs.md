# shotclip.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/shotclip.mjs`.

SHA-256 of the 1523 source bytes is `5b869054b94a078b11a1ec4af4bab9dbfd67fd55b32a88e064d189cd5faca99a`.

````javascript
// Screenshot the active editor area of the workbench (the visible chat tab), clipped and capped near 1500px wide.
// Usage: node shotclip.mjs <port> <outPng>
import { writeFileSync } from "node:fs";
const [port, out] = process.argv.slice(2);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const bench = list.find((t) => t.type === "page" && /workbench\.html/.test(String(t.url)));
const ws = new WebSocket(bench.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
const rect = (await send("Runtime.evaluate", {
  expression: `(() => { const el = document.querySelector('.editor-group-container.active') || document.querySelector('.editor-group-container'); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
  returnByValue: true,
})).result.result.value;
const scale = Math.min(1, 1500 / Math.max(rect.width, rect.height));
const shot = await send("Page.captureScreenshot", { format: "png", clip: { ...rect, scale } });
writeFileSync(out, Buffer.from(shot.result.data, "base64"));
console.log(JSON.stringify({ rect, scale }));
ws.close();
````
