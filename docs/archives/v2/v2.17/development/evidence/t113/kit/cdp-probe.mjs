// T113 in-sandbox probe over the WebView2 remote-debugging port (Node 22, built-in WebSocket).
// Usage: node cdp-probe.mjs <port> <outDir> <scopedMp4Path> <outsideMp4Path>
import { writeFileSync } from "node:fs";
import path from "node:path";

const [port, outDir, scopedMp4, outsideMp4] = process.argv.slice(2);
const report = { port: Number(port), steps: [] };
const step = (name, data) => { report.steps.push({ name, at: new Date().toISOString(), ...data }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      const page = list.find((t) => t.type === "page" && !String(t.url).startsWith("devtools"));
      if (page) return page;
    } catch { /* not yet listening */ }
    await sleep(1000);
  }
  throw new Error("debug-port-timeout");
}

const page = await target();
step("target", { url: page.url, title: page.title });
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  return r.result?.result?.value ?? { error: r.result?.exceptionDetails?.exception?.description ?? r.error };
};

// First paint of the default route.
const t0 = Date.now();
let state = null;
while (Date.now() - t0 < 60000) {
  state = await evaluate("({ href: location.href, ready: document.readyState, textLength: (document.body && document.body.innerText || '').length, hasRoot: !!document.querySelector('#root > *') })");
  if (state && state.ready === "complete" && state.textLength > 0 && /\/chatbot/.test(state.href)) break;
  await sleep(500);
}
step("firstPaint", { waitedMs: Date.now() - t0, state });
const shot = await send("Page.captureScreenshot", { format: "png" });
if (shot.result?.data) {
  writeFileSync(path.join(outDir, "chatbot-first-paint.png"), Buffer.from(shot.result.data, "base64"));
  step("screenshot", { file: "chatbot-first-paint.png", bytes: Buffer.from(shot.result.data, "base64").length });
}

// Scoped MP4 playback through the asset protocol, and an out-of-scope control.
const play = (file) => `new Promise((resolve) => {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true;
  const done = (r) => { v.remove(); resolve(r); };
  v.onerror = () => done({ ok: false, error: v.error ? v.error.code : 'error' });
  v.onloadedmetadata = () => { v.play().catch((e) => done({ ok: false, error: String(e) })); };
  v.ontimeupdate = () => { if (v.currentTime > 0.3) done({ ok: true, currentTime: v.currentTime, width: v.videoWidth, height: v.videoHeight, duration: v.duration }); };
  setTimeout(() => done({ ok: false, error: 'timeout', readyState: v.readyState }), 15000);
  v.src = 'http://asset.localhost/' + encodeURIComponent(${JSON.stringify(file)});
  document.body.appendChild(v);
})`;
step("scopedMp4", { file: scopedMp4, result: await evaluate(play(scopedMp4)) });
step("outsideMp4Control", { file: outsideMp4, result: await evaluate(play(outsideMp4)) });

// Ping: the renderer still answers after the checks.
step("ping", { result: await evaluate("1 + 1") });
ws.close();
writeFileSync(path.join(outDir, "cdp-report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true }));
