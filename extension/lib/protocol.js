// Low-level helpers for Gemini's web protocol: token extraction, length
// prefixed JSON frame parsing, candidate parsing and cumulative-text deltas.

import { GEMINI_ERROR_CODES } from './constants.js';

export class GeminiRelayError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, code?: string, type?: string, retryable?: boolean, retryableAuth?: boolean}} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'GeminiRelayError';
    this.status = options.status ?? 500;
    this.code = options.code ?? 'gemini_relay_error';
    this.type = options.type ?? 'server_error';
    this.retryable = options.retryable ?? false;
    this.retryableAuth = options.retryableAuth ?? false;
  }
}

export function toRelayError(error) {
  if (error instanceof GeminiRelayError) return error;
  if (error && error.name === 'AbortError') {
    return new GeminiRelayError('Request was cancelled.', {
      status: 499,
      code: 'request_cancelled',
      type: 'invalid_request_error',
    });
  }
  const message =
    error && typeof error.message === 'string' && error.message
      ? error.message
      : 'Unexpected error in Gemini Relay.';
  return new GeminiRelayError(message, {
    status: 500,
    code: 'internal_error',
    type: 'server_error',
  });
}

export function randomId(prefix = '', byteLength = 12) {
  const bytes = new Uint8Array(byteLength);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return `${prefix}${out}`;
}

/** Safe nested lookup for JSPB arrays/objects. */
export function getNested(value, path, fallback = undefined) {
  let current = value;
  for (const key of path) {
    if (current == null) return fallback;
    if (Array.isArray(current) && typeof key === 'number') {
      if (key < 0 || key >= current.length) return fallback;
      current = current[key];
    } else if (typeof current === 'object' && key in current) {
      current = current[key];
    } else {
      return fallback;
    }
  }
  return current === undefined || current === null ? fallback : current;
}

// ---------------------------------------------------------------------------
// Token extraction
// ---------------------------------------------------------------------------

function matchStringProperty(text, key) {
  // Matches "SNlM0e":"value", SNlM0e:"value" and escaped variants.
  const patterns = [
    new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`),
    new RegExp(`\\b${key}\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`),
    new RegExp(`\\\\"${key}\\\\"\\s*:\\s*\\\\"((?:[^"\\\\]|\\\\.)*?)\\\\"`),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const raw = m[1];
    try {
      return JSON.parse(`"${raw.replace(/\\"/g, '\\"')}"`);
    } catch {
      // The escaped variant can contain unescaped quotes after unescaping.
      try {
        return JSON.parse(`"${raw.replace(/\\\\"/g, '\\"').replace(/"/g, '\\"')}"`);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

/**
 * Extract the dynamic session tokens from Gemini HTML or page context text.
 * @returns {{accessToken: string|null, buildLabel: string|null, sessionId: string|null, language: string|null, pushId: string|null}}
 */
export function extractTokens(text) {
  const source = typeof text === 'string' ? text : '';
  return {
    accessToken: matchStringProperty(source, 'SNlM0e'),
    buildLabel: matchStringProperty(source, 'cfb2h'),
    sessionId: matchStringProperty(source, 'FdrFJe'),
    language: matchStringProperty(source, 'TuX5cc'),
    pushId: matchStringProperty(source, 'qKIAYe'),
  };
}

/** Extract the Google account path prefix (`/u/1`) from a Gemini page URL. */
export function accountPrefixFromUrl(url) {
  try {
    const match = /\/u\/(\d+)(?:\/|$)/.exec(new URL(String(url || '')).pathname);
    if (!match) return '';
    return match[1] === '0' ? '' : `/u/${match[1]}`;
  } catch {
    return '';
  }
}

export function mergeTokens(base, update) {
  const out = { ...(base || {}) };
  if (update && typeof update === 'object') {
    for (const key of ['accessToken', 'buildLabel', 'sessionId', 'language', 'pushId', 'accountPrefix']) {
      if (key === 'accountPrefix') {
        if (typeof update.accountPrefix === 'string' && /^(?:\/u\/\d+)?$/.test(update.accountPrefix)) {
          out.accountPrefix = update.accountPrefix;
        }
      } else if (typeof update[key] === 'string' && update[key]) {
        out[key] = update[key];
      }
    }
  }
  return out;
}

export function hasUsefulTokens(tokens) {
  return Boolean(tokens && (tokens.accessToken || tokens.buildLabel || tokens.sessionId));
}

// ---------------------------------------------------------------------------
// Length-prefixed streaming frame parser
// ---------------------------------------------------------------------------

/**
 * Parses Google's anti-XSSI + length-prefixed JSON stream incrementally.
 *
 * Google's length markers are computed in UTF-16 code units (JavaScript's
 * native string length), but their exact value drifts by a couple of code
 * units between batchexecute and StreamGenerate responses (some markers count
 * trailing newlines). Instead of trusting the marker for slicing, we read it
 * as a framing hint and locate the end of the balanced JSON value, scanning
 * incrementally so unfinished frames are never rescanned after every chunk.
 */
export class FrameParser {
  constructor() {
    this.buffer = '';
    this.prefixChecked = false;
    this.expected = null;
    this.markerLength = 0;
    this.scanPos = 0;
    this.scanDepth = 0;
    this.scanStarted = false;
    this.scanInString = false;
    this.scanEscaped = false;
  }

  _resetFrame() {
    this.expected = null;
    this.markerLength = 0;
    this.scanPos = 0;
    this.scanDepth = 0;
    this.scanStarted = false;
    this.scanInString = false;
    this.scanEscaped = false;
  }

  feed(chunk) {
    if (chunk) this.buffer += chunk;
    if (!this.prefixChecked) {
      const prefix = ")]}'";
      if (this.buffer.length < prefix.length && prefix.startsWith(this.buffer)) return [];
      if (this.buffer.startsWith(prefix)) this.buffer = this.buffer.slice(prefix.length);
      this.prefixChecked = true;
    }

    const frames = [];
    while (true) {
      if (this.expected === null) {
        this.buffer = this.buffer.replace(/^\s+/, '');
        if (!this.buffer) break;
        const match = /^(\d+)\r?\n/.exec(this.buffer);
        if (!match) break;
        this.expected = Number.parseInt(match[1], 10);
        this.markerLength = match[0].length;
        if (!Number.isFinite(this.expected) || this.expected < 0) {
          this.buffer = this.buffer.slice(this.markerLength);
          this._resetFrame();
          continue;
        }
        this.scanPos = this.markerLength;
        this.scanDepth = 0;
        this.scanStarted = false;
        this.scanInString = false;
        this.scanEscaped = false;
      }

      const end = this._findJsonEnd();
      if (end === -2) {
        // Unexpected non-JSON payload: fall back to the declared length once
        // enough data is buffered, then skip it.
        if (this.buffer.length < this.markerLength + this.expected) break;
        const payload = this.buffer
          .slice(this.markerLength, this.markerLength + this.expected)
          .trim();
        this.buffer = this.buffer.slice(this.markerLength + this.expected);
        this._resetFrame();
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload);
          if (Array.isArray(parsed)) frames.push(...parsed);
          else frames.push(parsed);
        } catch {
          // skip malformed frame
        }
        continue;
      }
      if (end === -1) break;

      const payload = this.buffer.slice(this.markerLength, end);
      this.buffer = this.buffer.slice(end);
      this._resetFrame();

      if (!payload.trim()) continue;
      try {
        const parsed = JSON.parse(payload);
        if (Array.isArray(parsed)) frames.push(...parsed);
        else frames.push(parsed);
      } catch {
        // Malformed frame: skip it rather than poison the rest of the stream.
      }
    }
    return frames;
  }

  /**
   * Scan from the current position for the closing bracket of the JSON value
   * starting at `scanPos`. Returns the exclusive end index, -1 when more data
   * is needed, or -2 when the payload does not start with a JSON container.
   */
  _findJsonEnd() {
    const buf = this.buffer;
    if (!this.scanStarted) {
      if (this.scanPos >= buf.length) return -1;
      const first = buf[this.scanPos];
      if (first !== '[' && first !== '{') return -2;
      this.scanStarted = true;
      this.scanDepth = 0;
      this.scanInString = false;
      this.scanEscaped = false;
    }

    for (let i = this.scanPos; i < buf.length; i += 1) {
      const ch = buf[i];
      if (this.scanInString) {
        if (this.scanEscaped) this.scanEscaped = false;
        else if (ch === '\\') this.scanEscaped = true;
        else if (ch === '"') this.scanInString = false;
        continue;
      }
      if (ch === '"') {
        this.scanInString = true;
      } else if (ch === '[' || ch === '{') {
        this.scanDepth += 1;
      } else if (ch === ']' || ch === '}') {
        this.scanDepth -= 1;
        if (this.scanDepth === 0) {
          this.scanPos = i + 1;
          return i + 1;
        }
      }
    }
    this.scanPos = buf.length;
    return -1;
  }

  flush() {
    const frames = this.feed('');
    const rest = this.buffer.trim();
    if (!rest) return frames;

    // Fallback for servers/proxies that stripped the length prefixes and
    // returned a plain JSON document or newline-delimited JSON.
    try {
      const parsed = JSON.parse(rest);
      this.buffer = '';
      if (Array.isArray(parsed)) {
        // A plain JSON array may be either one enveloped frame or a list of
        // envelopes. Detect the common Google envelope shape.
        if (parsed.length && Array.isArray(parsed[0]) && parsed[0][0] === 'wrb.fr') {
          frames.push(...parsed);
        } else {
          frames.push(parsed);
        }
      } else {
        frames.push(parsed);
      }
      return frames;
    } catch {
      // Try nested arrays (batchexecute sometimes wraps frames in another list).
      const nested = rest.match(/\[\["wrb\.fr"[\s\S]*\]\]/);
      if (nested) {
        try {
          const parsed = JSON.parse(nested[0]);
          if (Array.isArray(parsed)) frames.push(...parsed);
          this.buffer = '';
          return frames;
        } catch {
          // ignore
        }
      }
    }

    const lines = rest.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !/^[[{]/.test(trimmed)) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          if (parsed.length && Array.isArray(parsed[0]) && parsed[0][0] === 'wrb.fr') {
            frames.push(...parsed);
          } else {
            frames.push(parsed);
          }
        } else {
          frames.push(parsed);
        }
      } catch {
        // not a JSON line
      }
    }
    return frames;
  }
}

/** Parse a complete (possibly streaming-format) RPC response body. */
export function parseRpcBody(text) {
  const parser = new FrameParser();
  const frames = parser.feed(typeof text === 'string' ? text : '');
  frames.push(...parser.flush());
  return frames;
}

// ---------------------------------------------------------------------------
// Candidate text / reasoning parsing
// ---------------------------------------------------------------------------

const ARTIFACTS_RE = /https?:\/\/googleusercontent\.com\/(?:\w+\/)+\d+\n*/g;
const CARD_CONTENT_RE = /^https?:\/\/googleusercontent\.com\/card_content\/\d+/;
const FLICKER_ESC_RE = /\\+[`*_~].*$/;

export function stripArtifacts(text) {
  return (text || '').replace(ARTIFACTS_RE, '');
}

/** Remove trailing transient escapes Gemini uses while a code block is forming. */
export function cleanText(text, isFinal) {
  let s = text || '';
  if (isFinal) return s;
  if (s.endsWith('\n```')) s = s.slice(0, -4);
  s = s.replace(FLICKER_ESC_RE, '');
  return s;
}

function commonPrefixLength(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function findRejoinPoint(next, sent) {
  // Cumulative chunks occasionally rewrite the last few characters (for
  // example escaping drift at a code-fence boundary). Find the longest suffix
  // of what was already sent that still exists in the new cumulative text and
  // continue from there, so text is never duplicated.
  const tail = sent.slice(-600);
  for (let len = tail.length; len >= Math.min(4, tail.length); len -= 1) {
    const candidate = tail.slice(-len);
    const idx = next.lastIndexOf(candidate);
    if (idx !== -1) {
      const end = idx + candidate.length;
      if (end <= next.length && end >= next.length - 5000) return end;
    }
  }
  if (tail.length) {
    const ch = tail.slice(-1);
    const idx = next.lastIndexOf(ch);
    if (idx !== -1) return idx + 1;
  }
  return -1;
}

/**
 * Turns cumulative Gemini snapshots into append-only deltas while preserving
 * whitespace and code indentation.
 */
export class DeltaTracker {
  constructor() {
    this.sent = '';
  }

  update(raw, isFinal = false) {
    const next = cleanText(raw || '', isFinal);
    if (!next) return { delta: '', full: this.sent };

    if (next.startsWith(this.sent)) {
      const delta = next.slice(this.sent.length);
      this.sent = next;
      return { delta, full: next };
    }

    // Transient shrink/flicker: wait for the next snapshot instead of
    // retracting text that was already shown to the client.
    if (this.sent.startsWith(next)) {
      return { delta: '', full: this.sent };
    }

    const rejoin = findRejoinPoint(next, this.sent);
    if (rejoin !== -1) {
      const delta = next.slice(rejoin);
      this.sent = next;
      return { delta, full: next };
    }

    // Divergence in the middle without a usable rejoin point. Only emit truly
    // new trailing characters to avoid duplication.
    if (next.length > this.sent.length) {
      const delta = next.slice(this.sent.length);
      this.sent = next;
      return { delta, full: next };
    }

    return { delta: '', full: this.sent };
  }
}

function firstNonEmptyString(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstNonEmptyString(item);
      if (found) return found;
    }
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) {
      const found = firstNonEmptyString(item);
      if (found) return found;
    }
  }
  return '';
}

/**
 * Gemini has used both shapes for thinking blocks:
 *   candidate[37][0][0] = "thought text"                 (classic)
 *   candidate[37][0][0] = ["thought text"] / nested form (2026 web client)
 */
export function extractThoughts(candidate) {
  const primary = getNested(candidate, [37, 0, 0], null);
  if (typeof primary === 'string') return primary;
  if (Array.isArray(primary)) {
    const direct = primary.filter((item) => typeof item === 'string').join('');
    if (direct) return direct;
    const nested = firstNonEmptyString(primary);
    if (nested) return nested;
  }
  const fallback = getNested(candidate, [37], null);
  if (typeof fallback === 'string') return fallback;
  if (Array.isArray(fallback)) {
    const direct = fallback.filter((item) => typeof item === 'string').join('');
    if (direct) return direct;
    return firstNonEmptyString(fallback);
  }
  return '';
}

function normalizeCandidate(candidate) {
  let text = getNested(candidate, [1, 0], '');
  if (typeof text !== 'string') text = '';
  if (CARD_CONTENT_RE.test(text)) {
    text = getNested(candidate, [22, 0], text) || text;
  }
  text = stripArtifacts(text);
  const thoughts = extractThoughts(candidate);
  const indicator = getNested(candidate, [8, 0], null);
  return {
    rcid: getNested(candidate, [0], '') || '',
    text,
    thoughts,
    indicator,
  };
}

/**
 * Decode one StreamGenerate envelope into its inner candidate payload.
 * @returns {{errorCode: number|null, inner: any|null, innerRaw: string|null, status: any}}
 */
export function parseStreamEnvelope(envelope) {
  const errorCode = getNested(envelope, [5, 2, 0, 1, 0], null);
  const innerRaw = getNested(envelope, [2], null);
  let inner = null;
  if (typeof innerRaw === 'string' && innerRaw) {
    try {
      inner = JSON.parse(innerRaw);
    } catch {
      inner = null;
    }
  } else if (Array.isArray(innerRaw)) {
    inner = innerRaw;
  }
  return {
    errorCode: typeof errorCode === 'number' ? errorCode : null,
    inner,
    innerRaw: typeof innerRaw === 'string' ? innerRaw : null,
    status: getNested(envelope, [5], null),
  };
}

/**
 * Process a batch of envelopes and return the primary candidate update.
 * Returns null when no candidate data is present.
 */
export function extractCandidateUpdate(envelopes) {
  let update = null;
  for (const envelope of envelopes) {
    if (!envelope || typeof envelope !== 'object') continue;
    const { errorCode, inner } = parseStreamEnvelope(envelope);
    if (errorCode) {
      const mapped = GEMINI_ERROR_CODES[errorCode] || {
        status: 502,
        code: 'gemini_error',
        type: 'server_error',
        message: `Gemini returned an unknown API error code (${errorCode}).`,
        retryable: false,
      };
      throw new GeminiRelayError(mapped.message, {
        status: mapped.status,
        code: mapped.code,
        type: mapped.type,
        retryable: mapped.retryable,
        retryableAuth: mapped.status === 401,
      });
    }
    if (!Array.isArray(inner)) continue;

    const cid = getNested(inner, [1, 0], null);
    const rid = getNested(inner, [1, 1], null);
    const candidates = getNested(inner, [4], null);
    if (!Array.isArray(candidates) || candidates.length === 0) {
      if (update === null && (cid || rid)) update = { cid, rid, candidate: null };
      continue;
    }
    const primary = candidates.find((c) => Array.isArray(c) && getNested(c, [1, 0]) !== undefined) || candidates[0];
    if (!Array.isArray(primary)) continue;
    const candidate = normalizeCandidate(primary);
    update = {
      cid: cid || update?.cid || null,
      rid: rid || update?.rid || null,
      candidate,
      candidateCount: candidates.length,
    };
  }
  return update;
}

/** Best-effort extraction of assistant text from a raw stream body (debug/tests). */
export function parseRawStreamText(raw) {
  const frames = parseRpcBody(raw);
  let best = '';
  for (const frame of frames) {
    if (!Array.isArray(frame)) continue;
    try {
      const { inner } = parseStreamEnvelope(frame);
      const candidates = getNested(inner, [4], null);
      if (!Array.isArray(candidates)) continue;
      for (const c of candidates) {
        const text = getNested(c, [1, 0], '');
        if (typeof text === 'string' && text.length > best.length) best = text;
      }
    } catch {
      // skip
    }
  }
  return best;
}

export function mapHttpStatusToError(status, bodySnippet = '') {
  const clean = (bodySnippet || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (status === 401 || status === 403) {
    return new GeminiRelayError(
      'Gemini rejected the session (HTTP ' +
        status +
        '). Open gemini.google.com and sign in again.' +
        (clean ? ` Details: ${clean}` : ''),
      {
        status: 401,
        code: 'gemini_auth_expired',
        type: 'authentication_error',
        retryableAuth: true,
        retryable: true,
      },
    );
  }
  if (status === 429) {
    return new GeminiRelayError('Gemini rate limit reached (HTTP 429). Please retry shortly.', {
      status: 429,
      code: 'gemini_rate_limited',
      type: 'rate_limit_error',
      retryable: true,
    });
  }
  if (status === 400) {
    return new GeminiRelayError(
      'Gemini rejected the request (HTTP 400).' + (clean ? ` Details: ${clean}` : ''),
      {
        status: 400,
        code: 'gemini_bad_request',
        type: 'invalid_request_error',
      },
    );
  }
  return new GeminiRelayError(
    `Gemini request failed (HTTP ${status}).` + (clean ? ` Details: ${clean}` : ''),
    {
      status: status >= 500 ? 502 : status,
      code: 'gemini_http_error',
      type: 'server_error',
      retryable: status >= 500,
    },
  );
}
