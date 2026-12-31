// Runs in the page's MAIN world on gemini.google.com. Reads Gemini's dynamic
// session tokens (SNlM0e / cfb2h / FdrFJe / qKIAYe / TuX5cc) from the page
// context (WIZ_global_data and inline bootstrap scripts) and hands them to the
// isolated content script through window.postMessage. No page globals are
// modified and no network calls are made here.
(() => {
  const TOKEN_KEYS = {
    SNlM0e: 'accessToken',
    cfb2h: 'buildLabel',
    FdrFJe: 'sessionId',
    qKIAYe: 'pushId',
    TuX5cc: 'language',
  };
  const KEY_NAMES = Object.keys(TOKEN_KEYS);
  const MARKER = 'gemini-relay-page';

  function decodeJsonString(raw) {
    try {
      return JSON.parse(`"${raw}"`);
    } catch {
      return raw;
    }
  }

  function matchProperty(text, key) {
    const patterns = [
      new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`),
      new RegExp(`\\b${key}\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`),
    ];
    for (const re of patterns) {
      const m = re.exec(text);
      if (m) return decodeJsonString(m[1]);
    }
    return null;
  }

  function readGlobal() {
    const out = {};
    try {
      const data = window.WIZ_global_data;
      if (!data || typeof data !== 'object') return out;
      for (const key of KEY_NAMES) {
        if (typeof data[key] === 'string' && data[key]) out[TOKEN_KEYS[key]] = data[key];
      }
    } catch {
      // WIZ_global_data unavailable
    }
    return out;
  }

  function readInlineScripts() {
    const out = {};
    let scripts;
    try {
      scripts = document.querySelectorAll('script:not([src])');
    } catch {
      return out;
    }
    for (const script of scripts) {
      let text = '';
      try {
        text = script.textContent || '';
      } catch {
        continue;
      }
      if (!text || text.length > 4_000_000) continue;
      if (!KEY_NAMES.some((key) => text.includes(key))) continue;
      for (const key of KEY_NAMES) {
        if (out[TOKEN_KEYS[key]]) continue;
        const value = matchProperty(text, key);
        if (value) out[TOKEN_KEYS[key]] = value;
      }
      if (KEY_NAMES.every((key) => out[TOKEN_KEYS[key]])) break;
    }
    return out;
  }

  function collectTokens() {
    const fromGlobal = readGlobal();
    const fromScripts = readInlineScripts();
    return { ...fromScripts, ...fromGlobal };
  }

  function publish() {
    const tokens = collectTokens();
    try {
      window.postMessage({ source: MARKER, type: 'TOKENS', tokens }, window.location.origin);
    } catch {
      // ignore
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'gemini-relay-content' || data.type !== 'REQUEST_TOKENS') return;
    publish();
  });

  publish();
  setTimeout(publish, 1200);
  setTimeout(publish, 3500);
})();
