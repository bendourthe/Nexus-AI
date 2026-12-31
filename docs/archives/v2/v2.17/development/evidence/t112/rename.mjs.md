# rename.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t112/rename.mjs`.

SHA-256 of the 879 source bytes is `0df74b08e3310725dce9e2f1ef816e83851c05f934c432c03acdde630803d34f`.

````javascript
// Type a name into the open folder-tree rename box of the installed app and press Enter.
// Usage: node rename.mjs <port> <name>
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, name] = process.argv.slice(2);
const cdp = await connect(Number(port));
const ok = await cdp.evaluate(`(() => {
  const input = document.querySelector('input[data-testid^="tree-rename-input-"]');
  if (!input) return false;
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, ${JSON.stringify(name)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  return input.getAttribute('data-testid');
})()`);
await sleep(800);
console.log(JSON.stringify({ renamed: ok, name }));
cdp.close();
````
