(() => [...document.querySelectorAll('[role="treeitem"], [data-testid^="tree-"]')]
  .filter((el) => el.offsetParent)
  .map((el) => [el.tagName.toLowerCase(), el.getAttribute('role') || '', el.getAttribute('data-testid') || '', el.getAttribute('aria-selected') || '', (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 50)].join(' | '))
  .slice(0, 40))()
