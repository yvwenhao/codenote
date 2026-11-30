'use strict';

(() => {
  const bridge = window.chrome.webview;
  let rendered = false;
  let title;
  window.acquireVsCodeApi = () => ({ postMessage: (message) => bridge.postMessage(message) });
  bridge.addEventListener('message', ({ data }) => {
    if (data.type === 'theme') {
      const root = document.documentElement;
      root.className = data.theme === 'light' ? 'light' : 'dark';
      // The window frame, the arrow in the editor and the note share this colour.
      if (/^#[0-9a-f]{6}$/i.test(data.accent ?? '')) root.style.setProperty('--cn-accent', data.accent);
      return;
    }
    window.dispatchEvent(new MessageEvent('message', { data }));
    // The drawn window title bar shows the live note title, including unsaved heading edits.
    if (data.type === 'state' && typeof data.main?.title === 'string' && data.main.title !== title) {
      title = data.main.title;
      bridge.postMessage({ type: 'title', title });
    }
    if (!rendered && data.type === 'state') {
      rendered = true;
      bridge.postMessage({ type: 'rendered' });
    }
  });
  document.addEventListener('pointerdown', () => bridge.postMessage({ type: 'selected' }), { passive: true });
  document.addEventListener('dblclick', (event) => {
    if (event.button !== 0 || event.target.closest('a, button, input, textarea, select, label, summary, [contenteditable], [role="menu"], [role="group"]')) return;
    event.preventDefault();
    bridge.postMessage({ type: 'request-close' });
  });
})();
