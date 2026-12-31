// Isolated-world content script on gemini.google.com. Relays tokens from the
// page-context script to the background service worker and answers token
// requests, with a same-origin /app HTML fetch as a fallback.
(() => {
  const PAGE_MARKER = 'gemini-relay-page';
  const CONTENT_MARKER = 'gemini-relay-content';

  function hasUsefulTokens(tokens) {
    return Boolean(
      tokens &&
        typeof tokens === 'object' &&
        (tokens.accessToken || tokens.buildLabel || tokens.sessionId),
    );
  }

  function forwardToBackground(tokens) {
    if (!hasUsefulTokens(tokens)) return;
    try {
      chrome.runtime
        .sendMessage({ type: 'PAGE_TOKENS', tokens })
        .catch(() => {});
    } catch {
      // Extension context invalidated after an update/reload.
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== PAGE_MARKER || data.type !== 'TOKENS') return;
    forwardToBackground(data.tokens);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'GET_TOKENS') return false;

    let settled = false;
    const onPageMessage = (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== PAGE_MARKER || data.type !== 'TOKENS') return;
      if (!hasUsefulTokens(data.tokens)) return;
      done({ tokens: data.tokens, source: 'page' });
    };

    const done = (payload) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onPageMessage);
      sendResponse(payload);
    };

    window.addEventListener('message', onPageMessage);
    try {
      window.postMessage({ source: CONTENT_MARKER, type: 'REQUEST_TOKENS' }, window.location.origin);
    } catch {
      // ignore
    }

    setTimeout(async () => {
      if (settled) return;
      try {
        const response = await fetch('/app', {
          credentials: 'include',
          cache: 'no-store',
          headers: { Accept: 'text/html,application/xhtml+xml' },
        });
        if (!response.ok) {
          done({ error: `HTTP ${response.status}` });
          return;
        }
        const html = await response.text();
        done({ html, source: 'html' });
      } catch (error) {
        done({ error: error && error.message ? error.message : 'fetch failed' });
      }
    }, 650);

    return true;
  });
})();
