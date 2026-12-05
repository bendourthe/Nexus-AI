// T124: measure every generated handbook page in a private headless Edge at phone and desktop widths.
// Reads computed geometry (never the authored CSS): page scroll width, elements wider than the viewport
// that are not inside their own horizontal scroller, and table cells whose words were split mid-word.
// Usage: node measure-handbooks.mjs <repoRoot> <outDir>
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = resolve(process.argv[2] ?? ".");
const out = resolve(process.argv[3] ?? "t124-out");
mkdirSync(out, { recursive: true });
const pages = [
  "docs/handbooks/html/atlas.html",
  "docs/handbooks/html/generation-recovery.html",
  "docs/handbooks/html/technical/document-outline.html",
  "docs/handbooks/html/technical/installer-runtime.html",
  "docs/handbooks/html/technical/media-runtime.html",
  "docs/handbooks/html/technical/transcript-and-workspaces.html",
];
const widths = [390, 1280];
const port = 9351;
const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const profile = mkdtempSync(join(tmpdir(), "t124-edge-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = spawn(edge, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--disable-extensions", "--disable-background-networking", "about:blank",
], { windowsHide: true, stdio: "ignore" });

async function target() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page;
    } catch { /* not ready */ }
    await sleep(500);
  }
  throw new Error("edge-debug-port-timeout");
}

const MEASURE = `(() => {
  const vw = document.documentElement.clientWidth;
  const scrollerOf = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === "auto" || o === "scroll" || o === "hidden") return p; } return null; };
  const name = (el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
  const wide = [];
  for (const el of document.body.querySelectorAll("*")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.right <= vw + 0.5) continue;
    const s = scrollerOf(el);
    if (s && s.getBoundingClientRect().right <= vw + 0.5) continue;
    wide.push({ el: name(el), right: Math.round(r.right), width: Math.round(r.width), scroller: s ? name(s) : null });
  }
  const leaves = wide.filter((w, i) => !wide.some((o, j) => j !== i && o.el !== w.el && false));
  const split = [];
  for (const cell of document.querySelectorAll("td, th")) {
    const cs = getComputedStyle(cell);
    if (!["anywhere", "break-word"].includes(cs.overflowWrap) && cs.wordBreak !== "break-all") continue;
    const range = document.createRange();
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const re = /\\S{4,}/g; let m;
      while ((m = re.exec(n.data))) {
        range.setStart(n, m.index); range.setEnd(n, m.index + m[0].length);
        if (range.getClientRects().length > 1) split.push({ word: m[0].slice(0, 40), cellText: cell.innerText.slice(0, 60) });
      }
    }
  }
  const tables = [...document.querySelectorAll("table")].map((t) => { const w = t.parentElement.getBoundingClientRect(); return { wrapperLeft: Math.round(w.left), wrapperRight: Math.round(w.right), wrapperOverflowX: getComputedStyle(t.parentElement).overflowX, tableWidth: Math.round(t.getBoundingClientRect().width), scrolls: t.parentElement.scrollWidth > t.parentElement.clientWidth }; });
  return { viewport: vw, scrollWidth: document.documentElement.scrollWidth, tables, wideCount: wide.length, wide: leaves.slice(0, 12), splitWordCount: split.length, splitWords: split.slice(0, 12) };
})()`;

const results = [];
try {
  const page = await target();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waits = new Map(); const events = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.method) events.push(m.method); };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Page.enable");
  for (const rel of pages) {
    for (const width of widths) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      events.length = 0;
      await send("Page.navigate", { url: pathToFileURL(join(repo, rel)).href });
      for (let i = 0; i < 40 && !events.includes("Page.loadEventFired"); i += 1) await sleep(250);
      await sleep(800);
      const r = await send("Runtime.evaluate", { expression: MEASURE, returnByValue: true });
      const value = r.result?.result?.value ?? { error: r.result?.exceptionDetails?.exception?.description ?? "evaluate failed" };
      const shotName = `${rel.split("/").pop().replace(".html", "")}-${width}.png`;
      const shot = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height: Math.min(1500, 900), scale: 1 } });
      if (shot.result?.data) writeFileSync(join(out, shotName), Buffer.from(shot.result.data, "base64"));
      results.push({ page: rel, width, ...value, screenshot: shotName });
    }
  }
  ws.close();
} finally {
  spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
}
writeFileSync(join(out, "measurements.json"), JSON.stringify(results, null, 1));
for (const r of results) console.log(`${r.page} @${r.width}: scrollWidth=${r.scrollWidth} viewport=${r.viewport} wide=${r.wideCount} splitWords=${r.splitWordCount}${r.error ? " error=" + r.error : ""}`);
