# lastthought.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/lastthought.mjs`.

SHA-256 of the 1469 source bytes is `5fcab0c153d364b04fded344f57f278ef0997c269bbdb26e89c2565254efefef`.

````javascript
﻿// Print the length, head and tail of the last N thinking blocks in a chat frame.
// Usage: node lastthought.mjs <port> <frameIndex> [count]
const [port, index, count = "2"] = process.argv.slice(2);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = list.filter((t) => t.type === "iframe" && String(t.url).includes("extensionId=nexus-coding.nexus-coding"))[Number(index)];
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
const value = await new Promise((resolve) => {
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m.error ? { error: m.error } : (m.result?.exceptionDetails ? { exception: m.result.exceptionDetails.exception?.description } : m.result?.result?.value)); };
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { returnByValue: true, expression: `(() => { const f = document.getElementById('active-frame'); const d = f ? f.contentDocument : document; return [...d.querySelectorAll('.reasoning-block .reasoning-body')].slice(-${Number(count)}).map(b => b.textContent); })()` } }));
});
ws.close(); console.log("raw:", JSON.stringify(value)?.slice(0, 300));
for (const text of value ?? []) {
  console.log(`=== ${text.length} chars`);
  console.log("HEAD:", text.slice(0, 700).replace(/\s+/g, " "));
  console.log("TAIL:", text.slice(-900).replace(/\s+/g, " "));
}


````
