// List workbench editor tabs and, per Nexus chat frame, its load state, session state and message count.
// Usage: node tabs.mjs <port>
const port = process.argv[2];
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
async function evalIn(target, expression) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const result = await new Promise((resolve) => {
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m.result?.result?.value); };
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
  });
  ws.close();
  return result;
}
const bench = list.find((t) => t.type === "page" && /workbench\.html/.test(String(t.url)));
const tabs = await evalIn(bench, `[...document.querySelectorAll('.tabs-container .tab')].map(t => (t.classList.contains('active') ? '* ' : '  ') + t.getAttribute('aria-label'))`);
console.log(JSON.stringify({ tabs }, null, 1));
const frames = list.filter((t) => t.type === "iframe" && String(t.url).includes("extensionId=nexus-coding.nexus-coding"));
for (const [i, f] of frames.entries()) {
  const info = await evalIn(f, `(() => { const fr = document.getElementById('active-frame'); const d = fr && fr.contentDocument; if (!d) return { loaded: false }; return { loaded: true, title: d.title, ready: d.readyState, messages: d.querySelectorAll('#messages .msg').length, input: !!d.getElementById('input'), header: (d.querySelector('header, #header')?.innerText || '').slice(0, 120) }; })()`);
  console.log(i, JSON.stringify(info));
}
