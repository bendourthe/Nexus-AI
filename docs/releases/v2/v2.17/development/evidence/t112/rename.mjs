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
