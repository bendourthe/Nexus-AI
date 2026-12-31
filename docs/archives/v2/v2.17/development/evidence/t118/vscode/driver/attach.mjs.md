# attach.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/attach.mjs`.

SHA-256 of the 2442 source bytes is `365ad635b463c66fac7b15596b499716d67bbd656a9af052eceea8c3d088788d`.

````javascript
// Paste a generated PNG and drop a workspace file into one chat tab's composer, then report the chips.
// Usage: node attach.mjs <port> <frameIndex> <fileUri>
const [port, index, fileUri] = process.argv.slice(2);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = list.filter((t) => t.type === "iframe" && String(t.url).includes("extensionId=nexus-coding.nexus-coding"))[Number(index)];
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
const evaluate = (expression) => new Promise((resolve) => {
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m.result?.exceptionDetails ? { exception: m.result.exceptionDetails.exception?.description } : m.result?.result?.value); };
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
});
const result = await evaluate(`(async () => {
  const f = document.getElementById('active-frame');
  const d = f ? f.contentDocument : document;
  const w = f ? f.contentWindow : window;
  // A 64x64 PNG: a solid red square with a blue diagonal, drawn on a canvas.
  const c = d.createElement('canvas'); c.width = 64; c.height = 64;
  const g = c.getContext('2d'); g.fillStyle = '#d62828'; g.fillRect(0, 0, 64, 64);
  g.strokeStyle = '#1d4ed8'; g.lineWidth = 8; g.beginPath(); g.moveTo(0, 0); g.lineTo(64, 64); g.stroke();
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  const file = new w.File([blob], 'red-square.png', { type: 'image/png' });
  const input = d.getElementById('input');
  const paste = new w.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
  input.dispatchEvent(paste);
  const drop = new w.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { getData: (k) => (k === 'application/vnd.code.uri-list' ? ${JSON.stringify(fileUri)} : ''), files: [] } });
  d.getElementById('footer').dispatchEvent(drop);
  await new Promise((r) => setTimeout(r, 500));
  return [...d.querySelectorAll('#attachments .attachment-chip')].map((chip) => chip.className + ' | ' + chip.textContent.trim());
})()`);
console.log(JSON.stringify(result));
ws.close();
````
