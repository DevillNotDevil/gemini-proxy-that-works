// Gemini web client primitives: request construction, streaming generation,
// live model discovery and image upload. All calls run inside the extension's
// service worker, so they use Chrome's authenticated session and network stack.

import {
  GEMINI,
  GEMINI_ERROR_CODES,
} from './constants.js';
import {
  buildBatchModelHeader,
  buildModelHeaders,
  parseDiscoveryFromFrames,
} from './models.js';
import {
  DeltaTracker,
  FrameParser,
  GeminiRelayError,
  extractCandidateUpdate,
  mapHttpStatusToError,
  parseRpcBody,
  randomId,
} from './protocol.js';

let requestCounter = Math.floor(Math.random() * 90_000) + 10_000;

export function nextRequestId() {
  const value = requestCounter;
  requestCounter += 100_000;
  return value;
}

function geminiOriginHeaders() {
  return {
    Origin: GEMINI.ORIGIN,
    Referer: `${GEMINI.ORIGIN}/`,
  };
}

/**
 * Gemini account-scoped endpoint URL. Multi-account profiles access the second
 * account through `/u/1/...`; posting `/u/1` tokens to the root endpoint makes
 * Google answer HTTP 400. `tokens.accountPrefix` carries that path prefix.
 */
function geminiAccountUrl(tokens, path) {
  const prefix = typeof tokens?.accountPrefix === 'string' && /^\/u\/\d+$/.test(tokens.accountPrefix)
    ? tokens.accountPrefix
    : '';
  return `${GEMINI.ORIGIN}${prefix}${path}`;
}

function retryableAuthError(message) {
  return new GeminiRelayError(message, {
    status: 401,
    code: 'gemini_auth_expired',
    type: 'authentication_error',
    retryableAuth: true,
    retryable: true,
  });
}

function mapErrorCode(code) {
  const mapped = GEMINI_ERROR_CODES[code] || {
    status: 502,
    code: 'gemini_error',
    type: 'server_error',
    message: `Gemini returned an unknown API error code (${code}).`,
    retryable: false,
  };
  return new GeminiRelayError(mapped.message, {
    status: mapped.status,
    code: mapped.code,
    type: mapped.type,
    retryable: mapped.retryable,
    retryableAuth: mapped.status === 401,
  });
}

function clipSnippet(text, length = 300) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, length);
}

// Gemini sometimes answers with HTTP 200 and this fixed "failure" text instead
// of an error frame. It is a transient Google-side failure, not an answer.
export const CANNED_FAILURE_TEXTS = Object.freeze([
  'Sorry, something went wrong. Please try your request again.',
  'Something went wrong. Please try again.',
  'Something went wrong.',
  'I encountered an error doing what you asked. Could you try again?',
  'I seem to be encountering an error. Can I try something else for you?',
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  "Normally I can help with things like this, but I don't seem to have access to that content. You can try again or ask me for something else.",
  '请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。',
  '身为一个语言模型，我没办法提供这方面的帮助。',
  '我只会生成文本，你提出的问题超出了我的程序逻辑范畴。',
  '我只是一个语言模型，理解不了这个问题，因此没法帮上忙。',
  '我是一个语言模型，这超出了我的设计用途。',
  '我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。',
  '我是一个文本 AI，这超出了我的能力范围。',
  '我无法提供这方面的帮助，因为我只是一个语言模型。',
  '我只是一个文本 AI，在这方面没法帮到你。',
  '由于程序代码的局限，我没法办到。',
  '我只是一个语言模型，无法提供这方面的帮助。',
  '我只是文字型 AI，這件事無法幫忙。',
  '我只是個語言模型，無法了解此內容，所以無法幫助你。',
  '我是語言模型，這件事恐怕幫不上忙。',
  '我幫不上忙，因為我只是個語言模型。',
  '我只是個語言模型，沒有必要的相關資訊或能力，所以幫不上忙。',
]);

const FAILURE_SET = new Set(CANNED_FAILURE_TEXTS);

export function isCannedFailure(text) {
  return FAILURE_SET.has(String(text || '').trim());
}

/**
 * Holds text while it could still become a canned failure string. Normal
 * replies diverge from the known prefixes within the first few characters and
 * therefore stream without meaningful delay; a full canned failure is
 * suppressed so the request can be retried cleanly.
 */
export class FailureGuard {
  constructor() {
    this.pending = '';
    this.passthrough = false;
    this.failedPrefix = '';
  }

  push(delta) {
    if (!delta) return '';
    if (this.passthrough) return delta;
    this.pending += delta;
    const trimmed = this.pending.trimStart();
    if (!trimmed) return '';
    // Gemini sometimes emits a canned failure sentence and then keeps
    // generating prose (for example "I'm having a hard time... You're right,
    // I didn't apply them because I don't have tools..."). Treat a response
    // that *starts* with a canned failure as a failure even if text follows,
    // so it is retried instead of leaking the glitch to the user.
    const leadingFailure = CANNED_FAILURE_TEXTS.find(
      (failure) => failure.length >= 35 && trimmed.startsWith(failure),
    );
    if (leadingFailure) {
      this.failedPrefix = leadingFailure;
      return '';
    }
    if (CANNED_FAILURE_TEXTS.some((failure) => failure.startsWith(trimmed))) return '';
    this.passthrough = true;
    const out = this.pending;
    this.pending = '';
    return out;
  }

  finish() {
    if (this.failedPrefix) {
      const failedText = this.failedPrefix;
      this.pending = '';
      return { text: '', failed: true, failedText };
    }
    if (!this.passthrough) {
      const trimmed = this.pending.trim();
      if (FAILURE_SET.has(trimmed)) {
        const failedText = trimmed;
        this.pending = '';
        return { text: '', failed: true, failedText };
      }
    }
    const out = this.pending;
    this.pending = '';
    return { text: out, failed: false, failedText: '' };
  }
}

function cannedFailureError(text) {
  return new GeminiRelayError(
    `Gemini returned its canned failure reply instead of an answer: "${text}". This is usually a transient Google-side issue; retrying often helps.`,
    {
      status: 502,
      code: 'gemini_failed',
      type: 'server_error',
      retryable: true,
    },
  );
}

// ---------------------------------------------------------------------------
// Image upload
// ---------------------------------------------------------------------------

const MIME_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
};

function bytesFromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Decode a data: URL into a Blob + filename. */
export function decodeImageDataUrl(url, index = 0) {
  if (typeof url !== 'string') {
    throw new GeminiRelayError('image_url must be a data URI string or HTTP(S) URL.', {
      status: 400,
      code: 'invalid_image',
      type: 'invalid_request_error',
    });
  }
  const match = /^data:([^;,]+)?((?:;[^,]*)*),(.*)$/s.exec(url);
  if (!match) {
    throw new GeminiRelayError(
      'Only base64 data: URIs are supported for inline images (or CORS-accessible HTTP URLs).',
      { status: 400, code: 'invalid_image', type: 'invalid_request_error' },
    );
  }
  const mime = (match[1] || 'image/png').toLowerCase();
  if (!mime.startsWith('image/')) {
    throw new GeminiRelayError(`Unsupported image MIME type: ${mime}`, {
      status: 400,
      code: 'invalid_image',
      type: 'invalid_request_error',
    });
  }
  if (!/;base64/i.test(match[2])) {
    throw new GeminiRelayError('Inline images must be base64 encoded.', {
      status: 400,
      code: 'invalid_image',
      type: 'invalid_request_error',
    });
  }
  let bytes;
  try {
    bytes = bytesFromBase64(match[3].replace(/\s+/g, ''));
  } catch {
    throw new GeminiRelayError('Image data URI contains invalid base64.', {
      status: 400,
      code: 'invalid_image',
      type: 'invalid_request_error',
    });
  }
  if (!bytes.length) {
    throw new GeminiRelayError('Image data URI is empty.', {
      status: 400,
      code: 'invalid_image',
      type: 'invalid_request_error',
    });
  }
  const ext = MIME_EXTENSIONS[mime] || 'png';
  return {
    blob: new Blob([bytes], { type: mime }),
    mime,
    filename: `image_${index + 1}.${ext}`,
  };
}

/** Resolve an image_url from the request into an uploadable Blob. */
export async function resolveImage(url, index, signal) {
  if (typeof url !== 'string' || !url) {
    throw new GeminiRelayError('Image URL is empty.', {
      status: 400,
      code: 'invalid_image',
      type: 'invalid_request_error',
    });
  }
  if (url.startsWith('data:')) return decodeImageDataUrl(url, index);

  if (/^https?:\/\//i.test(url)) {
    // Remote images only work when the host permits cross-origin fetch from
    // an extension service worker. Otherwise the caller should send a data URI.
    let response;
    try {
      response = await fetch(url, { credentials: 'omit', signal });
    } catch {
      throw new GeminiRelayError(
        'Could not fetch remote image URL. Use a base64 data: URI instead.',
        { status: 400, code: 'image_fetch_failed', type: 'invalid_request_error' },
      );
    }
    if (!response.ok) {
      throw new GeminiRelayError(`Remote image URL returned HTTP ${response.status}.`, {
        status: 400,
        code: 'image_fetch_failed',
        type: 'invalid_request_error',
      });
    }
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) {
      throw new GeminiRelayError('Remote URL did not return an image.', {
        status: 400,
        code: 'invalid_image',
        type: 'invalid_request_error',
      });
    }
    const mime = blob.type.split(';')[0].toLowerCase();
    return {
      blob,
      mime,
      filename: `image_${index + 1}.${MIME_EXTENSIONS[mime] || 'png'}`,
    };
  }

  throw new GeminiRelayError('Unsupported image URL. Use a data: URI.', {
    status: 400,
    code: 'invalid_image',
    type: 'invalid_request_error',
  });
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * Upload an image to Google's content-push endpoint and return its file id.
 */
export async function uploadImageBlob({ blob, mime, filename, tokens, signal }) {
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new GeminiRelayError('Each image must be 5 MB or smaller.', {
      status: 413,
      code: 'image_too_large',
      type: 'invalid_request_error',
    });
  }
  const form = new FormData();
  form.append('file', new Blob([blob], { type: mime || blob.type }), filename);

  const accountMatch = /^\/u\/(\d+)$/.exec(tokens?.accountPrefix || '');
  const uploadEndpoint = accountMatch ? `${GEMINI.UPLOAD}?authuser=${accountMatch[1]}` : GEMINI.UPLOAD;
  let response;
  try {
    response = await fetch(uploadEndpoint, {
      method: 'POST',
      headers: {
        ...geminiOriginHeaders(),
        'X-Tenant-Id': 'bard-storage',
        'Push-ID': tokens.pushId || GEMINI.DEFAULT_PUSH_ID,
      },
      body: form,
      credentials: 'omit',
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new GeminiRelayError(`Image upload failed: ${error?.message || 'network error'}`, {
      status: 502,
      code: 'image_upload_failed',
      type: 'server_error',
      retryable: true,
    });
  }
  if (!response.ok) {
    const body = clipSnippet(await response.text().catch(() => ''));
    throw new GeminiRelayError(
      `Image upload failed (HTTP ${response.status}).${body ? ` ${body}` : ''}`,
      {
        status: 502,
        code: 'image_upload_failed',
        type: 'server_error',
        retryable: response.status >= 500,
      },
    );
  }
  const uploadUrl = (await response.text()).trim();
  if (!uploadUrl || uploadUrl.length > 4096 || uploadUrl.startsWith('<')) {
    throw new GeminiRelayError('Image upload returned an unexpected response.', {
      status: 502,
      code: 'image_upload_failed',
      type: 'server_error',
    });
  }
  return uploadUrl;
}

// ---------------------------------------------------------------------------
// Generation request
// ---------------------------------------------------------------------------

/**
 * Build the StreamGenerate HTTP request for the current web client protocol.
 */
export function buildGenerateRequest({
  prompt,
  fileData = null,
  temporary = true,
  tokens,
  resolvedModel,
  uuid = crypto.randomUUID().toUpperCase(),
  clientSessionId = uuid,
}) {
  const language = tokens.language || GEMINI.DEFAULT_LANGUAGE;
  const hp = resolvedModel.headerParams;

  // Current Gemini web client layout (Gemini 4 Helium/Neon/Carbon era).
  // Current Gemini web client payload (captured 2026 web app). `inner[4]` is
  // a 32-hex client request id; `inner[49] = 0` selects the chosen model on
  // consumer and education accounts (a value of 40 makes education accounts
  // answer error 1061). `inner[30]` and `inner[22]` carry the extended client
  // capabilities; `inner[91]/[96]/[98]` are part of the same web schema.
  const inner = new Array(99).fill(null);
  inner[0] = [prompt, 0, null, fileData && fileData.length ? fileData : null, null, null, 0];
  inner[1] = [language];
  inner[2] = null;
  inner[3] = null;
  inner[4] = randomId('', 16);
  inner[6] = [0];
  inner[7] = 1;
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[0]];
  inner[18] = 0;
  inner[22] = [null, null, null, null, null, null, null, [1, null, null, null, 1]];
  inner[27] = 1;
  inner[30] = [4, 52, 27, 28, 48, 54, 16, 19, 12, 41];
  if (temporary) inner[45] = 1;
  inner[49] = 0;
  inner[53] = 0;
  inner[59] = uuid;
  inner[61] = [];
  inner[68] = 1;
  inner[79] = hp.mode ?? hp.modelNumber ?? 1;
  inner[80] = Number.isInteger(hp.think) ? hp.think : hp.extendedThinking ? 2 : 1;
  inner[91] = 1;
  inner[96] = 0;
  inner[98] = 1;

  if (hp.carbon) {
    // Carbon historically needed extra planning/attachment slots.
    inner[83] = 1;
    inner[96] = 1;
  }

  const params = new URLSearchParams({
    hl: language,
    _reqid: String(nextRequestId()),
    rt: 'c',
  });
  if (tokens.buildLabel) params.set('bl', tokens.buildLabel);
  if (tokens.sessionId) params.set('f.sid', tokens.sessionId);

  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
    ...geminiOriginHeaders(),
    'X-Same-Domain': '1',
    ...buildModelHeaders(hp, clientSessionId || uuid, uuid, {
      language,
      buildLabel: tokens.buildLabel || '',
    }),
  };

  const body = new URLSearchParams({
    at: tokens.accessToken || '',
    'f.req': JSON.stringify([null, JSON.stringify(inner)]),
  }).toString();

  return {
    url: `${geminiAccountUrl(
      tokens,
      '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate',
    )}?${params.toString()}`,
    headers,
    body,
    uuid,
  };
}

/**
 * Execute a StreamGenerate request and emit incremental reasoning/content
 * deltas through callbacks.
 */
export async function executeGeneration({
  prompt,
  fileData = null,
  temporary = true,
  tokens,
  resolvedModel,
  clientSessionId,
  signal,
  onOpen,
  onText,
  onReasoning,
}) {
  const request = buildGenerateRequest({
    prompt,
    fileData,
    temporary,
    tokens,
    resolvedModel,
    clientSessionId,
  });

  let response;
  try {
    response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      credentials: 'include',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new GeminiRelayError(
      `Could not reach Gemini: ${error?.message || 'network error'}. Check your connection.`,
      {
        status: 502,
        code: 'gemini_network_error',
        type: 'server_error',
        retryable: true,
      },
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const error = mapHttpStatusToError(response.status, body);
    // StreamGenerate answers HTTP 400 with an `er` frame when the access token
    // and cookie jar disagree (for example a multi-account profile where the
    // /app fallback was read from a different `/u/<n>` account than the
    // Gemini tab). Refresh tokens from the live tab and retry once.
    if (response.status === 400) error.retryableAuth = true;
    throw error;
  }

  // An expired web session can answer with HTTP 200 + a login page (or a
  // redirect away from StreamGenerate). Detect that before telling the bridge
  // the request is committed, so the service worker can refresh tokens and
  // retry cleanly.
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const finalUrl = response.url || '';
  const leftEndpoint = finalUrl && !finalUrl.includes('/_/BardChatUi/');
  if (contentType.includes('text/html') || leftEndpoint) {
    const body = await response.text().catch(() => '');
    const snippet = clipSnippet(body);
    throw retryableAuthError(
      `Gemini returned a sign-in or HTML page instead of a stream. Open gemini.google.com and sign in again.${
        snippet ? ` (${snippet.slice(0, 120)})` : ''
      }`,
    );
  }

  // Do not tell the bridge the request is committed yet. `onOpen` fires right
  // before the first visible delta, so an empty/canned-failure response can be
  // retried (or failed over) before any SSE bytes are sent to the API client.
  const parser = new FrameParser();
  const decoder = new TextDecoder('utf-8');
  const failureGuard = new FailureGuard();
  const state = {
    textTracker: new DeltaTracker(),
    thoughtTracker: new DeltaTracker(),
    lastTextRaw: '',
    lastThoughtRaw: '',
    gotCandidate: false,
    completed: false,
    opened: false,
    outputChars: 0,
    reasoningChars: 0,
    cid: null,
    rid: null,
  };

  const open = () => {
    if (state.opened) return;
    state.opened = true;
    if (typeof onOpen === 'function') onOpen();
  };

  const emitReasoning = (delta) => {
    if (!delta) return;
    open();
    state.reasoningChars += delta.length;
    if (typeof onReasoning === 'function') onReasoning(delta);
  };

  const emitContent = (text) => {
    if (!text) return;
    open();
    state.outputChars += text.length;
    if (typeof onText === 'function') onText(text);
  };

  const feedTextDelta = (delta) => {
    if (!delta) return;
    const out = failureGuard.push(delta);
    if (out) emitContent(out);
  };

  const processFrames = (frames) => {
    if (!frames.length) return;
    let update;
    try {
      update = extractCandidateUpdate(frames);
    } catch (error) {
      if (error instanceof GeminiRelayError) throw error;
      throw new GeminiRelayError(`Failed to parse Gemini response: ${error?.message || error}`, {
        status: 502,
        code: 'gemini_parse_error',
        type: 'server_error',
      });
    }
    if (!update) return;
    if (update.cid) state.cid = update.cid;
    if (update.rid) state.rid = update.rid;
    const candidate = update.candidate;
    if (!candidate) return;

    state.gotCandidate = true;
    const indicator = candidate.indicator;
    const isFinal = indicator === 2 || indicator === null || indicator === undefined;
    if (indicator === 2) state.completed = true;

    if (candidate.thoughts) {
      state.lastThoughtRaw = candidate.thoughts;
      const { delta } = state.thoughtTracker.update(candidate.thoughts, isFinal);
      if (delta) emitReasoning(delta);
    }

    if (candidate.text) {
      state.lastTextRaw = candidate.text;
      const { delta } = state.textTracker.update(candidate.text, isFinal);
      if (delta) feedTextDelta(delta);
    }
  };

  try {
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        processFrames(parser.feed(decoder.decode(value, { stream: true })));
      }
      processFrames(parser.feed(decoder.decode()));
      processFrames(parser.flush());
    } else {
      const raw = await response.text();
      processFrames(parser.feed(raw));
      processFrames(parser.flush());
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    if (error instanceof GeminiRelayError) throw error;
    throw new GeminiRelayError(
      `Gemini stream was interrupted: ${error?.message || 'connection error'}.`,
      {
        status: 502,
        code: 'gemini_stream_error',
        type: 'server_error',
        retryable: true,
      },
    );
  }

  // Finalize with the raw (uncleaned) snapshots so closing code fences arrive.
  if (state.lastThoughtRaw) {
    const { delta } = state.thoughtTracker.update(state.lastThoughtRaw, true);
    if (delta) emitReasoning(delta);
  }
  if (state.lastTextRaw) {
    const { delta } = state.textTracker.update(state.lastTextRaw, true);
    if (delta) feedTextDelta(delta);
  }

  const failureResult = failureGuard.finish();
  if (failureResult.failed) throw cannedFailureError(failureResult.failedText);
  if (failureResult.text) emitContent(failureResult.text);

  if (!state.gotCandidate) {
    throw retryableAuthError(
      'Gemini returned no response frames. The session may have expired or Google changed the web protocol.',
    );
  }
  if (state.outputChars === 0 && state.reasoningChars === 0) {
    throw new GeminiRelayError(
      'Gemini completed the request without producing any text. The session may be rate-limited or the model refused the prompt.',
      {
        status: 502,
        code: 'gemini_empty_response',
        type: 'server_error',
        retryable: true,
      },
    );
  }

  return {
    completed: state.completed,
    cid: state.cid,
    rid: state.rid,
    outputChars: state.outputChars,
    reasoningChars: state.reasoningChars,
  };
}

// ---------------------------------------------------------------------------
// Live model discovery (batchexecute otAQ7b)
// ---------------------------------------------------------------------------

export async function discoverModels(tokens, signal, clientSessionId = '') {
  const params = new URLSearchParams({
    rpcids: GEMINI.RPC_GET_USER_STATUS,
    hl: tokens.language || GEMINI.DEFAULT_LANGUAGE,
    _reqid: String(nextRequestId()),
    rt: 'c',
    'source-path': '/app',
  });
  if (tokens.buildLabel) params.set('bl', tokens.buildLabel);
  if (tokens.sessionId) params.set('f.sid', tokens.sessionId);

  const body = new URLSearchParams({
    at: tokens.accessToken || '',
    'f.req': JSON.stringify([[['otAQ7b', '[]', null, 'generic']]]),
  }).toString();

  let response;
  try {
    response = await fetch(
      `${geminiAccountUrl(tokens, '/_/BardChatUi/data/batchexecute')}?${params.toString()}`,
      {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        ...geminiOriginHeaders(),
        'X-Same-Domain': '1',
        'x-goog-ext-525001261-jspb': buildBatchModelHeader(clientSessionId || tokens.sessionId || ''),
        'x-goog-ext-73010989-jspb': '[0]',
      },
      body,
      credentials: 'include',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new GeminiRelayError(
      `Model discovery network error: ${error?.message || 'network error'}`,
      {
        status: 502,
        code: 'gemini_network_error',
        type: 'server_error',
        retryable: true,
      },
    );
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return { unauthenticated: true, rejectCode: response.status, statusCode: 1016, models: [] };
    }
    const text = await response.text().catch(() => '');
    throw new GeminiRelayError(
      `Model discovery failed with HTTP ${response.status}. ${clipSnippet(text)}`,
      {
        status: response.status >= 500 ? 502 : response.status,
        code: 'model_discovery_failed',
        type: 'server_error',
        retryable: response.status >= 500,
      },
    );
  }

  const text = await response.text();
  const frames = parseRpcBody(text);
  return parseDiscoveryFromFrames(frames);
}

export function newUuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID().toUpperCase();
  return randomId('', 16).toUpperCase();
}
