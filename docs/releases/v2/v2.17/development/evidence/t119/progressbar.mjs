// WN-9: measure the loading progress bar's real geometry while a cold model loads.
// Clicks New session, sends the prompt, then samples every 300 ms until a reply token appears.
// Usage: node progressbar.mjs <port> <promptFile> <outFile>
import { readFileSync, writeFileSync } from "node:fs";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, promptFile, outFile] = process.argv.slice(2);
const prompt = readFileSync(promptFile, "utf8").trim();
const cdp = await connect(Number(port));
await cdp.click('[data-testid="folder-tree-new-chat"]');
await sleep(1000);
await cdp.type('[data-testid="media-composer-textarea"]', prompt);
await cdp.evaluate(`(() => { const t = document.querySelector('[data-testid="media-composer-textarea"]'); t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })); return true; })()`);
const samples = [];
const started = Date.now();
while (Date.now() - started < 120000) {
  const s = await cdp.evaluate(`(() => {
    const fills = [...document.querySelectorAll('[data-testid$="-fill"]')];
    const bars = fills.map((fill) => {
      const track = fill.parentElement; const row = track.parentElement;
      const t = track.getBoundingClientRect(), p = row.getBoundingClientRect(), f = fill.getBoundingClientRect();
      return { id: fill.dataset.testid, trackW: Math.round(t.width), trackMaxW: getComputedStyle(track).maxWidth, trackCssW: getComputedStyle(track).width, parentW: Math.round(p.width), fillW: Math.round(f.width), caption: row.innerText.replace(/\\s+/g, " ").slice(0, 80) };
    });
    const replied = [...document.querySelectorAll('[data-testid^="message-bubble-"][data-role="assistant"]')].some((b) => b.innerText.trim().length > 20);
    return { t: Date.now(), bars, replied, vw: innerWidth };
  })()`);
  samples.push({ ms: Date.now() - started, ...s });
  if (s.bars.length > 0 && !samples.shotTaken && Date.now() - started > 2500) {
    samples.shotTaken = true;
    const box = await cdp.evaluate(`(() => { const f = document.querySelector('[data-testid$="-fill"]'); let el = f; for (let i = 0; i < 6 && el.parentElement; i++) el = el.parentElement; const r = el.getBoundingClientRect(); return { x: Math.max(0, r.x - 40), y: Math.max(0, r.y - 40), width: Math.min(innerWidth, r.width + 400), height: r.height + 80 }; })()`);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...box, scale: 1 } });
    if (shot.result?.data) writeFileSync(outFile.replace(/\.json$/, ".png"), Buffer.from(shot.result.data, "base64"));
  }
  if (s.replied) break;
  await sleep(300);
}
const withBars = samples.filter((s) => s.bars.length > 0);
const widths = [...new Set(withBars.flatMap((s) => s.bars.map((b) => b.trackW)))];
const captions = [...new Set(withBars.flatMap((s) => s.bars.map((b) => b.caption)))];
const summary = { samples: samples.length, samplesWithBar: withBars.length, distinctTrackWidths: widths, distinctCaptions: captions.length, captionsSample: captions.slice(0, 6) };
writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), summary, samples: withBars }, null, 1));
console.log(JSON.stringify(summary));
cdp.close();
