(() => {
  const actions = [...document.querySelectorAll('.editor-actions .action-label, .title-actions .action-label')];
  const target = actions.find((a) => /^Nexus AI Studio: New Chat\b/.test(a.getAttribute('aria-label') || ''));
  if (!target) return 'not found: ' + actions.map((a) => a.getAttribute('aria-label')).filter(Boolean).join(' | ');
  target.click();
  return 'clicked: ' + target.getAttribute('aria-label');
})()
