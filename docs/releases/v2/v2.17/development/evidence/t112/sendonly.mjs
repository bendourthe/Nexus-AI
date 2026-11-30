// Send one Chat prompt and return once the visible reply reaches a length (the turn keeps streaming).
// Usage: node sendonly.mjs <port> <chatRowTestId> <promptFile> <minLen>
import { readFileSync } from "node:fs";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, chatRow, promptFile, minLen] = process.argv.slice(2);
const cdp = await connect(Number(port));
await cdp.click(`[data-testid="${chatRow}"]`);
await sleep(800);
await cdp.click('[data-testid="media-composer-textarea"]');
await cdp.send("Input.insertText", { text: readFileSync(promptFile, "utf8").trim() });
await sleep(300);
await cdp.click('[data-testid="media-composer-submit"]');
const t0 = Date.now();
let len = 0;
while (Date.now() - t0 < 240000) {
  await sleep(250);
  len = await cdp.evaluate(`(() => { const b = [...document.querySelectorAll('[data-testid^="message-bubble-"]')]; const last = b[b.length - 1]; return last && last.getAttribute('data-role') === 'assistant' ? last.innerText.length : 0; })()`);
  if (len >= Number(minLen)) break;
}
console.log(JSON.stringify({ ms: Date.now() - t0, visibleLen: len }));
cdp.close();
