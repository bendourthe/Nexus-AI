# turn.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/desktop/turn.mjs`.

SHA-256 of the 3834 source bytes is `9f33c07bfa1446b159b5fb0fea2b55c22a05f4d97d7b79fa5d6891049be14298`.

````javascript
// Runs one Coding turn through the installed app's real composer and approval dialog.
// Usage: node turn.mjs <port> <outDir> <label> <promptFile> <policyJson>
// policy: { "rules": [{ "match": "<regex over dialog text>", "action": "approve|reject|stop" }], "default": "approve" }
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connect, sleep } from "./cdp.mjs";

const [port, outDir, label, promptFile, policyJson] = process.argv.slice(2);
const policy = JSON.parse(policyJson || '{"default":"approve"}');
const prompt = readFileSync(promptFile, "utf8").trim();
const logPath = path.join(outDir, `${label}.jsonl`);
const log = (entry) => appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
const cdp = await connect(Number(port));

const state = () => cdp.evaluate(`(() => {
  const q = (s) => document.querySelector(s);
  const dlg = q('[data-testid="coding-tool-approval"]');
  return {
    href: location.href,
    stop: !!q('[data-testid="coding-input-stop"]'),
    submit: !!q('[data-testid="coding-input-submit"]'),
    dialog: dlg ? dlg.innerText : null,
    otherDialog: [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter((d) => !dlg || !dlg.contains(d) && !d.contains(dlg)).map((d) => d.innerText.slice(0, 300)).join(" | ") || null,
    alert: [...document.querySelectorAll('[role="alert"]')].map((a) => a.innerText).join(" | ").slice(0, 600),
  };
})()`);

log({ event: "start", prompt, policy, state: await state() });
const typed = () => cdp.evaluate(`document.querySelector('[data-testid="coding-input-textarea"]').value`);
for (let attempt = 0; attempt < 3 && (await typed()) !== prompt; attempt += 1) {
  await sleep(1000);
  await cdp.evaluate(`(() => { const t = document.querySelector('[data-testid="coding-input-textarea"]'); t.focus(); t.select(); return true; })()`);
  await cdp.send("Input.insertText", { text: prompt });
  await sleep(300);
}
if ((await typed()) !== prompt) { log({ event: "type-failed", value: await typed() }); process.exit(2); }
await cdp.click('[data-testid="coding-input-submit"]');
const t0 = Date.now();
let sawBusy = false;
let idle = 0;
let decisions = 0;
let lastDialog = null;
while (Date.now() - t0 < 25 * 60000) {
  await sleep(500);
  const s = await state();
  if (s.otherDialog && !s.dialog) { log({ event: "unexpected-dialog", text: s.otherDialog }); break; }
  if (s.stop || s.dialog) sawBusy = true;
  if (s.dialog && s.dialog !== lastDialog) {
    lastDialog = s.dialog;
    const rule = (policy.rules ?? []).find((r) => new RegExp(r.match, "s").test(s.dialog));
    const action = rule?.action ?? policy.default ?? "approve";
    const button = { approve: "Approve once", reject: "Reject", stop: "Stop run" }[action];
    await sleep(400);
    await cdp.clickText(button, '[data-testid="coding-tool-approval"]');
    decisions += 1;
    log({ event: "approval", n: decisions, ms: Date.now() - t0, action, dialog: s.dialog });
    await cdp.screenshot(path.join(outDir, `${label}-approval-${decisions}.png`)).catch(() => {});
    continue;
  }
  if (!s.dialog) lastDialog = null;
  if (sawBusy && !s.stop && !s.dialog) { idle += 1; if (idle >= 4) break; } else idle = 0;
  if (!sawBusy && Date.now() - t0 > 60000) { log({ event: "never-busy", state: s }); break; }
}
const end = await state();
const transcript = await cdp.evaluate(`(document.querySelector("main") || document.body).innerText`);
writeFileSync(path.join(outDir, `${label}-transcript.txt`), transcript);
await cdp.screenshot(path.join(outDir, `${label}-end.png`));
log({ event: "end", ms: Date.now() - t0, decisions, state: end, timedOut: Date.now() - t0 >= 25 * 60000 });
cdp.close();
console.log(JSON.stringify({ label, ms: Date.now() - t0, decisions, alert: end.alert }));
````
