(() => {
  const bubbles = [...document.querySelectorAll('[data-testid^="message-bubble-"]')];
  const last = bubbles[bubbles.length - 1];
  const busy = !!document.querySelector('[data-testid*="beam"], .accent-beam, [data-busy="true"]');
  return { count: bubbles.length, id: last ? last.getAttribute('data-testid') : null, len: last ? last.innerText.length : 0, tail: last ? last.innerText.slice(-120) : '', busyIndicator: busy };
})()
