(async () => {
  const row = document.querySelector('[data-testid="tree-row-folder-a18fbf78-b8ca-4e77-b887-3d84257f76d5"]');
  if (!row) return "no alpha folder row";
  const r = row.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 5 }));
  await new Promise(res => setTimeout(res, 300));
  const item = document.querySelector('[data-testid="ctx-folder-memory"]');
  if (!item) return "no Memory menu entry";
  item.click();
  for (let i = 0; i < 40; i++) {
    await new Promise(res => setTimeout(res, 250));
    const dlg = document.querySelector('[data-testid="chat-folder-memory"]');
    if (dlg && !/Loading memory snapshot/.test(dlg.innerText)) return dlg.innerText;
  }
  return "dialog did not load: " + (document.querySelector('[data-testid="chat-folder-memory"]')?.innerText ?? "absent");
})()
