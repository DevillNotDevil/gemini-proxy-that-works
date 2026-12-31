#!/usr/bin/env node
// Gemini Relay Bridge - zero-dependency local HTTP -> WebSocket bridge.
// Exposes an OpenAI-compatible API on http://localhost:8000 and relays chat
// jobs to connected Gemini Relay Chrome extensions over /ws/extension.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const VERSION = '1.1.0';
export const WS_PATH = '/ws/extension';
export const DEFAULT_MODEL = 'gemini-helium';

export const PUBLIC_MODELS = Object.freeze([
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    description: 'Current fast everyday Gemini web model. Defaults to Medium thinking.',
  },
  {
    id: 'gemini-auto',
    label: 'Gemini Auto',
    description: 'Let Gemini automatically pick the model and thinking level for each prompt.',
  },
  {
    id: 'gemini-neon',
    label: 'Gemini Neon',
    description: 'Frontier-level Gemini model for deeper analysis and complex workflows (paid plans).',
  },
  {
    id: 'gemini-carbon',
    label: 'Gemini Carbon',
    description: 'Strongest Gemini model for advanced coding and hard problems (Google AI Ultra).',
  },
  {
    id: 'gemini-3.6-flash',
    label: 'Gemini 3.6 Flash (compat)',
    description: 'Compatibility alias. Maps to the closest live fast model (Helium when available).',
  },
  {
    id: 'gemini-3.1-pro',
    label: 'Gemini 3.1 Pro (compat)',
    description: 'Compatibility alias. Maps to the closest live pro model (Neon, then Helium).',
  },
  {
    id: 'gemini-pro-extended',
    label: 'Gemini Pro Extended (compat)',
    description: 'Compatibility alias for deep reasoning. Maps to Neon/Helium with High thinking.',
  },
  {
    id: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro (compat)',
    description: 'Compatibility alias for the stable Pro family.',
  },
  {
    id: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash (compat)',
    description: 'Compatibility alias for the stable fast family.',
  },
  {
    id: 'gemini-helium-low',
    label: 'Gemini Helium (Low)',
    description: 'Current fast everyday Gemini web model. Defaults to Medium thinking. Thinking level fixed to Low.',
  },
  {
    id: 'gemini-helium-medium',
    label: 'Gemini Helium (Medium)',
    description: 'Current fast everyday Gemini web model. Defaults to Medium thinking. Thinking level fixed to Medium.',
  },
  {
    id: 'gemini-helium-high',
    label: 'Gemini Helium (High)',
    description: 'Current fast everyday Gemini web model. Defaults to Medium thinking. Thinking level fixed to High.',
  },
  {
    id: 'gemini-neon-low',
    label: 'Gemini Neon (Low)',
    description: 'Frontier-level Gemini model for deeper analysis and complex workflows (paid plans). Thinking level fixed to Low.',
  },
  {
    id: 'gemini-neon-medium',
    label: 'Gemini Neon (Medium)',
    description: 'Frontier-level Gemini model for deeper analysis and complex workflows (paid plans). Thinking level fixed to Medium.',
  },
  {
    id: 'gemini-neon-high',
    label: 'Gemini Neon (High)',
    description: 'Frontier-level Gemini model for deeper analysis and complex workflows (paid plans). Thinking level fixed to High.',
  },
  {
    id: 'gemini-carbon-low',
    label: 'Gemini Carbon (Low)',
    description: 'Strongest Gemini model for advanced coding and hard problems (Google AI Ultra). Thinking level fixed to Low.',
  },
  {
    id: 'gemini-carbon-medium',
    label: 'Gemini Carbon (Medium)',
    description: 'Strongest Gemini model for advanced coding and hard problems (Google AI Ultra). Thinking level fixed to Medium.',
  },
  {
    id: 'gemini-carbon-high',
    label: 'Gemini Carbon (High)',
    description: 'Strongest Gemini model for advanced coding and hard problems (Google AI Ultra). Thinking level fixed to High.',
  },
]);

const SSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class BridgeError extends Error {
  constructor(status, code, message, type, extra = {}) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
    this.type = type || typeForStatus(status);
    Object.assign(this, extra);
  }
}

function typeForStatus(status) {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

function errorBody(message, type, code, param = null) {
  return { error: { message, type, param, code } };
}

function envFlag(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

function readApiKeyFile(keyFile) {
  try {
    const value = fs.readFileSync(keyFile, 'utf8').trim();
    return value.startsWith('sk-local-') ? value : '';
  } catch {
    return '';
  }
}

export function resolveConfig(options = {}) {
  const env = options.env || process.env;
  const allowNoAuth =
    options.allowNoAuth !== undefined
      ? Boolean(options.allowNoAuth)
      : envFlag(env.BRIDGE_ALLOW_NO_AUTH);
  const keyFile =
    options.keyFile ||
    env.BRIDGE_KEY_FILE ||
    path.join(__dirname, '.bridge-key');

  let apiKey = options.apiKey !== undefined
    ? String(options.apiKey || '').trim()
    : String(env.BRIDGE_API_KEY || env.GEMINI_RELAY_KEY || '').trim();

  if (!apiKey && !allowNoAuth) {
    apiKey = readApiKeyFile(keyFile);
    if (!apiKey) {
      apiKey = `sk-local-${crypto.randomBytes(24).toString('base64url')}`;
      try {
        fs.mkdirSync(path.dirname(keyFile), { recursive: true });
        fs.writeFileSync(keyFile, `${apiKey}\n`, { mode: 0o600 });
        try {
          fs.chmodSync(keyFile, 0o600);
        } catch {
          // best effort on platforms without chmod
        }
      } catch (error) {
        console.warn(`[gemini-relay] Could not persist API key to ${keyFile}: ${error.message}`);
      }
    }
  }

  const portValue = options.port !== undefined ? options.port : env.BRIDGE_PORT ?? env.PORT ?? 8000;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${portValue}`);
  }

  return {
    host: options.host || env.BRIDGE_HOST || '127.0.0.1',
    port,
    apiKey,
    allowNoAuth,
    keyFile,
    maxBodyBytes: options.maxBodyBytes ?? 64 * 1024 * 1024,
    maxWsPayloadBytes: options.maxWsPayloadBytes ?? 80 * 1024 * 1024,
    requestTimeoutMs: options.requestTimeoutMs ?? 10 * 60 * 1000,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 25_000,
    wsHelloTimeoutMs: options.wsHelloTimeoutMs ?? 10_000,
    quiet: options.quiet ?? envFlag(env.BRIDGE_QUIET),
  };
}

// ---------------------------------------------------------------------------
// Minimal RFC 6455 WebSocket server connection
// ---------------------------------------------------------------------------

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

class WSConnection {
  constructor(socket, { maxPayload = 30 * 1024 * 1024 } = {}) {
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.fragmentLength = 0;
    this.closed = false;
    this.closeSent = false;
    this.onmessage = null;
    this.onclose = null;
    this.onping = null;
    this.onpong = null;
    this._destroyTimer = null;

    try {
      socket.setNoDelay(true);
    } catch {
      // ignore
    }

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._finish(1006, 'socket closed', false));
    socket.on('end', () => {
      // Peer half-closed; finish if it hasn't already.
      this._finish(1000, 'end', false);
    });
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
  }

  feed(chunk) {
    this._onData(chunk);
  }

  _onData(chunk) {
    if (this.closed) return;
    if (!chunk || chunk.length === 0) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this._parse();
  }

  _parse() {
    while (!this.closed) {
      const buf = this.buffer;
      if (buf.length < 2) return;

      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, 'RSV bits must be zero');
        return;
      }
      if (!masked) {
        this.close(1002, 'Client frames must be masked');
        return;
      }
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        const bigLength = buf.readBigUInt64BE(2);
        if (bigLength > BigInt(this.maxPayload)) {
          this.close(1009, 'Message too big');
          return;
        }
        length = Number(bigLength);
        offset = 10;
      }
      if (length > this.maxPayload) {
        this.close(1009, 'Message too big');
        return;
      }
      if (buf.length < offset + 4 + length) return;

      const mask = buf.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) {
        payload[i] = buf[offset + i] ^ mask[i & 3];
      }
      this.buffer = buf.subarray(offset + length);

      const isControl = opcode >= 0x8;
      if (isControl) {
        if (!fin || length > 125) {
          this.close(1002, 'Invalid control frame');
          return;
        }
        this._handleControl(opcode, payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode !== null) {
          this.close(1002, 'Nested data frames');
          return;
        }
        if (opcode === 0x2) {
          this.close(1003, 'Binary frames are not supported');
          return;
        }
        if (fin) {
          this._deliver(payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
          this.fragmentLength = payload.length;
        }
      } else if (opcode === 0x0) {
        if (this.fragmentOpcode === null) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this.fragmentLength += payload.length;
        if (this.fragmentLength > this.maxPayload) {
          this.close(1009, 'Message too big');
          return;
        }
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments, this.fragmentLength);
          this.fragments = [];
          this.fragmentOpcode = null;
          this.fragmentLength = 0;
          this._deliver(full);
        }
      } else {
        this.close(1002, `Unsupported opcode ${opcode}`);
        return;
      }
    }
  }

  _handleControl(opcode, payload) {
    if (opcode === 0x8) {
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8').slice(0, 120);
      }
      if (!this.closeSent) this._sendClose(code === 1005 || code === 1006 ? 1000 : code, '');
      this._finish(code, reason, true);
    } else if (opcode === 0x9) {
      this._sendFrame(0xa, payload);
      if (this.onping) this.onping();
    } else if (opcode === 0xa) {
      if (this.onpong) this.onpong();
    } else {
      this.close(1002, 'Unknown control opcode');
    }
  }

  _deliver(payload) {
    if (this.onmessage) {
      try {
        this.onmessage(payload.toString('utf8'));
      } catch (error) {
        if (!this.closed) this.close(1011, 'Internal handler error');
      }
    }
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      return this.socket.write(encodeFrame(opcode, payload));
    } catch {
      return false;
    }
  }

  _sendClose(code, reason = '') {
    if (this.closeSent) return;
    this.closeSent = true;
    let reasonBuf = Buffer.from(String(reason || ''), 'utf8');
    if (reasonBuf.length > 123) reasonBuf = reasonBuf.subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._sendFrame(0x8, payload);
  }

  sendText(text) {
    if (this.closed) return false;
    return this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  ping() {
    return this._sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this._sendClose(code, reason);
    this._finish(code, reason, false);
  }

  _finish(code, reason, remote) {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.closeSent) this._sendClose(code === 1006 ? 1000 : code, '');
    } catch {
      // ignore
    }
    const socket = this.socket;
    try {
      socket.end();
    } catch {
      // ignore
    }
    // Give the close frame a moment to flush, then hard-destroy if needed.
    this._destroyTimer = setTimeout(() => {
      try {
        if (!socket.destroyed) socket.destroy();
      } catch {
        // ignore
      }
    }, 400);
    if (this._destroyTimer.unref) this._destroyTimer.unref();

    const callback = this.onclose;
    this.onclose = null;
    this.onmessage = null;
    this.onping = null;
    this.onpong = null;
    if (callback) {
      try {
        callback(code, reason, remote);
      } catch {
        // ignore
      }
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP / WebSocket bridge
// ---------------------------------------------------------------------------

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-API-Key',
    'Access-Control-Max-Age': '86400',
    ...extra,
  };
}

function writeJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function writeError(res, status, code, message, type = typeForStatus(status)) {
  writeJson(res, status, errorBody(message, type, code));
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > maxBytes) {
        rejected = true;
        reject(new BridgeError(413, 'request_too_large', `Request body exceeds ${maxBytes} bytes.`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        reject(new BridgeError(400, 'empty_body', 'Request body must be valid JSON.'));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new BridgeError(400, 'invalid_json', 'Request body must be valid JSON.'));
      }
    });
    req.on('error', (error) => {
      if (!rejected) {
        rejected = true;
        reject(new BridgeError(400, 'request_aborted', error.message || 'Request stream error.'));
      }
    });
  });
}

function validateChatRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BridgeError(400, 'invalid_request', 'Request body must be a JSON object.');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new BridgeError(400, 'invalid_request', '`messages` must be a non-empty array.');
  }
  for (let i = 0; i < body.messages.length; i += 1) {
    const msg = body.messages[i];
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      throw new BridgeError(400, 'invalid_request', `messages[${i}] must be an object.`);
    }
    if (typeof msg.role !== 'string' || !msg.role.trim()) {
      throw new BridgeError(400, 'invalid_request', `messages[${i}].role must be a string.`);
    }
    if (
      msg.content !== undefined &&
      msg.content !== null &&
      typeof msg.content !== 'string' &&
      !Array.isArray(msg.content)
    ) {
      throw new BridgeError(
        400,
        'invalid_request',
        `messages[${i}].content must be a string, an array of parts, or null.`,
      );
    }
  }
  if (body.model !== undefined && typeof body.model !== 'string') {
    throw new BridgeError(400, 'invalid_request', '`model` must be a string.');
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw new BridgeError(400, 'invalid_request', '`stream` must be a boolean.');
  }
  if (body.n !== undefined && body.n !== 1) {
    throw new BridgeError(400, 'invalid_request', 'Only n=1 is supported.');
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    throw new BridgeError(400, 'invalid_request', '`tools` must be an array.');
  }
  if (body.functions !== undefined && !Array.isArray(body.functions)) {
    throw new BridgeError(400, 'invalid_request', '`functions` must be an array.');
  }
  if (
    body.stream_options !== undefined &&
    (typeof body.stream_options !== 'object' ||
      body.stream_options === null ||
      Array.isArray(body.stream_options))
  ) {
    throw new BridgeError(400, 'invalid_request', '`stream_options` must be an object.');
  }
  const model =
    typeof body.model === 'string' && body.model.trim() ? body.model.trim() : DEFAULT_MODEL;
  const stream = body.stream === true;
  const includeUsage = Boolean(stream && body.stream_options && body.stream_options.include_usage === true);
  return {
    payload: { ...body, model, stream },
    model,
    stream,
    includeUsage,
  };
}

function normalizeIncomingToolCalls(raw, startIndex) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const call of raw) {
    if (!call || typeof call !== 'object') continue;
    const fn = call.function && typeof call.function === 'object' ? call.function : call;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    let args = fn.arguments;
    if (typeof args !== 'string') {
      try {
        args = JSON.stringify(args ?? {});
      } catch {
        args = '{}';
      }
    }
    out.push({
      index: startIndex + out.length,
      id: typeof call.id === 'string' && call.id ? call.id : `call_${crypto.randomBytes(8).toString('hex')}`,
      type: 'function',
      function: { name, arguments: args },
    });
  }
  return out;
}

function normalizeExtError(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  let status = Number(raw?.status);
  if (!Number.isInteger(status) || status < 400 || status > 599) status = 502;
  return {
    status,
    code: typeof source.code === 'string' && source.code ? source.code : 'extension_error',
    type: typeof source.type === 'string' && source.type ? source.type : typeForStatus(status),
    message:
      typeof source.message === 'string' && source.message
        ? source.message
        : 'The Chrome extension reported an unspecified error.',
    retryable: source.retryable === true || source.retryable_auth === true,
    detail: typeof source.detail === 'string' ? source.detail.slice(0, 500) : '',
  };
}

function clampUsageNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function normalizeUsage(raw, job) {
  if (raw && typeof raw === 'object') {
    const prompt = clampUsageNumber(raw.prompt_tokens);
    const completion = clampUsageNumber(raw.completion_tokens);
    const total =
      clampUsageNumber(raw.total_tokens) || prompt + completion;
    return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
  }
  const promptChars = job.payload && Array.isArray(job.payload.messages)
    ? JSON.stringify(job.payload.messages).length
    : 0;
  const completionChars = job.content.length + job.reasoning.length + JSON.stringify(job.toolCalls).length;
  const prompt = Math.max(1, Math.ceil(promptChars / 4));
  const completion = Math.max(0, Math.ceil(completionChars / 4));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

/**
 * Create the bridge (HTTP server + WebSocket pool) without listening yet.
 */
export function createBridgeServer(options = {}) {
  const config = resolveConfig(options);
  const log = (...args) => {
    if (!config.quiet) console.log(...args);
  };

  /** @type {Map<string, any>} */
  const clients = new Map();
  /** @type {Map<string, any>} */
  const jobs = new Map();
  const connections = new Set();
  let clientSequence = 0;
  let roundRobin = 0;

  const stats = {
    startedAt: Date.now(),
    requestsTotal: 0,
    requestsOk: 0,
    requestsError: 0,
    activeRequests: 0,
  };

  function isAuthorized(req) {
    if (!config.apiKey) return true;
    const authHeader = req.headers.authorization || '';
    let token = '';
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (typeof req.headers['x-api-key'] === 'string') {
      token = req.headers['x-api-key'].trim();
    }
    if (!token) return false;
    const a = Buffer.from(token);
    const b = Buffer.from(config.apiKey);
    if (a.length !== b.length) return false;
    try {
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  function activeClients() {
    return [...clients.values()].filter(
      (client) => client.registered && client.enabled && !client.conn.closed,
    );
  }

  function pickClient(tried) {
    const eligible = activeClients().filter((client) => !tried.has(client));
    if (eligible.length === 0) return null;
    const index = roundRobin % eligible.length;
    roundRobin = (roundRobin + 1) % 1_000_000_007;
    return eligible[index];
  }

  function noClientError() {
    const registered = [...clients.values()].filter((client) => client.registered).length;
    if (registered > 0) {
      return new BridgeError(
        503,
        'proxy_disabled',
        'The Gemini Relay proxy is disabled in the extension popup. Enable it to send requests.',
      );
    }
    return new BridgeError(
      503,
      'no_extension_connected',
      'No Gemini Relay extension is connected. Load the extension in Chrome and make sure the bridge is running.',
    );
  }

  function sendClient(client, payload) {
    if (!client || !client.conn || client.conn.closed) return false;
    try {
      return client.conn.sendText(JSON.stringify(payload));
    } catch {
      return false;
    }
  }

  // ----- WebSocket client lifecycle ---------------------------------------

  function handleClientMessage(client, raw) {
    client.lastSeen = Date.now();
    client.alive = true;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'hello': {
        registerClient(client, message);
        break;
      }
      case 'client_state': {
        if (!client.registered) break;
        updateClientInfo(client, message);
        sendClient(client, { type: 'state_ack', enabled: client.enabled });
        break;
      }
      case 'chat_event': {
        if (client.registered) handleClientEvent(client, message);
        break;
      }
      case 'ping': {
        sendClient(client, { type: 'pong', ts: message.ts ?? Date.now() });
        break;
      }
      case 'pong': {
        client.alive = true;
        break;
      }
      default:
        break;
    }
  }

  function updateClientInfo(client, message) {
    const info = message.info && typeof message.info === 'object' ? message.info : {};
    client.enabled = info.enabled !== false;
    client.info = {
      name: typeof info.name === 'string' ? info.name.slice(0, 80) : client.info?.name || 'Gemini Relay',
      version: typeof info.version === 'string' ? info.version.slice(0, 40) : client.info?.version || '',
      ephemeral: info.ephemeral !== false,
      userAgent: typeof info.userAgent === 'string' ? info.userAgent.slice(0, 300) : '',
      models: Array.isArray(info.models)
        ? info.models.filter((m) => typeof m === 'string').slice(0, 40)
        : [],
    };
  }

  function registerClient(client, message) {
    const requestedId =
      typeof message.clientId === 'string' && message.clientId.trim()
        ? message.clientId.trim().slice(0, 100)
        : `client-${++clientSequence}`;

    const existing = clients.get(requestedId);
    client.id = requestedId;
    client.registered = true;
    client.connectedAt = Date.now();
    client.lastSeen = Date.now();
    client.alive = true;
    updateClientInfo(client, message);
    if (client.helloTimer) {
      clearTimeout(client.helloTimer);
      client.helloTimer = null;
    }
    clients.delete(requestedId);
    clients.set(requestedId, client);

    sendClient(client, {
      type: 'hello_ack',
      apiKey: config.apiKey,
      version: VERSION,
      connectedClients: activeClients().length,
      wsPath: WS_PATH,
      models: PUBLIC_MODELS.map((m) => m.id),
    });
    if (existing && existing !== client) {
      // Replacement is already in the pool, so any in-flight job on the old
      // socket can fail over to this new connection.
      existing.conn.close(4000, 'Replaced by a newer connection');
    }
    log(
      `[ws] extension connected: ${client.id}${client.enabled ? '' : ' (proxy disabled)'} — ${activeClients().length} active`,
    );
  }

  function handleClientClose(client) {
    if (client.helloTimer) {
      clearTimeout(client.helloTimer);
      client.helloTimer = null;
    }
    client.registered = false;
    if (client.id && clients.get(client.id) === client) {
      clients.delete(client.id);
    }
    log(`[ws] extension disconnected: ${client.id || 'unregistered'}`);

    for (const job of [...jobs.values()]) {
      if (job.client === client) {
        client.inflight.delete(job.id);
        job.client = null;
        handleAttemptError(job, {
          status: 502,
          code: 'extension_disconnected',
          type: 'server_error',
          message: 'The Chrome extension disconnected while handling the request.',
          retryable: true,
        });
      }
    }
  }

  // ----- Job lifecycle -----------------------------------------------------

  function clearJobTimer(job) {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
  }

  function releaseClient(job) {
    if (job.client) {
      job.client.inflight.delete(job.id);
      job.client = null;
    }
  }

  function writeSSE(res, payload) {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // client went away; res close handler cancels the job
    }
  }

  function writeChunk(job, delta, finishReason = null) {
    writeSSE(job.res, {
      id: job.id,
      object: 'chat.completion.chunk',
      created: job.created,
      model: job.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
  }

  function beginSSE(job) {
    if (job.committed || job.finished) return;
    job.committed = true;
    const res = job.res;
    try {
      res.writeHead(200, {
        ...corsHeaders(),
        ...SSE_HEADERS,
        'X-Request-Id': job.id,
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true);
    } catch {
      // ignore; write failures below will be handled by res close
    }
    writeChunk(job, { role: 'assistant' });
  }

  function finalizeJob(job, outcome) {
    if (job.finished) return;
    job.finished = true;
    clearJobTimer(job);
    releaseClient(job);
    jobs.delete(job.id);
    stats.activeRequests = jobs.size;
    if (!job.counted) {
      job.counted = true;
      if (outcome === 'ok') stats.requestsOk += 1;
      else if (outcome === 'error') stats.requestsError += 1;
    }
  }

  function failJob(job, errorInfo) {
    if (job.finished) return;
    clearJobTimer(job);
    releaseClient(job);
    const info = errorInfo || {
      status: 500,
      code: 'bridge_error',
      type: 'server_error',
      message: 'The request failed inside the bridge.',
    };
    const status = Number.isInteger(info.status) && info.status >= 400 && info.status <= 599
      ? info.status
      : 500;

    if (job.stream && job.committed) {
      writeSSE(job.res, errorBody(info.message, info.type || typeForStatus(status), info.code));
      try {
        if (!job.res.writableEnded) {
          job.res.write('data: [DONE]\n\n');
          job.res.end();
        }
      } catch {
        // ignore
      }
    } else {
      writeJson(
        job.res,
        status,
        errorBody(info.message, info.type || typeForStatus(status), info.code),
      );
    }
    finalizeJob(job, 'error');
  }

  function shouldFailover(errorInfo) {
    if (!errorInfo) return false;
    if (errorInfo.retryable === false) return false;
    const status = errorInfo.status;
    if (status === 400 || status === 404 || status === 413 || status === 422) return false;
    if (errorInfo.type === 'invalid_request_error' && status < 500) return false;
    return (
      errorInfo.retryable === true ||
      [401, 403, 408, 409, 425, 429, 500, 502, 503, 504].includes(status) ||
      status >= 500
    );
  }

  function resetJobAttempt(job) {
    job.started = false;
    job.committed = false;
    job.content = '';
    job.reasoning = '';
    job.toolCalls = [];
    job.toolCallCount = 0;
    job.finishReason = null;
    job.usage = null;
  }

  function armJobTimer(job) {
    clearJobTimer(job);
    job.timer = setTimeout(() => onJobTimeout(job), config.requestTimeoutMs);
    if (job.timer.unref) job.timer.unref();
  }

  function dispatchJob(job) {
    if (job.finished || job.cancelled) return;
    const client = pickClient(job.tried);
    if (!client) {
      const info =
        job.lastError ||
        (job.tried.size === 0
          ? (() => {
              const error = noClientError();
              return {
                status: error.status,
                code: error.code,
                type: error.type,
                message: error.message,
                retryable: false,
              };
            })()
          : {
              status: 502,
              code: 'extension_request_failed',
              type: 'server_error',
              message: 'The Chrome extension did not complete the request.',
              retryable: false,
            });
      failJob(job, info);
      return;
    }

    job.tried.add(client);
    job.client = client;
    client.inflight.add(job.id);
    job.attempt += 1;
    job.started = false;
    armJobTimer(job);

    const sent = sendClient(client, {
      type: 'chat_request',
      requestId: job.id,
      payload: job.payload,
      stream: job.stream,
    });
    if (!sent) {
      client.inflight.delete(job.id);
      job.client = null;
      handleAttemptError(job, {
        status: 502,
        code: 'extension_send_failed',
        type: 'server_error',
        message: 'Could not send the request to the Chrome extension.',
        retryable: true,
      });
    }
  }

  function handleAttemptError(job, rawError) {
    if (job.finished) return;
    clearJobTimer(job);
    releaseClient(job);
    const info = normalizeExtError(rawError);
    job.lastError = info;
    if (!config.quiet) {
      log(
        `[chat] ${job.id} attempt failed (${info.code}/${info.status}): ${info.message}${
          info.detail ? ` | ${info.detail.replace(/\s+/g, ' ').slice(0, 240)}` : ''
        }`,
      );
    }

    const committedStream = job.stream && job.committed;
    if (!committedStream && shouldFailover(info) && pickClient(job.tried)) {
      resetJobAttempt(job);
      dispatchJob(job);
      return;
    }
    failJob(job, info);
  }

  function onJobTimeout(job) {
    if (job.finished) return;
    job.timer = null;
    const timedOutClient = job.client;
    if (timedOutClient) {
      sendClient(timedOutClient, { type: 'cancel', requestId: job.id });
    }
    handleAttemptError(job, {
      status: 504,
      code: 'gemini_timeout',
      type: 'server_error',
      message: 'Timed out waiting for Gemini to finish the response.',
      retryable: true,
    });
  }

  function cancelJob(job) {
    if (job.finished) return;
    job.cancelled = true;
    clearJobTimer(job);
    const client = job.client;
    releaseClient(job);
    if (client) sendClient(client, { type: 'cancel', requestId: job.id });
    finalizeJob(job, 'cancelled');
  }

  function handleClientEvent(client, message) {
    const job = jobs.get(message.requestId);
    if (!job || job.finished || job.client !== client) return;

    switch (message.event) {
      case 'start': {
        job.started = true;
        job.resolved = {
          model: message.resolved_model || job.model,
          display: message.resolved_display || '',
          source: message.resolved_source || '',
          internal: message.resolved_internal || null,
        };
        if (!config.quiet) {
          const internal = job.resolved.internal;
          log(
            `[chat] ${job.id} → ${job.resolved.model}${
              internal
                ? ` (${internal.id}, mode=${internal.mode}, think=${internal.think ?? internal.thinking ?? '?'}${internal.carbon ? ', carbon' : ''})`
                : ''
            } via ${job.client?.id || 'unknown'}${
              message.resolved_source ? ` [${message.resolved_source}]` : ''
            }${message.discovered_count !== undefined ? ` discovered=${message.discovered_count}` : ''}${
              Array.isArray(message.discovered_models) && message.discovered_models.length
                ? ` live_models=[${message.discovered_models.join(' | ')}]`
                : ''
            }${message.discovery_error ? ` discovery_error="${message.discovery_error}"` : ''}`,
          );
        }
        if (job.stream && !job.committed) beginSSE(job);
        break;
      }
      case 'delta': {
        if (typeof message.content !== 'string' || !message.content) break;
        if (job.stream && !job.committed) beginSSE(job);
        job.content += message.content;
        if (job.stream) writeChunk(job, { content: message.content });
        break;
      }
      case 'reasoning': {
        if (typeof message.content !== 'string' || !message.content) break;
        if (job.stream && !job.committed) beginSSE(job);
        job.reasoning += message.content;
        if (job.stream) writeChunk(job, { reasoning_content: message.content });
        break;
      }
      case 'tool_calls': {
        const calls = normalizeIncomingToolCalls(message.tool_calls, job.toolCallCount);
        if (!calls.length) break;
        job.toolCallCount += calls.length;
        if (job.stream && !job.committed) beginSSE(job);
        job.toolCalls.push(...calls);
        if (job.stream) writeChunk(job, { tool_calls: calls });
        break;
      }
      case 'done': {
        finishJob(job, message);
        break;
      }
      case 'error': {
        handleAttemptError(job, message.error);
        break;
      }
      default:
        break;
    }
  }

  function finishJob(job, message) {
    if (job.finished) return;
    clearJobTimer(job);
    releaseClient(job);

    const finishReason =
      typeof message.finish_reason === 'string' && message.finish_reason
        ? message.finish_reason
        : job.toolCalls.length
          ? 'tool_calls'
          : 'stop';
    const usage = normalizeUsage(message.usage, job);

    if (job.stream) {
      if (!job.committed) beginSSE(job);
      writeChunk(job, {}, finishReason);
      if (job.includeUsage) {
        writeSSE(job.res, {
          id: job.id,
          object: 'chat.completion.chunk',
          created: job.created,
          model: job.model,
          choices: [],
          usage,
        });
      }
      try {
        if (!job.res.writableEnded) {
          job.res.write('data: [DONE]\n\n');
          job.res.end();
        }
      } catch {
        // ignore
      }
    } else {
      let content = job.content;
      if (job.toolCalls.length && !content.trim()) content = null;
      const assistantMessage = { role: 'assistant', content };
      if (job.reasoning) assistantMessage.reasoning_content = job.reasoning;
      if (job.toolCalls.length) {
        assistantMessage.tool_calls = job.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.function.name, arguments: call.function.arguments },
        }));
      }
      writeJson(job.res, 200, {
        id: job.id,
        object: 'chat.completion',
        created: job.created,
        model: job.model,
        choices: [{ index: 0, message: assistantMessage, finish_reason: finishReason }],
        usage,
      });
    }
    log(`[chat] ${job.id} done (${finishReason})`);
    finalizeJob(job, 'ok');
  }

  function startChatJob(payload, res, stream, includeUsage) {
    const id = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const job = {
      id,
      created,
      model: payload.model,
      payload,
      stream,
      includeUsage,
      res,
      tried: new Set(),
      client: null,
      attempt: 0,
      started: false,
      committed: false,
      content: '',
      reasoning: '',
      toolCalls: [],
      toolCallCount: 0,
      finishReason: null,
      usage: null,
      timer: null,
      finished: false,
      cancelled: false,
      counted: false,
      lastError: null,
    };
    jobs.set(id, job);
    stats.requestsTotal += 1;
    stats.activeRequests = jobs.size;

    res.on('close', () => {
      if (!job.finished && !res.writableEnded) cancelJob(job);
    });

    const toolCount = Array.isArray(payload.tools) ? payload.tools.length : 0;
    log(
      `[chat] ${id} ${payload.model} ${stream ? 'stream' : 'json'} tools=${toolCount} tool_choice=${
        payload.tool_choice === undefined ? 'auto(default)' : JSON.stringify(payload.tool_choice)
      } — dispatching`,
    );
    dispatchJob(job);
  }

  // ----- HTTP endpoints ----------------------------------------------------

  function healthPayload() {
    const registered = [...clients.values()].filter((client) => client.registered);
    return {
      status: 'ok',
      service: 'gemini-relay-bridge',
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - stats.startedAt) / 1000),
      authRequired: Boolean(config.apiKey),
      websocket: {
        path: WS_PATH,
        connectedClients: registered.length,
        enabledClients: registered.filter((client) => client.enabled).length,
      },
      clients: registered.map((client) => ({
        id: client.id,
        enabled: client.enabled,
        inflight: client.inflight.size,
        connectedAt: client.connectedAt,
        name: client.info?.name || '',
        version: client.info?.version || '',
        ephemeral: client.info?.ephemeral !== false,
      })),
      stats: {
        requestsTotal: stats.requestsTotal,
        requestsOk: stats.requestsOk,
        requestsError: stats.requestsError,
        activeRequests: jobs.size,
      },
    };
  }

  function openAiModel(model) {
    return {
      id: model.id,
      object: 'model',
      created: 1767225600,
      owned_by: 'google',
      permission: [],
      root: model.id,
      parent: null,
    };
  }

  async function handleRequest(req, res) {
    const method = req.method || 'GET';
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      writeError(res, 400, 'invalid_request', 'Invalid request URL.');
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      writeJson(res, 200, healthPayload());
      return;
    }

    if (method === 'GET' && pathname === '/') {
      writeJson(res, 200, {
        name: 'gemini-relay-bridge',
        version: VERSION,
        description:
          'Local OpenAI-compatible bridge for the Gemini Relay Chrome extension. It does not proxy upstream traffic itself; requests are executed by the connected extension.',
        authRequired: Boolean(config.apiKey),
        websocket: WS_PATH,
        endpoints: {
          models: 'GET /v1/models',
          chat: 'POST /v1/chat/completions',
          health: 'GET /health',
        },
      });
      return;
    }

    if (pathname.startsWith('/v1/')) {
      if (!isAuthorized(req)) {
        res.writeHead(401, {
          ...corsHeaders(),
          'Content-Type': 'application/json; charset=utf-8',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(
          JSON.stringify(
            errorBody(
              'Invalid or missing API key. Use the key printed by the bridge or shown in the extension popup.',
              'authentication_error',
              'invalid_api_key',
            ),
          ),
        );
        return;
      }

      if (method === 'GET' && pathname === '/v1/models') {
        writeJson(res, 200, {
          object: 'list',
          data: PUBLIC_MODELS.map(openAiModel),
        });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/v1/models/')) {
        const requested = decodeURIComponent(pathname.slice('/v1/models/'.length));
        const found = PUBLIC_MODELS.find((m) => m.id === requested);
        if (!found) {
          writeError(res, 404, 'model_not_found', `Model "${requested}" does not exist.`);
          return;
        }
        writeJson(res, 200, openAiModel(found));
        return;
      }

      if (method === 'POST' && pathname === '/v1/chat/completions') {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
        } catch (error) {
          const status = error.status || 400;
          writeError(res, status, error.code || 'invalid_json', error.message || 'Invalid JSON body.');
          return;
        }
        let validated;
        try {
          validated = validateChatRequest(body);
        } catch (error) {
          writeError(res, error.status || 400, error.code || 'invalid_request', error.message);
          return;
        }
        startChatJob(validated.payload, res, validated.stream, validated.includeUsage);
        return;
      }

      if (['/v1/chat/completions', '/v1/models'].includes(pathname)) {
        writeError(res, 405, 'method_not_allowed', `Method ${method} is not allowed for ${pathname}.`);
        return;
      }
    }

    writeError(res, 404, 'not_found', `No route for ${method} ${pathname}.`);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      const status = error instanceof BridgeError ? error.status : 500;
      const code = error instanceof BridgeError ? error.code : 'internal_error';
      const message = error?.message || 'Unexpected bridge error.';
      if (!res.headersSent) {
        writeError(res, status, code, message);
      } else {
        try {
          if (!res.writableEnded) {
            if (res.getHeader('content-type')?.toString().includes('text/event-stream')) {
              writeSSE(res, errorBody(message, 'server_error', code));
              res.write('data: [DONE]\n\n');
            }
            res.end();
          }
        } catch {
          // ignore
        }
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  server.on('connection', (socket) => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname !== WS_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (origin) {
      const allowedOrigin =
        /^(chrome-extension|moz-extension|safari-web-extension):\/\//i.test(origin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
      if (!allowedOrigin) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    const version = req.headers['sec-websocket-version'];
    if (upgrade !== 'websocket' || typeof key !== 'string' || version !== '13') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        '\r\n',
    );

    const conn = new WSConnection(socket, { maxPayload: config.maxWsPayloadBytes });
    const client = {
      id: null,
      registered: false,
      conn,
      info: {},
      enabled: true,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      alive: true,
      inflight: new Set(),
      helloTimer: null,
    };

    conn.onmessage = (text) => handleClientMessage(client, text);
    conn.onclose = () => handleClientClose(client);
    conn.onping = () => {
      client.alive = true;
    };
    conn.onpong = () => {
      client.alive = true;
    };

    client.helloTimer = setTimeout(() => {
      if (!client.registered) conn.close(4001, 'Hello timeout');
    }, config.wsHelloTimeoutMs);
    if (client.helloTimer.unref) client.helloTimer.unref();

    if (head && head.length) conn.feed(head);
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of clients.values()) {
      if (client.conn.closed) continue;
      if (client.alive === false) {
        client.conn.close(4002, 'Heartbeat timeout');
        continue;
      }
      client.alive = false;
      client.conn.ping();
    }
  }, config.heartbeatIntervalMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();

  async function listen(port = config.port, host = config.host) {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    const address = server.address();
    if (address && typeof address === 'object') config.port = address.port;
    return address;
  }

  async function close() {
    clearInterval(heartbeatTimer);
    for (const job of [...jobs.values()]) {
      clearJobTimer(job);
      job.finished = true;
      if (!job.res.writableEnded && !job.res.destroyed) {
        try {
          job.res.end();
        } catch {
          // ignore
        }
      }
      jobs.delete(job.id);
    }
    stats.activeRequests = 0;
    for (const client of [...clients.values()]) {
      try {
        client.conn.close(1001, 'Bridge shutting down');
      } catch {
        // ignore
      }
    }
    clients.clear();
    await new Promise((resolve) => {
      for (const socket of connections) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      server.close(() => resolve());
      // server.close waits for sockets; they are destroyed above.
      setTimeout(resolve, 500).unref?.();
    });
  }

  return {
    server,
    config,
    stats,
    clients,
    jobs,
    listen,
    close,
    address: () => server.address(),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--no-auth') {
      options.allowNoAuth = true;
    } else if (arg === '--port' || arg === '-p') {
      options.port = argv[++i];
    } else if (arg.startsWith('--port=')) {
      options.port = arg.slice('--port='.length);
    } else if (arg === '--host') {
      options.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      options.host = arg.slice('--host='.length);
    } else if (arg === '--api-key') {
      options.apiKey = argv[++i];
    } else if (arg.startsWith('--api-key=')) {
      options.apiKey = arg.slice('--api-key='.length);
    } else if (arg === '--key-file') {
      options.keyFile = argv[++i];
    } else if (arg.startsWith('--key-file=')) {
      options.keyFile = arg.slice('--key-file='.length);
    } else if (arg === '--quiet' || arg === '-q') {
      options.quiet = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`Gemini Relay Bridge v${VERSION}

Usage: node bridge/server.js [options]

Options:
  -p, --port <port>       Port to listen on (default: 8000, env BRIDGE_PORT)
      --host <host>       Bind address (default: 127.0.0.1, env BRIDGE_HOST)
      --api-key <key>     Require this Bearer key (env BRIDGE_API_KEY)
      --key-file <path>   Where to persist the auto-generated key (default: bridge/.bridge-key)
      --no-auth           Disable Bearer key validation (localhost only!)
  -q, --quiet             Suppress connection/request logs
  -h, --help              Show this help

Endpoints:
  POST /v1/chat/completions
  GET  /v1/models
  GET  /health
  WS   ${WS_PATH}`);
}

async function main() {
  let cliOptions;
  try {
    cliOptions = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (cliOptions.help) {
    printHelp();
    return;
  }

  let bridge;
  try {
    bridge = createBridgeServer(cliOptions);
  } catch (error) {
    console.error(`Failed to start bridge: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    await bridge.listen();
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.error(
        `Port ${bridge.config.port} is already in use. Stop the other process or start with --port <other-port>.`,
      );
    } else {
      console.error(`Failed to listen: ${error.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const port = bridge.config.port;
  const hostLabel = ['127.0.0.1', '0.0.0.0', '::1', '::'].includes(bridge.config.host)
    ? 'localhost'
    : bridge.config.host;

  if (!bridge.config.quiet) {
    const line = '─'.repeat(58);
    console.log(`\n  Gemini Relay Bridge v${VERSION}\n  ${line}`);
    console.log(`  OpenAI base URL   http://${hostLabel}:${port}/v1`);
    console.log(`  Extension socket  ws://${hostLabel}:${port}${WS_PATH}`);
    console.log(`  Health check      http://${hostLabel}:${port}/health`);
    console.log(
      `  API key           ${bridge.config.apiKey || '(auth disabled with --no-auth)'}`,
    );
    console.log(`  ${line}`);
    console.log('  Load Chrome extension from ./extension (chrome://extensions → Load unpacked).');
    console.log('  The key is sent to the extension automatically over localhost WebSocket.');
    console.log('  Keep this terminal running. Press Ctrl+C to stop.\n');
  }

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    if (!bridge.config.quiet) console.log(`\n[bridge] ${signal} received, shutting down…`);
    await bridge.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMain =
  process.argv[1] &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
    } catch {
      return path.resolve(process.argv[1]) === __filename;
    }
  })();

if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export { WSConnection, encodeFrame, readJsonBody };
