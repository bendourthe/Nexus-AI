// Drag one folder-tree row onto another in the installed app with real DragEvents sharing one DataTransfer.
// Usage: node dnd.mjs <port> <sourceTestId> <targetTestId>
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, source, target] = process.argv.slice(2);
const cdp = await connect(Number(port));
const result = await cdp.evaluate(`(() => {
  const src = document.querySelector('[data-testid=${JSON.stringify(source)}]');
  const dst = document.querySelector('[data-testid=${JSON.stringify(target)}]');
  if (!src || !dst) return { error: 'row not found', src: !!src, dst: !!dst };
  const dt = new DataTransfer();
  const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  fire(src, 'dragstart');
  fire(dst, 'dragenter');
  fire(dst, 'dragover');
  fire(dst, 'drop');
  fire(src, 'dragend');
  return { types: [...dt.types], payload: dt.getData('application/x-nexus-node') };
})()`);
await sleep(1200);
console.log(JSON.stringify(result));
cdp.close();
