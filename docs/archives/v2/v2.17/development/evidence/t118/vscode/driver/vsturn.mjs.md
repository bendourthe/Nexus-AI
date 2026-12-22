# vsturn.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/vsturn.mjs`.

SHA-256 of the 5982 source bytes is `79ab11a8227901e8ba14971fa6afbab2023a9435778abb8d0aad8e9d4c1150d3`.

````javascript
// One Nexus AI Studio chat turn in the isolated VS Code: type, send, answer permission cards by policy.
// Usage: node vsturn.mjs <port> <frameIndex> <outDir> <label> <promptFile> <policyJson>
// policy: { "rules": [{ "match": "<regex over card text>", "action": "yes|no|stop" }], "default": "yes" }
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [port, index, outDir, label, promptFile, policyJson] = process.argv.slice(2);
// A policy starting with @ is read from that file (PowerShell 5.1 strips quotes from native arguments).
const policy = JSON.parse(policyJson?.startsWith("@") ? readFileSync(policyJson.slice(1), "utf8") : policyJson || '{"default":"yes"}');
const prompt = readFileSync(promptFile, "utf8").trim();
const logPath = path.join(outDir, `${label}.jsonl`);
const log = (entry) => appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function attach(match) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = match(list);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  return { send, evaluate, close: () => ws.close() };
}

const frame = await attach((list) => list.filter((t) => t.type === "iframe" && String(t.url).includes("extensionId=nexus-coding.nexus-coding"))[Number(index)]);
const bench = await attach((list) => list.find((t) => t.type === "page" && /workbench\.html/.test(String(t.url))));
const inFrame = (body) => `(() => { const f = document.getElementById('active-frame'); const d = f ? f.contentDocument : document; return (function (document) { ${body} })(d); })()`;

const state = () => frame.evaluate(inFrame(`
  const card = [...document.querySelectorAll('.permission-prompt, .confirm-card')].find(c => [...c.querySelectorAll('button')].some(b => !b.disabled && b.offsetParent));
  return {
    status: document.getElementById('status-dot').className,
    queued: getComputedStyle(document.getElementById('input-row')).display === 'none',
    card: card ? card.innerText.replace(/\\s+/g, ' ').slice(0, 900) : null,
    cards: document.querySelectorAll('.permission-prompt, .confirm-card').length,
  };`));
const dialog = () => bench.evaluate(`(() => { const d = document.querySelector('.monaco-dialog-box'); return d ? d.innerText.replace(/\\s+/g, ' ').slice(0, 600) : null; })()`);

log({ event: "start", prompt, policy });
await frame.evaluate(inFrame(`const t = document.getElementById('input'); t.focus(); t.value = ${JSON.stringify(prompt)}; t.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('send-btn').click(); return true;`));
const t0 = Date.now();
let sawBusy = false;
let idle = 0;
let decisions = 0;
while (Date.now() - t0 < 25 * 60000) {
  await sleep(700);
  const s = await state();
  const d = await dialog();
  if (s.status !== "idle" || s.queued || s.card) sawBusy = true;
  if (d) {
    log({ event: "workbench-dialog", text: d });
    await bench.evaluate(`(() => { const b = [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(x => /^(Allow|Yes|OK|Apply|Accept|Continue)/i.test(x.innerText.trim())); if (b) b.click(); return !!b; })()`);
    continue;
  }
  if (s.card) {
    const rule = (policy.rules ?? []).find((r) => new RegExp(r.match, "s").test(s.card));
    const action = rule?.action ?? policy.default ?? "yes";
    decisions += 1;
    log({ event: "approval", n: decisions, action, card: s.card });
    if (action === "stop") {
      await frame.evaluate(inFrame(`const qs = document.querySelector('.queued-stop-btn'); if (qs && qs.offsetParent) { qs.click(); return 'queued-stop'; } const c = document.getElementById('cancel-btn'); if (c && !c.hidden) { c.click(); return 'cancel'; } const q = [...document.querySelectorAll('button')].find(b => /stop|cancel/i.test(b.innerText) && b.offsetParent); if (q) { q.click(); return q.innerText; } return 'none';`));
    } else {
      const pattern = action === "no" ? "^(No|. ?Skip)" : "^(Yes|. ?Apply)";
      const clicked = await frame.evaluate(inFrame(`const card = [...document.querySelectorAll('.permission-prompt, .confirm-card')].find(c => [...c.querySelectorAll('button')].some(b => !b.disabled && b.offsetParent)); const re = new RegExp(${JSON.stringify(pattern)}); const b = card && [...card.querySelectorAll('button')].find(x => re.test(x.innerText.trim().replace(/^\\d+\\.?\\s*/, ''))); if (b) { b.click(); return b.innerText.trim(); } return null;`));
      log({ event: "clicked", label: clicked });
    }
    await sleep(800);
    continue;
  }
  if (sawBusy && s.status === "idle" && !s.queued) { idle += 1; if (idle >= 4) break; } else idle = 0;
  if (!sawBusy && Date.now() - t0 > 90000) { log({ event: "never-busy", state: s }); break; }
}
const transcript = await frame.evaluate(inFrame(`return document.getElementById('messages').innerText;`));
writeFileSync(path.join(outDir, `${label}-transcript.txt`), transcript ?? "");
const shot = await bench.send("Page.captureScreenshot", { format: "png" });
if (shot.result?.data) writeFileSync(path.join(outDir, `${label}-window.png`), Buffer.from(shot.result.data, "base64"));
log({ event: "end", ms: Date.now() - t0, decisions });
frame.close();
bench.close();
console.log(JSON.stringify({ label, ms: Date.now() - t0, decisions }));
````
