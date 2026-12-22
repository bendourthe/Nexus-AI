# perf.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t115/perf.mjs`.

SHA-256 of the 1913 source bytes is `a2bca7bc943ea3be6c78ea916b53dfc394e9083ff8e579bf34621ab896690427`.

````javascript
// DF-4: frame and CPU cost of the installed shell's motion effects in one state.
// Samples for <seconds>: requestAnimationFrame rate (visible pages only),
// Chromium Performance.getMetrics deltas, live canvases and document.hidden.
// Usage: node perf.mjs <port> <label> <seconds> <outFile>
import { appendFileSync } from "node:fs";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, label, seconds, outFile] = process.argv.slice(2);
const cdp = await connect(Number(port));
await cdp.send("Performance.enable", { timeDomain: "timeTicks" });
const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).result.metrics.map((m) => [m.name, m.value]));
const before = await metrics();
const page = await cdp.evaluate(`new Promise((resolve) => {
  let frames = 0; const start = performance.now(); const hiddenAtStart = document.hidden;
  const tick = () => { frames += 1; if (performance.now() - start < ${Number(seconds) * 1000}) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  setTimeout(() => {
    const canvases = [...document.querySelectorAll("canvas")].filter((c) => { const r = c.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    resolve({ frames, fps: +(frames / ${Number(seconds)}).toFixed(1), hiddenAtStart, hiddenAtEnd: document.hidden, visibleCanvases: canvases.length, path: location.pathname });
  }, ${Number(seconds) * 1000 + 200});
})`);
const after = await metrics();
const delta = (k) => +((after[k] ?? 0) - (before[k] ?? 0)).toFixed(3);
const row = { label, at: new Date().toISOString(), seconds: Number(seconds), ...page, taskSeconds: delta("TaskDuration"), scriptSeconds: delta("ScriptDuration"), layoutSeconds: delta("LayoutDuration"), recalcStyleSeconds: delta("RecalcStyleDuration") };
appendFileSync(outFile, JSON.stringify(row) + "\n");
console.log(JSON.stringify(row));
cdp.close();
await sleep(0);
````
