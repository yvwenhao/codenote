'use strict';

(() => {
  const bridge = window.chrome.webview;
  window.acquireVsCodeApi = () => ({ postMessage: (message) => bridge.postMessage(message) });
  bridge.addEventListener('message', ({ data }) => {
    if (data.type === 'theme') {
      document.documentElement.className = data.theme === 'light' ? 'light' : 'dark';
      return;
    }
    window.dispatchEvent(new MessageEvent('message', { data }));
  });
  document.addEventListener('pointerdown', () => bridge.postMessage({ type: 'selected' }), { passive: true });
})();
