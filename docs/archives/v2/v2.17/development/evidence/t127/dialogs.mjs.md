# dialogs.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t127/dialogs.mjs`.

SHA-256 of the 4649 source bytes is `b2cc97bbb36daa1d34456a12efb2cd8ccf278308539c6f558bbfafb94d0fa5ee`.

````javascript
// T127: re-exercise the DF-304 folder memory dialog and the DF-306 Chat search panel on the installed
// candidate after the post-p9w accessibility fix (focus from an effect, no backdrop-click close).
// Usage: node dialogs.mjs <port> <outDir>
import { mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, outDir] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const log = join(outDir, "dialogs.jsonl");
const record = (row) => { appendFileSync(log, JSON.stringify(row) + "\n"); console.log(JSON.stringify(row)); };

const app = await connect(Number(port));
const { send, evaluate, click, screenshot } = app;
const present = (id) => evaluate(`Boolean(document.querySelector('[data-testid="${id}"]'))`);
const waitFor = async (id, want = true, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await present(id)) === want) return true; await sleep(250); }
  return false;
};
const key = async (k, code, vk, modifiers = 0) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk, modifiers });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
};
const clickAt = async (x, y, button = "left") => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
};
const activeTestId = () => evaluate(`document.activeElement && document.activeElement.getAttribute("data-testid")`);

await waitFor("folder-tree-search", true, 60000);

// DF-306: Chat search panel.
await click('[data-testid="folder-tree-search"]');
const searchOpened = await waitFor("chat-search-panel");
await sleep(400);
const focused = await activeTestId();
await screenshot(join(outDir, "search-open.png"));
await clickAt(6, 6);
await sleep(500);
const searchAfterBackdrop = await present("chat-search-panel");
await key("Escape", "Escape", 27);
const searchClosedByEscape = await waitFor("chat-search-panel", false, 3000);
await key("k", "KeyK", 75, 2);
const searchOpenedByShortcut = await waitFor("chat-search-panel", true, 3000);
await click('[data-testid="chat-search-close"]');
const searchClosedByButton = await waitFor("chat-search-panel", false, 3000);
record({ check: "DF-306 search panel", searchOpened, focusedOnOpen: focused, expectedFocus: "top-bar-search-input",
  stillOpenAfterBackdropClick: searchAfterBackdrop, searchClosedByEscape, searchOpenedByShortcut, searchClosedByButton });

// DF-304: folder memory dialog, opened from a real folder's context menu.
const folder = await app.ipc("chat.explorer.createFolder", { parentId: null, name: "T127 dialog check" });
await evaluate("location.reload()").catch(() => null);
await sleep(3000);
await waitFor("folder-tree-search", true, 60000);
const rowSel = `[data-testid="tree-row-folder-${folder.id}"]`;
const row = await app.rectOf(rowSel);
let memoryOpened = false; let memoryAfterBackdrop = null; let memoryClosedByEscape = false; let memoryClosedByButton = false;
if (row) {
  await clickAt(row.x, row.y, "right");
  await waitFor("ctx-folder-memory", true, 5000);
  await click('[data-testid="ctx-folder-memory"]');
  memoryOpened = await waitFor("chat-folder-memory");
  await sleep(800);
  await screenshot(join(outDir, "folder-memory-open.png"));
  await clickAt(6, 6);
  await sleep(500);
  memoryAfterBackdrop = await present("chat-folder-memory");
  await key("Escape", "Escape", 27);
  memoryClosedByEscape = await waitFor("chat-folder-memory", false, 3000);
  await clickAt(row.x, row.y, "right");
  await waitFor("ctx-folder-memory", true, 5000);
  await click('[data-testid="ctx-folder-memory"]');
  await waitFor("chat-folder-memory");
  await click('[data-testid="chat-folder-memory-close"]');
  memoryClosedByButton = await waitFor("chat-folder-memory", false, 3000);
}
const dialogLabel = await evaluate(`(() => { const d = document.querySelector('[data-testid="chat-folder-memory"]'); return d ? d.getAttribute("aria-label") : null; })()`);
record({ check: "DF-304 folder memory dialog", folderId: folder.id, rowFound: Boolean(row), memoryOpened,
  stillOpenAfterBackdropClick: memoryAfterBackdrop, memoryClosedByEscape, memoryClosedByButton, dialogLabelAfterClose: dialogLabel });
await app.ipc("chat.explorer.deleteFolder", { id: folder.id }).catch((e) => record({ cleanup: "deleteFolder failed", error: String(e) }));
app.close();
````
