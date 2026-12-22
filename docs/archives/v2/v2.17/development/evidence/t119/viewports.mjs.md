# viewports.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t119/viewports.mjs`.

SHA-256 of the 5209 source bytes is `70e517c26ec856b981278db7a288a33f4a12b3f5cce7c679679d10da3111888d`.

````javascript
// T119 / T115: real-renderer layout measurements in the installed shell's WebView2.
// For each viewport and device scale factor, opens each surface, measures computed
// geometry and saves a screenshot (longest edge <= 1500 px).
// Usage: node viewports.mjs <port> <outDir> <chatId>
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, outDir, chatId] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const cdp = await connect(Number(port));
const VIEWPORTS = [[1280, 800], [1440, 900], [1920, 1080]];
const SCALES = [1, 1.25, 1.5];
const SURFACES = [
  { name: "chat", route: "/chatbot", after: chatId ? `[data-testid="tree-row-chat-${chatId}"]` : null },
  { name: "agents", route: "/coding" },
  { name: "images", route: "/images" },
  { name: "videos", route: "/videos" },
  { name: "settings-models", route: "/settings?tab=models" },
];
const KEY = [
  "composer-context-row", "context-usage-bar", "context-pressure", "media-composer-textarea",
  "folder-tree-header", "transcript-scroll", "app-content", "top-bar",
];

const measure = `(() => {
  const vw = innerWidth, vh = innerHeight;
  const doc = document.documentElement;
  const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0; };
  const label = (el) => el.dataset.testid || (el.id ? "#" + el.id : el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : ""));
  const key = {};
  for (const id of ${JSON.stringify(KEY)}) {
    const el = document.querySelector('[data-testid="' + id + '"]');
    if (!el || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    key[id] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), scrollW: el.scrollWidth, clientW: el.clientWidth };
  }
  const shells = [...document.querySelectorAll('[data-testid^="message-shell-"]')].filter(visible).slice(0, 6).map((el) => {
    const r = el.getBoundingClientRect(); const p = el.parentElement.getBoundingClientRect();
    return { id: el.dataset.testid.slice(14, 40), w: Math.round(r.width), parentW: Math.round(p.width), ratio: +(r.width / p.width).toFixed(3) };
  });
  const pastRight = [], clipped = [];
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    if (s.position === "fixed" && el.getBoundingClientRect().left >= vw) continue;
    const r = el.getBoundingClientRect();
    let inScroller = false;
    for (let p = el.parentElement; p; p = p.parentElement) { const ps = getComputedStyle(p); if (/(auto|scroll|hidden)/.test(ps.overflowX) && p !== document.body && p !== doc) { const pr = p.getBoundingClientRect(); if (pr.right <= vw + 1) { inScroller = true; break; } } }
    if (r.right > vw + 1 && !inScroller && pastRight.length < 12) pastRight.push({ el: label(el), right: Math.round(r.right) });
    if (s.whiteSpace === "nowrap" && el.scrollWidth > el.clientWidth + 1 && /(hidden|clip)/.test(s.overflowX) && s.textOverflow !== "ellipsis" && el.childElementCount === 0 && el.textContent.trim() && clipped.length < 12) clipped.push({ el: label(el), text: el.textContent.trim().slice(0, 40), scrollW: el.scrollWidth, clientW: el.clientWidth });
  }
  return { vw, vh, dpr: devicePixelRatio, docScrollW: doc.scrollWidth, horizontalOverflow: doc.scrollWidth > vw + 1, key, shells, pastRight, clipped };
})()`;

const results = [];
for (const [w, h] of VIEWPORTS) {
  for (const dsf of SCALES) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
    for (const surface of SURFACES) {
      await cdp.evaluate(`(() => { history.pushState({}, "", ${JSON.stringify(surface.route)}); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
      await sleep(1500);
      if (surface.after) { try { await cdp.click(surface.after); await sleep(1500); } catch { /* chat not visible in this layout */ } }
      const m = await cdp.evaluate(measure);
      const scale = Math.min(1, 1500 / (Math.max(w, h) * dsf));
      const file = `${surface.name}-${w}x${h}@${dsf}.png`;
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: w, height: h, scale } });
      if (shot.result?.data) writeFileSync(path.join(outDir, file), Buffer.from(shot.result.data, "base64"));
      results.push({ surface: surface.name, route: surface.route, viewport: `${w}x${h}`, deviceScaleFactor: dsf, screenshot: file, ...m });
      process.stdout.write(`${surface.name} ${w}x${h}@${dsf} overflow=${m.horizontalOverflow} pastRight=${m.pastRight.length} clipped=${m.clipped.length}\n`);
    }
  }
}
await cdp.send("Emulation.clearDeviceMetricsOverride");
writeFileSync(path.join(outDir, "measurements.json"), JSON.stringify({ method: "Emulation.setDeviceMetricsOverride in the installed shell's WebView2 renderer (real Chromium layout; not jsdom)", at: new Date().toISOString(), results }, null, 1));
cdp.close();
````
