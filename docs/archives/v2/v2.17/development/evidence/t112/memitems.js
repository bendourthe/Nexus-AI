(() => {
  const dlg = document.querySelector('[data-testid="chat-folder-memory"]');
  if (!dlg) return "absent";
  const items = [...dlg.querySelectorAll('li')].map(li => ({ text: li.querySelector('span')?.innerText, forget: li.querySelector('button[data-testid^="memory-forget-"]')?.dataset.testid ?? null }));
  return JSON.stringify(items);
})()
