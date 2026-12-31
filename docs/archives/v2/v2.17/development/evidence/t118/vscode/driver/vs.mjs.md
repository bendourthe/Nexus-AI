# vs.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t118/vscode/driver/vs.mjs`.

SHA-256 of the 2466 source bytes is `6711d5fe46fcd028fe1b989a5b20f0dbc7ff2bf25f2d4c670727c7b6de04f1eb`.

````javascript
// VS Code workbench driver over the remote-debugging port. Usage: node vs.mjs <port> palette "<command title>" | shot <file> | eval @file | targets
import { readFileSync } from "node:fs";
import { connect, sleep } from "./cdp.mjs";

const [port, cmd, rawArg] = process.argv.slice(2);
const arg = typeof rawArg === "string" && rawArg.startsWith("@") ? readFileSync(rawArg.slice(1), "utf8") : rawArg;
if (cmd === "targets") {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  console.log(JSON.stringify(list.map((t) => ({ type: t.type, title: t.title, url: String(t.url).slice(0, 160) })), null, 1));
  process.exit(0);
}
const cdp = await connect(Number(port), /workbench\.html/);
const key = async (keyName, code, keyCode, modifiers = 0) => {
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: keyCode, modifiers });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: keyCode, modifiers });
};
if (cmd === "palette") {
  await key("F1", "F1", 112);
  await sleep(600);
  await cdp.send("Input.insertText", { text: arg });
  await sleep(900);
  await key("Enter", "Enter", 13);
  await sleep(1500);
  console.log("ok");
} else if (cmd === "clicktext") {
  // Real mouse click on the smallest visible element whose text includes the argument.
  const found = await cdp.evaluate(`(() => { const want = ${JSON.stringify(arg)};
    const all = [...document.querySelectorAll("a,button,[role=button],li,div,span")].filter((e) => e.offsetParent && e.innerText && e.innerText.includes(want));
    const el = all.sort((a, b) => a.innerText.length - b.innerText.length)[0];
    if (!el) return false; el.setAttribute("data-t118", "target"); return true; })()`);
  if (!found) { console.log("not found"); process.exit(1); }
  console.log(JSON.stringify(await cdp.click('[data-t118="target"]')));
  await cdp.evaluate(`document.querySelector('[data-t118="target"]')?.removeAttribute("data-t118")`);
} else if (cmd === "key") {
  const [name, code, vk, mods] = arg.split(",");
  await key(name, code, Number(vk), Number(mods ?? 0));
  console.log("ok");
} else if (cmd === "type") {
  await cdp.send("Input.insertText", { text: arg });
  console.log("ok");
} else if (cmd === "shot") {
  console.log(await cdp.screenshot(arg));
} else if (cmd === "eval") {
  console.log(JSON.stringify(await cdp.evaluate(arg), null, 1));
}
cdp.close();
````
