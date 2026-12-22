# fconsole.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/fconsole.mjs`.

SHA-256 of the 1598 source bytes is `cfc196692e1ea73d5ab30b02ef909d55acbb181d19201be475ae0644a1bc8a43`.

````javascript
// Print buffered console messages and exceptions from every Nexus chat frame target (inner and outer).
// Usage: node fconsole.mjs <port>
const port = process.argv[2];
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const targets = list.filter((t) => String(t.url).includes("nexus-coding") || (t.type === "iframe" && String(t.url).includes("vscode-webview")));
for (const t of targets) {
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const out = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Console.messageAdded") out.push(`console.${m.params.message.level}: ${String(m.params.message.text).slice(0, 400)}`);
    if (m.method === "Log.entryAdded") out.push(`log.${m.params.entry.level}: ${String(m.params.entry.text).slice(0, 400)}`);
    if (m.method === "Runtime.exceptionThrown") {
      const d = m.params.exceptionDetails;
      const frames = (d.stackTrace?.callFrames ?? []).map((f) => `${f.functionName || "(anon)"}@${String(f.url).split("?")[0].slice(-40)}:${f.lineNumber + 1}:${f.columnNumber + 1}`);
      out.push(`exception: ${d.exception?.description?.split("\n")[0]} | ${frames.join(" < ")}`);
    }
  };
  let id = 0;
  for (const method of ["Runtime.enable", "Log.enable", "Console.enable"]) ws.send(JSON.stringify({ id: ++id, method }));
  await new Promise((r) => setTimeout(r, 2500));
  ws.close();
  console.log(`== ${t.type} ${String(t.url).slice(0, 110)}`);
  for (const line of out) console.log(line);
}
````
