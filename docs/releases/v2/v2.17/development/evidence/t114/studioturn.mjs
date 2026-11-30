// T114: one Images or Videos generation through the installed app's real studio page.
// Usage: node studioturn.mjs <port> <route:/images|/videos> <modelValue> <promptFile> <outDir> <label> [timeoutMs] [newSession:1|0]
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, route, model, promptFile, outDir, label, timeoutArg, newSessionArg] = process.argv.slice(2);
const timeoutMs = Number(timeoutArg ?? 1_800_000);
const prompt = readFileSync(promptFile, "utf8").trim();
const log = (entry) => appendFileSync(path.join(outDir, "studio-turns.jsonl"), JSON.stringify({ label, at: new Date().toISOString(), ...entry }) + "\n");
const cdp = await connect(Number(port));
await cdp.evaluate(`(() => { if (location.pathname !== ${JSON.stringify(route)}) { history.pushState({}, "", ${JSON.stringify(route)}); dispatchEvent(new PopStateEvent("popstate")); } return true; })()`);
await sleep(2500);
if (newSessionArg !== "0") { try { await cdp.click('[data-testid="folder-tree-new-chat"]'); await sleep(1500); } catch { /* the page may open a session on its own */ } }
const picked = await cdp.evaluate(`(() => {
  const sel = [...document.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === ${JSON.stringify(model)}));
  if (!sel) return "no select offers ${model}";
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
  set.call(sel, ${JSON.stringify(model)});
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  return sel.value;
})()`);
await sleep(1000);
// Count replies, not all bubbles: in a kept session the new user bubble alone
// would otherwise make the previous reply's image look like this turn's result.
const before = await cdp.evaluate(`document.querySelectorAll('[data-testid^="message-bubble-"][data-role="assistant"]').length`);
await cdp.type('[data-testid="media-composer-textarea"]', prompt);
await cdp.evaluate(`(() => { const t = document.querySelector('[data-testid="media-composer-textarea"]'); t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })); return true; })()`);
const t0 = Date.now();
log({ event: "start", route, model, picked, prompt });
let result = null;
while (Date.now() - t0 < timeoutMs) {
  await sleep(3000);
  const s = await cdp.evaluate(`(() => {
    // DF-314: an unexpected confirmation dialog blocks the turn; report it instead of waiting.
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
    if (dialog && dialog.getClientRects().length > 0) return { state: "dialog", total: 0, kind: null, text: dialog.innerText.slice(0, 400) };
    const bubbles = [...document.querySelectorAll('[data-testid^="message-bubble-"][data-role="assistant"]')];
    const last = bubbles[bubbles.length - 1];
    const total = bubbles.length;
    if (!last || total <= ${before}) return { state: "waiting", total };
    const shell = last.closest('[data-testid^="message-shell-"]') || last;
    const media = shell.querySelector('img[data-testid^="message-media-"], video[data-testid^="message-media-"]');
    const error = shell.querySelector('[data-testid^="message-media-error-"], [data-testid^="generation-failure-"], [data-testid="media-runtime-recovery"]');
    const text = last.innerText;
    const failedText = /Generation (failed|cancelled)|could not|not ready|not installed|would take about/i.test(text);
    return { state: media ? "media" : error ? "error" : failedText ? "error-text" : "pending", total, kind: media ? media.tagName.toLowerCase() : null, text: (error ? error.innerText + " | " : "") + text.slice(0, 400) };
  })()`);
  if (s.state === "media" || s.state === "error" || s.state === "error-text" || s.state === "dialog") { result = s; break; }
}
const ms = Date.now() - t0;
log({ event: "end", ms, result: result ?? { state: "timeout" } });
await cdp.screenshot(path.join(outDir, `${label}.png`));
console.log(JSON.stringify({ label, model, picked, ms, state: result?.state ?? "timeout", kind: result?.kind ?? null, text: (result?.text ?? "").slice(0, 200) }));
cdp.close();
