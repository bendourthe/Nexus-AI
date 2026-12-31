(() => [...document.querySelectorAll('button, textarea, input, [role="button"], [contenteditable="true"]')]
  .filter((el) => el.offsetParent)
  .map((el) => [el.tagName.toLowerCase(), el.getAttribute('aria-label') || '', el.getAttribute('data-testid') || '', (el.innerText || el.placeholder || '').trim().slice(0, 40)].join(' | '))
  .slice(0, 60))()
