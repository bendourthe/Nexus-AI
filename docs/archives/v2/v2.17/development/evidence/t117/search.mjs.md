# search.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t117/search.mjs`.

SHA-256 of the 2306 source bytes is `793d043a808675b278cf75ab0b47bcda88fe49d29f06ed2958cb1b15c617cbea`.

````javascript
// Search through the Chat Sessions header icon (DF-306). Usage: node search.mjs <port> <query> <outFile>
import { writeFileSync } from "node:fs";
import { connect, sleep } from "../t118/desktop/cdp.mjs";
const [port, query, outFile] = process.argv.slice(2);
const cdp = await connect(Number(port));
await cdp.evaluate(`(() => { document.querySelector('[data-testid="chat-search-close"]')?.click(); return true; })()`);
await sleep(200);
await cdp.click('[data-testid="folder-tree-search"]');
let ready = false;
for (let i = 0; i < 40 && !ready; i++) { await sleep(250); ready = await cdp.evaluate(`!!document.querySelector('[data-testid="top-bar-search-input"]')`); }
if (!ready) { console.log(JSON.stringify({ error: "no search input", path: await cdp.evaluate("location.pathname") })); process.exit(1); }
await cdp.evaluate(`(() => { const el = document.querySelector('[data-testid="top-bar-search-input"]'); el.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, ""); el.dispatchEvent(new Event("input", { bubbles: true })); set.call(el, ${JSON.stringify(query)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
let result = null;
for (let i = 0; i < 40; i++) {
  await sleep(300);
  result = await cdp.evaluate(`(() => { const d = document.querySelector('[data-testid="top-bar-dropdown"]'); if (!d) return null; const groups = {}; for (const g of d.querySelectorAll('section[data-testid^="top-bar-group-"]')) groups[g.dataset.testid.replace("top-bar-group-", "")] = [...g.querySelectorAll('[data-testid]')].filter(n => n !== g).map(n => ({ id: n.dataset.testid, text: n.innerText.slice(0, 120) })); return JSON.stringify({ empty: d.querySelector('[data-testid="top-bar-empty"]')?.innerText ?? null, chatError: d.querySelector('[data-testid="top-bar-chat-error"]')?.innerText ?? null, memoryError: d.querySelector('[data-testid="top-bar-memory-error"]')?.innerText ?? null, groups }); })()`);
  if (result && (JSON.parse(result).empty !== null || Object.keys(JSON.parse(result).groups).length > 0) && i > 4) break;
}
const out = { query, at: new Date().toISOString(), result: result ? JSON.parse(result) : null };
writeFileSync(outFile, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
cdp.close();
````
