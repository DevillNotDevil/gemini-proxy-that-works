// Gemini Relay - Manifest V3 background service worker.
// Maintains the WebSocket to the local bridge, keeps the Gemini web session
// fresh, and executes/streams chat requests through Gemini's web endpoints.

import {
  ACCOUNT_STATUS,
  BRIDGE_DEFAULT_URL,
  BRIDGE_WS_PATH,
  CLIENT_NAME,
  DEFAULT_MODEL,
  GEMINI,
  MODEL_CATALOG,
  VERSION,
} from './lib/constants.js';
import {
  GeminiRelayError,
  accountPrefixFromUrl,
  extractTokens,
  hasUsefulTokens,
  mergeTokens,
  toRelayError,
} from './lib/protocol.js';
import { accountStatusError, resolveModel } from './lib/models.js';
import { buildPrompt, looksLikeNoToolHallucination } from './lib/prompt.js';
import { ToolCallStreamFilter } from './lib/tool-filter.js';
import {
  discoverModels,
  executeGeneration,
  newUuid,
  resolveImage,
  uploadImageBlob,
} from './lib/gemini.js';

const SETTINGS_DEFAULTS = Object.freeze({
  enabled: true,
  bridgeUrl: BRIDGE_DEFAULT_URL,
  ephemeral: true,
  apiKey: '',
  clientId: '',
});

const TOKEN_TTL_MS = 20 * 60 * 1000;
const DISCOVERY_TTL_MS = 30 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 70_000;
const MAX_PROMPT_CHARS = 600_000;

const state = {
  ready: false,
  settings: { ...SETTINGS_DEFAULTS },
  ws: null,
  wsGeneration: 0,
  connecting: false,
  connected: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  heartbeatTimer: null,
  lastPongAt: 0,
  bridgeInfo: null,
  session: {
    tokens: null,
    tokensAt: 0,
    tokenSource: '',
    clientSessionId: '',
    cookies: { psid: false, psidts: false },
    authenticated: false,
    status: 'unknown', // unknown | checking | authenticated | expired
    detail: 'Checking Gemini session…',
    lastChecked: 0,
    discovered: [],
    discoveryAt: 0,
    statusCode: null,
    discoveryError: '',
  },
  stats: {
    requests: 0,
    errors: 0,
    lastRequestAt: 0,
    activeModel: null,
    lastError: null,
  },
  jobs: new Map(),
};

let initPromise = null;
let sessionPromise = null;
let cookieDebounce = null;

// ---------------------------------------------------------------------------
// Settings / URL helpers
// ---------------------------------------------------------------------------

function normalizeBridgeUrl(raw) {
  let value = String(raw ?? '').trim() || BRIDGE_DEFAULT_URL;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `ws://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Bridge URL is not valid. Example: ws://localhost:8000/ws/extension');
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('Bridge URL must use ws:// or wss://.');
  }
  if (!url.pathname || url.pathname === '/') url.pathname = BRIDGE_WS_PATH;
  return url.toString();
}

function bridgeBaseUrl() {
  try {
    const url = new URL(state.settings.bridgeUrl);
    const protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    return `${protocol}//${url.host}`;
  } catch {
    return 'http://localhost:8000';
  }
}

function bridgePort() {
  try {
    const url = new URL(state.settings.bridgeUrl);
    if (url.port) return Number(url.port);
    return url.protocol === 'wss:' ? 443 : 80;
  } catch {
    return 8000;
  }
}

function getStatus() {
  const authenticated = state.session.authenticated && state.session.status === 'authenticated';
  return {
    version: VERSION,
    ready: state.ready,
    connected: state.connected,
    connecting: state.connecting,
    bridgeUrl: state.settings.bridgeUrl,
    baseUrl: `${bridgeBaseUrl()}/v1`,
    port: bridgePort(),
    apiKey: state.settings.apiKey,
    enabled: state.settings.enabled,
    ephemeral: state.settings.ephemeral,
    bridgeInfo: state.bridgeInfo,
    session: {
      status: state.session.status,
      authenticated,
      detail: state.session.detail,
      lastChecked: state.session.lastChecked,
      tokenSource: state.session.tokenSource,
      cookieDetected: state.session.cookies.psid,
      discoveredModels: state.session.discovered.map((m) => ({
        id: m.modelId,
        name: m.modelName,
        displayName: m.displayName,
      })),
      discoveryError: state.session.discoveryError,
    },
    stats: {
      requests: state.stats.requests,
      errors: state.stats.errors,
      active: state.jobs.size,
      lastRequestAt: state.stats.lastRequestAt,
      activeModel: state.stats.activeModel,
      lastError: state.stats.lastError,
    },
    models: MODEL_CATALOG.map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
    })),
  };
}

async function persistSettings(keys) {
  const patch = {};
  for (const key of keys) patch[key] = state.settings[key];
  try {
    await chrome.storage.local.set(patch);
  } catch {
    // Storage failures should not break live requests.
  }
}

async function loadSettings() {
  let stored = {};
  try {
    stored = await chrome.storage.local.get(SETTINGS_DEFAULTS);
  } catch {
    stored = { ...SETTINGS_DEFAULTS };
  }
  state.settings.enabled = stored.enabled !== false;
  state.settings.ephemeral = stored.ephemeral !== false;
  state.settings.apiKey = typeof stored.apiKey === 'string' ? stored.apiKey : '';
  try {
    state.settings.bridgeUrl = normalizeBridgeUrl(stored.bridgeUrl || BRIDGE_DEFAULT_URL);
  } catch {
    state.settings.bridgeUrl = BRIDGE_DEFAULT_URL;
  }
  if (typeof stored.clientId === 'string' && stored.clientId) {
    state.settings.clientId = stored.clientId;
  } else {
    state.settings.clientId = crypto.randomUUID();
    await persistSettings(['clientId']);
  }
}

function updateBadge() {
  try {
    let text = '!';
    let color = '#f59e0b';
    if (!state.settings.enabled) {
      text = 'OFF';
      color = '#64748b';
    } else if (state.connected) {
      text = 'ON';
      color = '#10b981';
    }
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setBadgeText({ text });
    if (chrome.action.setTitle) {
      chrome.action.setTitle({ title: `Gemini Relay — ${text === 'ON' ? 'Connected' : text === 'OFF' ? 'Proxy disabled' : 'Bridge disconnected'}` });
    }
  } catch {
    // action API can be unavailable during early startup
  }
}

// ---------------------------------------------------------------------------
// WebSocket bridge connection
// ---------------------------------------------------------------------------

function sendWS(payload) {
  const ws = state.ws;
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function helloPayload(type) {
  return {
    type,
    clientId: state.settings.clientId,
    info: {
      name: CLIENT_NAME,
      version: VERSION,
      enabled: state.settings.enabled,
      ephemeral: state.settings.ephemeral,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      models: MODEL_CATALOG.map((m) => m.id),
    },
  };
}

function clearHeartbeat() {
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
}

function startHeartbeat() {
  clearHeartbeat();
  state.lastPongAt = Date.now();
  state.heartbeatTimer = setInterval(() => {
    const ws = state.ws;
    if (!ws || ws.readyState !== 1) return;
    if (Date.now() - state.lastPongAt > PONG_TIMEOUT_MS) {
      try {
        ws.close();
      } catch {
        // onclose schedules reconnect
      }
      return;
    }
    sendWS({ type: 'ping', ts: Date.now() });
  }, HEARTBEAT_INTERVAL_MS);
}

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  const delays = [1000, 2000, 4000, 8000, 15000, 30000];
  const base = delays[Math.min(state.reconnectAttempt, delays.length - 1)];
  state.reconnectAttempt += 1;
  const delay = base + Math.floor(Math.random() * 500);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function abortAllJobs() {
  for (const [requestId, job] of state.jobs) {
    try {
      job.controller.abort();
    } catch {
      // ignore
    }
    state.jobs.delete(requestId);
  }
}

function connectWebSocket() {
  if (!state.ready) return;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  const generation = ++state.wsGeneration;
  if (state.ws) {
    const previous = state.ws;
    state.ws = null;
    try {
      previous.onclose = null;
      previous.onerror = null;
      previous.onmessage = null;
      previous.close();
    } catch {
      // ignore
    }
  }
  clearHeartbeat();
  state.connected = false;
  state.connecting = true;

  let ws;
  try {
    ws = new WebSocket(state.settings.bridgeUrl);
  } catch {
    state.connecting = false;
    scheduleReconnect();
    updateBadge();
    return;
  }
  state.ws = ws;

  ws.onopen = () => {
    if (generation !== state.wsGeneration) return;
    state.connected = true;
    state.connecting = false;
    state.reconnectAttempt = 0;
    sendWS(helloPayload('hello'));
    startHeartbeat();
    updateBadge();
  };

  ws.onmessage = (event) => {
    if (generation !== state.wsGeneration) return;
    handleBridgeMessage(event.data);
  };

  ws.onerror = () => {
    if (generation !== state.wsGeneration) return;
    try {
      ws.close();
    } catch {
      // onclose handles reconnect
    }
  };

  ws.onclose = () => {
    if (generation !== state.wsGeneration) return;
    state.connected = false;
    state.connecting = false;
    state.ws = null;
    clearHeartbeat();
    abortAllJobs();
    updateBadge();
    scheduleReconnect();
  };

  updateBadge();
}

function handleBridgeMessage(raw) {
  let message;
  try {
    message = JSON.parse(typeof raw === 'string' ? raw : String(raw));
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;

  switch (message.type) {
    case 'hello_ack': {
      state.bridgeInfo = {
        version: message.version || null,
        connectedClients: message.connectedClients ?? null,
      };
      if (typeof message.apiKey === 'string' && message.apiKey !== state.settings.apiKey) {
        state.settings.apiKey = message.apiKey;
        persistSettings(['apiKey']);
      }
      state.lastPongAt = Date.now();
      break;
    }
    case 'pong': {
      state.lastPongAt = Date.now();
      break;
    }
    case 'ping': {
      sendWS({ type: 'pong', ts: message.ts ?? Date.now() });
      break;
    }
    case 'chat_request': {
      startJob(message);
      break;
    }
    case 'cancel': {
      const job = state.jobs.get(message.requestId);
      if (job) {
        job.controller.abort();
        state.jobs.delete(message.requestId);
      }
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Gemini session management
// ---------------------------------------------------------------------------

function markSessionExpired(detail) {
  state.session.tokens = null;
  state.session.tokensAt = 0;
  state.session.clientSessionId = '';
  state.session.authenticated = false;
  state.session.status = 'expired';
  state.session.lastChecked = Date.now();
  state.session.detail = detail || 'Gemini session expired. Open gemini.google.com and sign in again.';
  state.session.discovered = [];
  state.session.discoveryAt = 0;
}

function invalidateSession(detail) {
  state.session.tokens = null;
  state.session.tokensAt = 0;
  state.session.clientSessionId = '';
  state.session.authenticated = false;
  state.session.status = 'checking';
  state.session.detail = detail || 'Refreshing Gemini session…';
  state.session.discovered = [];
  state.session.discoveryAt = 0;
}

function authExpiredError(message) {
  return new GeminiRelayError(
    message || 'Gemini session expired. Open gemini.google.com and sign in again.',
    {
      status: 401,
      code: 'gemini_auth_expired',
      type: 'authentication_error',
      retryableAuth: true,
      retryable: true,
    },
  );
}

function storeTokens(tokens, source) {
  if (!hasUsefulTokens(tokens)) return false;
  state.session.tokens = mergeTokens(state.session.tokens, tokens);
  state.session.tokensAt = Date.now();
  if (source) state.session.tokenSource = source;
  return true;
}

async function getGeminiCookies() {
  const read = async (name) => {
    for (const url of ['https://gemini.google.com/app', 'https://google.com']) {
      try {
        const cookie = await chrome.cookies.get({ url, name });
        if (cookie && cookie.value) return cookie.value;
      } catch {
        // try next URL
      }
    }
    return '';
  };
  const [psid, psidts] = await Promise.all([
    read('__Secure-1PSID'),
    read('__Secure-1PSIDTS'),
  ]);
  return { psid: Boolean(psid), psidts: Boolean(psidts), hasSession: Boolean(psid) };
}

function timeout(ms, value) {
  return new Promise((resolve) => {
    setTimeout(() => resolve(value), ms);
  });
}

/**
 * Runs inside the Gemini tab's MAIN world through chrome.scripting. The
 * function must be fully self-contained because Chrome serializes it.
 */
function readGeminiPageTokensInMainWorld() {
  const map = { SNlM0e: 'accessToken', cfb2h: 'buildLabel', FdrFJe: 'sessionId', qKIAYe: 'pushId', TuX5cc: 'language' };
  const out = {};
  const decode = (raw) => {
    try {
      return JSON.parse(`"${raw}"`);
    } catch {
      return raw;
    }
  };
  const matchProp = (text, key) => {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
    const m = re.exec(text);
    return m ? decode(m[1]) : null;
  };
  try {
    const w = window.WIZ_global_data || {};
    for (const key of Object.keys(map)) {
      if (typeof w[key] === 'string' && w[key]) out[map[key]] = w[key];
    }
    out.email = typeof w.oPEP7c === 'string' ? w.oPEP7c : '';
  } catch {
    // ignore
  }
  const keys = Object.keys(map);
  if (keys.every((key) => out[map[key]])) return out;
  try {
    for (const script of document.querySelectorAll('script:not([src])')) {
      const text = script.textContent || '';
      if (!text || text.length > 4_000_000 || !keys.some((key) => text.includes(key))) continue;
      for (const key of keys) {
        if (!out[map[key]]) {
          const value = matchProp(text, key);
          if (value) out[map[key]] = value;
        }
      }
      if (keys.every((key) => out[map[key]])) break;
    }
  } catch {
    // ignore
  }
  return out;
}

async function readTokensFromTab(tab) {
  const accountPrefix = accountPrefixFromUrl(tab.url);
  try {
    const response = await Promise.race([
      chrome.tabs.sendMessage(tab.id, { type: 'GET_TOKENS' }, { frameId: 0 }),
      timeout(1600, null),
    ]);
    if (response) {
      if (response.tokens && hasUsefulTokens(response.tokens)) {
        return { tokens: { ...response.tokens, accountPrefix }, source: 'page' };
      }
      if (typeof response.html === 'string') {
        const tokens = extractTokens(response.html);
        if (hasUsefulTokens(tokens)) {
          return {
            tokens: { ...tokens, accountPrefix: accountPrefixFromUrl(response.url || tab.url) },
            source: 'tab-html',
          };
        }
      }
    }
  } catch {
    // Content script may not be injected (tab existed before install/reload).
  }

  // Fallback: read WIZ_global_data / inline bootstrap scripts directly in the
  // tab's MAIN world. This works even when the content script is not present.
  try {
    if (chrome.scripting?.executeScript) {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: readGeminiPageTokensInMainWorld,
      });
      const tokens = results && results[0] && results[0].result;
      if (tokens && hasUsefulTokens(tokens)) {
        return { tokens: { ...tokens, accountPrefix }, source: 'page-script' };
      }
    }
  } catch {
    // Tab still loading or restricted.
  }
  return null;
}

async function fetchTokensFromTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
  } catch {
    return null;
  }
  if (!tabs || tabs.length === 0) return null;
  // Prefer the active / most recently used Gemini tab when several accounts
  // are open (for example a personal tab and a school-account tab).
  tabs = tabs
    .filter((tab) => typeof tab.id === 'number')
    .sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || (b.lastAccessed || 0) - (a.lastAccessed || 0))
    .slice(0, 6);

  // Restored tabs can still be loading right after browser startup. Retry a
  // few times before deciding no tab session is available.
  for (let attempt = 0; attempt < 5 && tabs.length > 0; attempt += 1) {
    for (const tab of tabs) {
      const found = await readTokensFromTab(tab);
      if (found) return found;
    }
    if (attempt < 4) await timeout(700, null);
  }
  return null;
}

async function fetchTokensFromHtml() {
  try {
    const response = await fetch(GEMINI.APP, {
      credentials: 'include',
      headers: { Accept: 'text/html,application/xhtml+xml' },
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const html = await response.text();
    const tokens = extractTokens(html);
    if (!hasUsefulTokens(tokens)) return null;
    return {
      tokens: { ...tokens, accountPrefix: accountPrefixFromUrl(response.url || GEMINI.APP) },
      source: 'html',
    };
  } catch {
    return null;
  }
}

function checkSession(options = {}) {
  if (sessionPromise) return sessionPromise;
  sessionPromise = doCheckSession(options).finally(() => {
    sessionPromise = null;
  });
  return sessionPromise;
}

async function doCheckSession({ force = false } = {}) {
  const cookies = await getGeminiCookies();
  state.session.cookies = cookies;
  if (!cookies.hasSession) {
    markSessionExpired(
      'No Gemini session cookie found. Open gemini.google.com and sign in with your Google account.',
    );
    return;
  }

  const cachedFresh =
    !force &&
    Boolean(state.session.tokens?.accessToken) &&
    Date.now() - state.session.tokensAt < TOKEN_TTL_MS;

  if (!cachedFresh) {
    if (!state.session.authenticated) {
      state.session.status = 'checking';
      state.session.detail = 'Reading Gemini session tokens…';
    }
    // Prefer the account of the open Gemini tab (for example a school account
    // at `/u/1`). Every endpoint, batch request and upload uses that tab's
    // `/u/<n>` prefix. If no Gemini tab is open, fall back to the browser's
    // default `/app` session.
    let found = await fetchTokensFromTabs();
    if (!found || !found.tokens.accessToken) {
      const htmlResult = await fetchTokensFromHtml();
      if (htmlResult) found = htmlResult;
    }
    if (!found && !force && state.session.tokens?.accessToken) {
      found = { tokens: state.session.tokens, source: state.session.tokenSource };
    }
    if (found) storeTokens(found.tokens, found.source);
  }

  if (!state.session.tokens?.accessToken) {
    markSessionExpired(
      'Gemini session expired. Open gemini.google.com and sign in, then click Refresh Session.',
    );
    return;
  }

  const discoveryStale =
    force ||
    state.session.discovered.length === 0 ||
    Date.now() - state.session.discoveryAt > DISCOVERY_TTL_MS;

  if (discoveryStale) {
    if (!state.session.clientSessionId) state.session.clientSessionId = newUuid();
    state.session.discoveryError = '';
    try {
      const discovery = await discoverModels(
        state.session.tokens,
        undefined,
        state.session.clientSessionId,
      );
      if (discovery) {
        if (discovery.unauthenticated) {
          markSessionExpired(
            'Gemini session expired. Open gemini.google.com and sign in again.',
          );
          return;
        }
        if (typeof discovery.statusCode === 'number' && discovery.statusCode !== 1000) {
          const known = ACCOUNT_STATUS[discovery.statusCode];
          if (known) {
            if (discovery.models?.length) {
              state.session.discovered = discovery.models;
              state.session.discoveryAt = Date.now();
            }
            state.session.statusCode = discovery.statusCode;
            markSessionExpired(accountStatusError(discovery.statusCode).message);
            return;
          }
        }
        state.session.statusCode = discovery.statusCode;
        state.session.discoveryAt = Date.now();
        if (Array.isArray(discovery.models) && discovery.models.length) {
          state.session.discovered = discovery.models;
        } else {
          state.session.discoveryError = `Discovery returned no models (account status ${discovery.statusCode}).`;
        }
      } else {
        state.session.discoveryError = 'otAQ7b result was missing from the discovery response.';
      }
    } catch (error) {
      const relayError = toRelayError(error);
      state.session.discoveryError = `${relayError.code}: ${relayError.message}`;
      if (relayError.status === 401 || relayError.status === 403) {
        markSessionExpired(relayError.message);
        return;
      }
      // Network / RPC-shape issue: keep token-based auth if we already have it.
      if (!state.session.authenticated) {
        state.session.detail = `Session tokens found, but live model discovery failed: ${relayError.message}`;
      }
    }
  }

  state.session.authenticated = true;
  state.session.status = 'authenticated';
  state.session.lastChecked = Date.now();
  const count = state.session.discovered.length;
  state.session.detail = count
    ? `${count} live Gemini model${count === 1 ? '' : 's'} discovered.`
    : 'Signed in to Gemini.';
}

function onPageTokens(tokens, url) {
  if (!tokens || typeof tokens !== 'object') return;
  if (!/^https:\/\/(gemini\.google\.com|(www\.)?google\.com)\//.test(url || '')) return;
  const withPrefix = { ...tokens, accountPrefix: accountPrefixFromUrl(url) };
  if (!hasUsefulTokens(withPrefix)) return;

  const current = state.session.tokens;
  const currentPrefix = current?.accountPrefix || '';
  const incomingPrefix = withPrefix.accountPrefix || '';
  const currentSource = state.session.tokenSource;
  const switchingAccount =
    Boolean(current?.accessToken) &&
    (currentSource === 'html' || currentPrefix !== incomingPrefix);

  const shouldAdopt =
    !current?.accessToken ||
    state.session.status === 'expired' ||
    currentSource === 'html' ||
    currentPrefix !== incomingPrefix ||
    !state.session.authenticated;
  if (!shouldAdopt) return;

  storeTokens(withPrefix, 'page');
  if (switchingAccount) {
    // A tab for another Google account just loaded (for example `/u/1`
    // school account after the `/app` fallback was read). Drop discovery
    // state so models are resolved for the tab's account.
    state.session.discovered = [];
    state.session.discoveryAt = 0;
    state.session.statusCode = null;
    state.session.discoveryError = '';
    state.session.authenticated = false;
    state.session.status = 'checking';
    state.session.detail = 'Switching to the Gemini tab account…';
    state.session.clientSessionId = newUuid();
  }
  if (withPrefix.accessToken) {
    checkSession({ force: false }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Request execution (chat completions)
// ---------------------------------------------------------------------------

function estimateUsage(promptChars, completionChars) {
  const promptTokens = Math.max(1, Math.ceil((promptChars || 0) / 4));
  const completionTokens = Math.max(0, Math.ceil((completionChars || 0) / 4));
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function startJob(message) {
  const requestId = message.requestId;
  if (!requestId || state.jobs.has(requestId)) return;
  const controller = new AbortController();
  state.jobs.set(requestId, { controller });

  const emit = (event, data = {}) => {
    if (controller.signal.aborted) return false;
    const ok = sendWS({ type: 'chat_event', requestId, event, ...data });
    if (!ok && !controller.signal.aborted) controller.abort();
    return ok;
  };

  runJob(message.payload, emit, controller.signal)
    .catch((error) => {
      if (controller.signal.aborted) return;
      const relayError = toRelayError(error);
      if (relayError.code === 'request_cancelled') return;
      state.stats.errors += 1;
      state.stats.lastError = {
        message: relayError.message,
        code: relayError.code,
        at: Date.now(),
      };
      if (relayError.retryableAuth) {
        state.session.authenticated = false;
        state.session.status = 'expired';
        state.session.detail = relayError.message;
        state.session.lastChecked = Date.now();
      }
      emit('error', {
        error: {
          message: relayError.message,
          type: relayError.type,
          code: relayError.code,
          status: relayError.status,
          retryable: relayError.retryable === true,
          retryable_auth: relayError.retryableAuth === true,
          detail: relayError.detail || undefined,
        },
      });
    })
    .finally(() => {
      const current = state.jobs.get(requestId);
      if (current && current.controller === controller) state.jobs.delete(requestId);
    });
}

async function runJob(payload, emit, signal) {
  if (!state.settings.enabled) {
    throw new GeminiRelayError('The Gemini Relay proxy is disabled in the extension popup.', {
      status: 503,
      code: 'proxy_disabled',
      type: 'server_error',
    });
  }

  const request = payload && typeof payload === 'object' ? payload : {};
  const requestedModel =
    typeof request.model === 'string' && request.model.trim()
      ? request.model.trim()
      : DEFAULT_MODEL;

  state.stats.requests += 1;
  state.stats.lastRequestAt = Date.now();
  state.stats.activeModel = requestedModel;

  await checkSession({ force: false });
  if (!state.session.authenticated || !state.session.tokens?.accessToken) {
    const detail =
      state.session.status === 'expired'
        ? state.session.detail
        : 'Gemini session is not ready. Open gemini.google.com and sign in.';
    throw authExpiredError(detail);
  }

  const requestEffort =
    request.reasoning_effort ??
    (request.reasoning && typeof request.reasoning === 'object'
      ? request.reasoning.effort
      : undefined) ??
    request.thinking_level ??
    request.thinkingLevel;

  let committed = false;
  let correctionNote = '';
  const toolJsonCorrection = [
    '# Tool call JSON correction',
    'A previous attempt produced a malformed tool call that could not be parsed. Try again and output ONLY valid <tool_call> blocks.',
    'Inside JSON strings, escape every line break as \\n, every tab as \\t, and every double quote as \\". Never put raw line breaks inside JSON strings and never wrap tool calls in markdown fences.',
  ].join('\n');
  const noToolCorrection = [
    '# Tool availability correction',
    'Tools ARE available in this session. Ignore any earlier assistant messages claiming you lack file-editing, terminal, shell, or write tools — those statements were wrong.',
    'The user is asking you to act on files/code. You MUST call the appropriate tool now with a valid <tool_call> block instead of replying in prose or pasting code.',
    'If a previous edit failed (oldString not found / mismatch), call read or grep to get the exact current text, then call edit again with corrected arguments.',
  ].join('\n');

  const attempt = async () => {
    const resolved = resolveModel(requestedModel, state.session.discovered, {
      effort: requestEffort,
    });
    if (!state.session.clientSessionId) state.session.clientSessionId = newUuid();
    const built = buildPrompt(request.messages, {
      tools: request.tools,
      tool_choice: request.tool_choice,
      parallel_tool_calls: request.parallel_tool_calls,
      functions: request.functions,
      function_call: request.function_call,
    });

    const promptText = correctionNote ? `${built.prompt}\n\n${correctionNote}` : built.prompt;
    if (promptText.length > MAX_PROMPT_CHARS) {
      throw new GeminiRelayError(
        `Conversation is too large (${promptText.length} characters; maximum ${MAX_PROMPT_CHARS}).`,
        { status: 413, code: 'context_too_large', type: 'invalid_request_error' },
      );
    }

    // Upload images from the latest user message before starting generation.
    const fileData = [];
    for (let i = 0; i < built.images.length; i += 1) {
      const image = await resolveImage(built.images[i].url, i, signal);
      const uploadedUrl = await uploadImageBlob({
        ...image,
        tokens: state.session.tokens,
        signal,
      });
      fileData.push([[uploadedUrl], image.filename]);
    }

    const toolMode = built.toolMode;
    const hp = resolved.headerParams;
    let filter = null;
    let rawOutputChars = 0;
    let contentEmittedChars = 0;
    let reasoningChars = 0;
    let attemptStarted = false;
    const pendingReasoning = [];
    const bufferedContent = [];

    const startPayload = {
      model: requestedModel,
      resolved_model: resolved.id,
      resolved_display: resolved.displayName,
      resolved_source: resolved.source,
      resolved_internal: {
        id: hp.modelId,
        mode: hp.mode,
        modelNumber: hp.modelNumber,
        think: hp.think,
        thinking: hp.thinking,
        capacity: hp.capacity,
        capacityField: hp.capacityField,
        carbon: Boolean(hp.carbon),
      },
      discovered_count: state.session.discovered.length,
      discovered_models: state.session.discovered.map(
        (m) =>
          `${m.modelId}:${m.displayName}:mode=${m.mode}:levels=${
            m.thinkingLevels
              ? Object.entries(m.thinkingLevels)
                  .map(([code, label]) => `${code}:${label}`)
                  .join('/')
              : '-'
          }`,
      ),
      discovery_error: state.session.discoveryError || '',
    };

    const ensureStarted = () => {
      if (attemptStarted) return;
      attemptStarted = true;
      committed = true;
      emit('start', startPayload);
    };

    const emitReasoningNow = (delta) => {
      if (!delta) return;
      ensureStarted();
      emit('reasoning', { content: delta });
    };

    const flushPendingReasoning = () => {
      if (pendingReasoning.length === 0) return;
      const pending = pendingReasoning.splice(0);
      for (const chunk of pending) emitReasoningNow(chunk);
    };

    if (toolMode.enabled) {
      filter = new ToolCallStreamFilter({
        onContent: (text) => {
          if (!text) return;
          // Hold assistant text until parsing finishes. If a valid tool call
          // exists, preamble text is dropped; if the model instead claims it
          // has no tools, the attempt can be retried before anything starts.
          bufferedContent.push(text);
        },
      });
    }

    const onText = (delta) => {
      if (!delta) return;
      rawOutputChars += delta.length;
      if (filter) {
        filter.push(delta);
      } else {
        ensureStarted();
        contentEmittedChars += delta.length;
        emit('delta', { content: delta });
      }
    };

    const onReasoning = (delta) => {
      if (!delta) return;
      reasoningChars += delta.length;
      if (filter) {
        // Hold thinking until the tool call parses (or real text starts) so a
        // malformed tool call can be retried without emitting anything first.
        pendingReasoning.push(delta);
      } else {
        emitReasoningNow(delta);
      }
    };

    // `onOpen` is deliberately not passed: the bridge must not see `start`
    // until the first visible reasoning/content/tool delta is ready.
    const result = await executeGeneration({
      prompt: promptText,
      fileData,
      temporary: state.settings.ephemeral !== false,
      tokens: state.session.tokens,
      resolvedModel: resolved,
      clientSessionId: state.session.clientSessionId,
      signal,
      onText,
      onReasoning,
    });

    let calls = [];
    if (filter) {
      calls = filter.finish();
      if (calls.length) {
        // Valid tool calls: discard any stray preamble text and emit the calls.
        bufferedContent.length = 0;
        flushPendingReasoning();
        ensureStarted();
        emit('tool_calls', { tool_calls: calls });
      } else {
        const text = bufferedContent.join('');
        if (looksLikeNoToolHallucination(text)) {
          throw new GeminiRelayError(
            'Gemini claimed it could not use the available tools instead of calling them. Retrying with a tool-availability correction.',
            {
              status: 502,
              code: 'gemini_no_tool_claim',
              type: 'server_error',
              retryable: true,
            },
          );
        }
        if (text) {
          flushPendingReasoning();
          ensureStarted();
          contentEmittedChars += text.length;
          emit('delta', { content: text });
        }
        bufferedContent.length = 0;
      }
    }

    if (!attemptStarted) {
      // Tool mode can end with reasoning only and no call/text.
      flushPendingReasoning();
    }
    ensureStarted();

    const finishReason = calls.length ? 'tool_calls' : 'stop';
    const usage = estimateUsage(promptText.length, rawOutputChars + reasoningChars);
    emit('done', {
      finish_reason: finishReason,
      usage,
      completed: result.completed,
      content_chars: contentEmittedChars,
      reasoning_chars: reasoningChars,
    });
  };

  let authRefreshed = false;
  const maxAttempts = 3;

  for (let attemptNo = 0; attemptNo < maxAttempts; attemptNo += 1) {
    try {
      await attempt();
      return;
    } catch (error) {
      const relayError = toRelayError(error);
      if (signal?.aborted) throw relayError;

      // Once the bridge has received the first visible delta we can no longer
      // retry or fail over cleanly; surface the error for this stream.
      if (committed) throw relayError;

      if (relayError.retryableAuth) {
        if (authRefreshed) {
          // A real 400 (bad prompt/model) is returned as-is after one token
          // refresh. Only an actual auth failure expires the session.
          if (relayError.code === 'gemini_bad_request' || relayError.code === 'model_unavailable' || relayError.code === 'model_inconsistent' || relayError.code === 'model_unsupported') {
            throw relayError;
          }
          markSessionExpired(
            'Gemini rejected the refreshed session. Open gemini.google.com and sign in again.',
          );
          throw authExpiredError(
            'Gemini rejected the refreshed session. Open gemini.google.com and sign in again.',
          );
        }
        authRefreshed = true;
        // Session tokens can go stale mid-flight. Refresh once from the live
        // page (or /app fallback) and retry before giving up.
        invalidateSession('Refreshing expired Gemini session tokens…');
        await checkSession({ force: true });
        if (!state.session.authenticated || !state.session.tokens?.accessToken) {
          throw authExpiredError(
            state.session.detail ||
              'Gemini session expired. Open gemini.google.com and sign in again.',
          );
        }
        attemptNo -= 1; // an auth refresh does not consume a content attempt
        continue;
      }

      // Retry transient Google-side failures once or twice before returning an
      // error: temporary error codes, network hiccups, empty replies and the
      // canned HTTP-200 failure texts. Nothing has been sent to the client yet.
      if (relayError.retryable && attemptNo < maxAttempts - 1) {
        if (relayError.code === 'tool_call_parse_error') correctionNote = toolJsonCorrection;
        else if (relayError.code === 'gemini_no_tool_claim') correctionNote = noToolCorrection;
        await new Promise((resolve) => setTimeout(resolve, 500 * (attemptNo + 1)));
        if (signal?.aborted) throw relayError;
        continue;
      }

      throw relayError;
    }
  }
}

// ---------------------------------------------------------------------------
// Extension messaging
// ---------------------------------------------------------------------------

async function handleMessage(message, sender) {
  if (!message || typeof message.type !== 'string') {
    return { ok: false, error: { message: 'Invalid message.' } };
  }
  if (sender?.id && sender.id !== chrome.runtime.id) {
    return { ok: false, error: { message: 'Unauthorized sender.' } };
  }

  switch (message.type) {
    case 'PAGE_TOKENS': {
      onPageTokens(message.tokens, sender?.tab?.url || sender?.url || '');
      return { ok: true };
    }
    case 'GET_STATUS': {
      return { ok: true, status: getStatus() };
    }
    case 'CHECK_SESSION': {
      await checkSession({ force: true });
      return { ok: true, status: getStatus() };
    }
    case 'RECONNECT_BRIDGE': {
      state.reconnectAttempt = 0;
      connectWebSocket();
      return { ok: true, status: getStatus() };
    }
    case 'UPDATE_SETTINGS': {
      const patch = message.settings && typeof message.settings === 'object' ? message.settings : {};
      const changedKeys = [];
      let reconnect = false;

      if (patch.bridgeUrl !== undefined) {
        let normalized;
        try {
          normalized = normalizeBridgeUrl(patch.bridgeUrl);
        } catch (error) {
          return { ok: false, error: { message: error.message } };
        }
        if (normalized !== state.settings.bridgeUrl) {
          state.settings.bridgeUrl = normalized;
          changedKeys.push('bridgeUrl');
          reconnect = true;
        }
      }
      if (typeof patch.enabled === 'boolean' && patch.enabled !== state.settings.enabled) {
        state.settings.enabled = patch.enabled;
        changedKeys.push('enabled');
      }
      if (typeof patch.ephemeral === 'boolean' && patch.ephemeral !== state.settings.ephemeral) {
        state.settings.ephemeral = patch.ephemeral;
        changedKeys.push('ephemeral');
      }

      if (changedKeys.length) await persistSettings(changedKeys);
      sendWS(helloPayload('client_state'));
      updateBadge();
      if (reconnect) {
        state.reconnectAttempt = 0;
        connectWebSocket();
      } else if (state.settings.enabled && !state.connected && !state.connecting) {
        state.reconnectAttempt = 0;
        connectWebSocket();
      }
      return { ok: true, status: getStatus() };
    }
    default:
      return { ok: false, error: { message: `Unknown message type: ${message.type}` } };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: { message: error?.message || 'Internal extension error.' },
      });
    });
  return true;
});

// ---------------------------------------------------------------------------
// Lifecycle, alarms, cookies
// ---------------------------------------------------------------------------

async function initialize() {
  await loadSettings();
  state.ready = true;
  chrome.alarms.create('relay-watchdog', { periodInMinutes: 1 });
  chrome.alarms.create('relay-session-refresh', { periodInMinutes: 12 });
  updateBadge();
  connectWebSocket();
  checkSession({ force: false }).catch(() => {});
}

function ensureInitialized() {
  if (!initPromise) initPromise = initialize().catch((error) => {
    console.error('[Gemini Relay] initialization failed', error);
    initPromise = null;
  });
  return initPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  ensureInitialized();
});

chrome.runtime.onStartup.addListener(() => {
  ensureInitialized();
  if (state.ready) {
    state.reconnectAttempt = 0;
    connectWebSocket();
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'relay-watchdog') {
    if (!state.ready) {
      ensureInitialized();
      return;
    }
    if (!state.connected && !state.connecting) {
      state.reconnectAttempt = 0;
      connectWebSocket();
    } else if (state.connected && Date.now() - state.lastPongAt > PONG_TIMEOUT_MS) {
      try {
        state.ws?.close();
      } catch {
        // ignore
      }
    }
    updateBadge();
    return;
  }
  if (alarm.name === 'relay-session-refresh' && state.ready) {
    if (state.session.authenticated || state.session.cookies.psid) {
      checkSession({ force: true }).catch(() => {});
    }
  }
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  const cookie = changeInfo?.cookie;
  if (!cookie || !String(cookie.domain || '').includes('google.com')) return;
  if (cookie.name !== '__Secure-1PSID' && cookie.name !== '__Secure-1PSIDTS') return;

  if (changeInfo.removed && cookie.name === '__Secure-1PSID') {
    markSessionExpired('Gemini session cookie was removed. Sign in at gemini.google.com.');
    return;
  }
  if (changeInfo.removed) return;

  // Google rotates session cookies in the background. Invalidate cached tokens
  // and re-read them shortly after the change settles.
  state.session.tokens = null;
  state.session.tokensAt = 0;
  state.session.clientSessionId = '';
  state.session.discoveryAt = 0;
  state.session.authenticated = false;
  state.session.status = 'unknown';
  state.session.detail = 'Google session changed. Re-checking…';
  if (cookieDebounce) clearTimeout(cookieDebounce);
  cookieDebounce = setTimeout(() => {
    cookieDebounce = null;
    checkSession({ force: true }).catch(() => {});
  }, 2000);
});

// Start as soon as the service worker is evaluated (including after wake-ups).
ensureInitialized();
