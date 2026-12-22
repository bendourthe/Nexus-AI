# ans.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/ans.mjs`.

SHA-256 of the 2332 source bytes is `1c1d21b89203aca127a5ced83be54f41933e55d1af36030c0c3b7017669d66ad`.

````javascript
// Answer (or stop) whatever approval card is pending in one chat tab, then report the tab state.
// Usage: node ans.mjs <port> <frameIndex> <yes|no|stop|peek>
const [port, index, action] = process.argv.slice(2);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const frames = list.filter((t) => t.type === "iframe" && String(t.url).includes("extensionId=nexus-coding.nexus-coding"));
const target = frames[Number(index)];
if (!target) { console.log(JSON.stringify({ frames: frames.length, error: "no such frame" })); process.exit(1); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
const body = `
  const f = document.getElementById('active-frame'); const document2 = f ? f.contentDocument : document;
  const card = [...document2.querySelectorAll('.permission-prompt, .confirm-card')].find(c => [...c.querySelectorAll('button')].some(b => !b.disabled && b.offsetParent));
  let did = null;
  const act = ${JSON.stringify(action)};
  if (act === 'stop') { const qs = document2.querySelector('.queued-stop-btn'); if (qs && qs.offsetParent) { qs.click(); did = 'queued-stop'; } else { const c = document2.getElementById('cancel-btn'); if (c && !c.hidden) { c.click(); did = 'cancel'; } } }
  else if (card && act !== 'peek') { const re = act === 'no' ? /^(No|. ?Skip)/ : /^(Yes|. ?Apply)/; const b = [...card.querySelectorAll('button')].find(x => re.test(x.innerText.trim())); if (b) { b.click(); did = b.innerText.trim(); } }
  return { frames: ${frames.length}, did, card: card ? card.innerText.replace(/\\s+/g, ' ').slice(0, 300) : null, status: document2.getElementById('status-dot')?.className, tail: (document2.getElementById('messages')?.innerText || '').slice(-600) };`;
const r = await send("Runtime.evaluate", { expression: `(() => { ${body} })()`, returnByValue: true });
console.log(JSON.stringify(r.result?.result?.value ?? r.result, null, 1));
ws.close();
````
