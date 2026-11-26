'use strict';

(() => {
  const bridge = window.chrome.webview;
  let rendered = false;
  window.acquireVsCodeApi = () => ({ postMessage: (message) => bridge.postMessage(message) });
  bridge.addEventListener('message', ({ data }) => {
    if (data.type === 'theme') {
      document.documentElement.className = data.theme === 'light' ? 'light' : 'dark';
      return;
    }
    window.dispatchEvent(new MessageEvent('message', { data }));
    if (!rendered && data.type === 'state') {
      rendered = true;
      bridge.postMessage({ type: 'rendered' });
    }
  });
  document.addEventListener('pointerdown', () => bridge.postMessage({ type: 'selected' }), { passive: true });
  document.addEventListener('dblclick', (event) => {
    if (event.button !== 0 || event.target.closest('a, button, input, textarea, select, label, summary, [contenteditable]')) return;
    event.preventDefault();
    bridge.postMessage({ type: 'request-close' });
  });
})();
