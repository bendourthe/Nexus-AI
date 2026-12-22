# chatturn.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t112/chatturn.mjs`.

SHA-256 of the 3529 source bytes is `ffef6d5ae4f4e6eb49655d85d4d8f70152e62a416fc8b820d34a4f68157ac7a4`.

````javascript
// One Chat-pillar turn through the installed app's real composer, sampling the visible reply while it streams.
// Usage: node chatturn.mjs <port> <chatRowTestId|-> <outDir> <label> <promptFile> [stopAfterMs]
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, chatRow, outDir, label, promptFile, stopAfter] = process.argv.slice(2);
const prompt = readFileSync(promptFile, "utf8").trim();
const logPath = path.join(outDir, `${label}.jsonl`);
const log = (entry) => appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
const cdp = await connect(Number(port));

if (chatRow !== "-") { await cdp.click(`[data-testid="${chatRow}"]`); await sleep(800); }
const before = await cdp.evaluate(`document.querySelectorAll('[data-testid^="message-bubble-"]').length`);
await cdp.click('[data-testid="media-composer-textarea"]');
await cdp.send("Input.insertText", { text: prompt });
await sleep(300);
log({ event: "send", prompt, bubblesBefore: before });
await cdp.click('[data-testid="media-composer-submit"]');

const t0 = Date.now();
const samples = [];
let stopped = false;
let lastLen = -1;
let stableFor = 0;
while (Date.now() - t0 < 10 * 60000) {
  await sleep(250);
  const s = await cdp.evaluate(`(() => {
    const bubbles = [...document.querySelectorAll('[data-testid^="message-bubble-"]')];
    const last = bubbles[bubbles.length - 1];
    const stop = [...document.querySelectorAll('button')].find((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()) && b.offsetParent);
    return { count: bubbles.length, role: last ? last.getAttribute('data-role') : null, len: last ? last.innerText.length : 0, text: last ? last.innerText.slice(-160) : '', streaming: !!stop };
  })()`);
  samples.push({ ms: Date.now() - t0, len: s.len, streaming: s.streaming, count: s.count });
  // stopAfter: "<ms>" stops after that time; "len:<n>" stops once n reply characters are visible.
  const stopNow = stopAfter && (stopAfter.startsWith("len:") ? s.len >= Number(stopAfter.slice(4)) : Date.now() - t0 > Number(stopAfter));
  if (stopNow && !stopped && s.streaming) {
    stopped = true;
    const r = await cdp.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => /^(stop|cancel)/i.test((x.getAttribute('aria-label') || x.innerText || '').trim()) && x.offsetParent); if (b) { b.click(); return b.getAttribute('aria-label') || b.innerText; } return null; })()`);
    log({ event: "stop-clicked", ms: Date.now() - t0, button: r, lenAtStop: s.len });
  }
  if (s.count > before && !s.streaming) { stableFor = s.len === lastLen ? stableFor + 1 : 0; if (stableFor >= 8) break; }
  lastLen = s.len;
}
const final = await cdp.evaluate(`(() => [...document.querySelectorAll('[data-testid^="message-bubble-"]')].slice(-2).map((b) => ({ id: b.getAttribute('data-testid'), role: b.getAttribute('data-role'), text: b.innerText })))()`);
const distinctLens = [...new Set(samples.filter((x) => x.streaming).map((x) => x.len))];
log({ event: "end", ms: Date.now() - t0, stopped, visibleDeltaLengths: distinctLens.slice(0, 40), final });
writeFileSync(path.join(outDir, `${label}-samples.json`), JSON.stringify(samples));
await cdp.screenshot(path.join(outDir, `${label}.png`));
console.log(JSON.stringify({ label, ms: Date.now() - t0, deltas: distinctLens.length, stopped, reply: final.at(-1)?.text?.slice(0, 300) }));
cdp.close();
````
