// Streaming filter that turns Gemini's text output into normal assistant text
// plus parsed <tool_call>{...}</tool_call> blocks, without ever leaking raw
// tool tags into content deltas.

import { GeminiRelayError, randomId } from './protocol.js';

export const TOOL_OPEN_TAG = '<tool_call>';
export const TOOL_CLOSE_TAG = '</tool_call>';

const MAX_TOOL_CALL_BYTES = 262_144;
const CONTENT_HOLDBACK = 24;

export class ToolCallParseError extends GeminiRelayError {
  constructor(message) {
    super(message, {
      status: 502,
      code: 'tool_call_parse_error',
      type: 'server_error',
    });
    this.name = 'ToolCallParseError';
  }
}

export function normalizeToolArguments(args) {
  let value = args;
  if (value === undefined || value === null || value === '') value = {};
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new ToolCallParseError('Tool call arguments were not valid JSON.');
    }
  }
  if (Array.isArray(value) || typeof value !== 'object' || value === null) {
    throw new ToolCallParseError('Tool call arguments must be a JSON object.');
  }
  return JSON.stringify(value);
}

function toToolCall(obj) {
  const name = obj && (obj.name ?? obj.tool);
  if (typeof name !== 'string' || !name.trim()) {
    throw new ToolCallParseError('Tool call is missing a function name.');
  }
  const rawArgs = obj.arguments ?? obj.parameters ?? obj.args ?? {};
  return {
    id: randomId('call_', 12),
    type: 'function',
    function: {
      name: name.trim(),
      arguments: normalizeToolArguments(rawArgs),
    },
  };
}

function extractBalancedJson(text) {
  const results = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let opener = '';

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (start === -1) {
      if (ch === '{' || ch === '[') {
        start = i;
        opener = ch;
        depth = 1;
        inString = false;
        escaped = false;
      }
      continue;
    }

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        const closer = ch;
        const balanced =
          (opener === '{' && closer === '}') || (opener === '[' && closer === ']');
        if (balanced) {
          const slice = text.slice(start, i + 1);
          try {
            results.push(JSON.parse(slice));
          } catch {
            // Not valid JSON; keep scanning after this block.
          }
        }
        start = -1;
        depth = 0;
        inString = false;
        escaped = false;
      }
    }
  }
  return results;
}

function parseRawToolCalls(raw) {
  let source = String(raw || '').trim();
  // Tolerate accidental markdown fences around the payload.
  source = source
    .replace(/^```(?:json|xml|javascript|js)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!source) throw new ToolCallParseError('Gemini emitted an empty tool call block.');

  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    parsed = extractBalancedJson(source);
  }

  let values;
  if (Array.isArray(parsed)) {
    // Could be a single call's argument array (invalid) or a list of calls.
    values = parsed;
  } else if (parsed && typeof parsed === 'object') {
    values = [parsed];
  } else {
    values = [];
  }
  if (!values.length) {
    throw new ToolCallParseError('Gemini emitted a tool call that is not valid JSON.');
  }
  return values.map(toToolCall);
}

/** Remove a markdown code fence that appeared immediately before a tool tag. */
function stripTrailingFence(text) {
  let current = text;
  for (let i = 0; i < 3; i += 1) {
    const next = current
      .replace(/\s+$/, '')
      .replace(/(?:```|~~~)[a-zA-Z0-9_-]*$/, '')
      .replace(/\s+$/, '');
    if (next === current) break;
    current = next;
  }
  return current;
}

function longestTagPrefixSuffix(buffer) {
  const max = Math.min(TOOL_OPEN_TAG.length - 1, buffer.length);
  for (let len = max; len > 0; len -= 1) {
    if (TOOL_OPEN_TAG.startsWith(buffer.slice(-len))) return len;
  }
  return 0;
}

/**
 * Feed cumulative-text deltas (already converted to incremental deltas) into
 * this filter. Text outside tool tags is forwarded to `onContent`; parsed tool
 * calls are collected in `calls`.
 */
export class ToolCallStreamFilter {
  constructor({ onContent } = {}) {
    this.onContent = typeof onContent === 'function' ? onContent : () => {};
    this.buffer = '';
    this.inCall = false;
    this.afterCall = false;
    this.calls = [];
  }

  push(delta) {
    if (!delta) return;
    this.buffer += delta;
    this._drain(false);
  }

  finish() {
    this._drain(true);
    return this.calls;
  }

  _emit(text) {
    if (text) this.onContent(text);
  }

  _drain(final) {
    while (true) {
      if (this.afterCall && !this.inCall) {
        if (!this.buffer) {
          if (final) this.afterCall = false;
          else return;
        }
        const withoutLeading = this.buffer.replace(/^\s+/, '');
        if (!withoutLeading) {
          this.buffer = '';
          if (final) {
            this.afterCall = false;
            return;
          }
          return;
        }
        if (withoutLeading.startsWith(TOOL_OPEN_TAG)) {
          this.buffer = withoutLeading;
          this.afterCall = false;
          continue;
        }
        if (withoutLeading.startsWith('```') || withoutLeading.startsWith('~~~')) {
          const fenceChar = withoutLeading[0];
          const bareFence = fenceChar.repeat(3);
          if (withoutLeading.length === 3) {
            if (!final) {
              this.buffer = withoutLeading;
              return;
            }
            this.buffer = '';
            this.afterCall = false;
            continue;
          }
          if (withoutLeading.startsWith(`${bareFence}${TOOL_OPEN_TAG}`)) {
            this.buffer = withoutLeading.slice(3);
            this.afterCall = false;
            continue;
          }
          const newline = withoutLeading.indexOf('\n');
          if (newline === -1) {
            if (!final) {
              this.buffer = withoutLeading;
              return;
            }
            // Unterminated trailing fence: discard it.
            this.buffer = '';
            this.afterCall = false;
            continue;
          }
          this.buffer = withoutLeading.slice(newline + 1).replace(/^\s+/, '');
          this.afterCall = false;
          continue;
        }
        // Ordinary text after a tool call.
        this.buffer = withoutLeading;
        this.afterCall = false;
        continue;
      }

      if (!this.inCall) {
        const openIdx = this.buffer.indexOf(TOOL_OPEN_TAG);
        if (openIdx !== -1) {
          const prefix = stripTrailingFence(this.buffer.slice(0, openIdx)).replace(/\s+$/, '');
          this._emit(prefix);
          this.buffer = this.buffer.slice(openIdx + TOOL_OPEN_TAG.length);
          this.inCall = true;
          continue;
        }

        if (final) {
          if (this.buffer) {
            this._emit(this.buffer);
            this.buffer = '';
          }
          return;
        }

        const keep = longestTagPrefixSuffix(this.buffer);
        const emitLength = this.buffer.length - keep - CONTENT_HOLDBACK;
        if (emitLength > 0) {
          this._emit(this.buffer.slice(0, emitLength));
          this.buffer = this.buffer.slice(emitLength);
        }
        return;
      }

      // Inside <tool_call> ... </tool_call>
      const closeIdx = this.buffer.indexOf(TOOL_CLOSE_TAG);
      if (closeIdx !== -1) {
        const raw = this.buffer.slice(0, closeIdx);
        this.buffer = this.buffer.slice(closeIdx + TOOL_CLOSE_TAG.length);
        this.calls.push(...parseRawToolCalls(raw));
        this.inCall = false;
        this.afterCall = true;
        continue;
      }

      if (final) {
        const raw = this.buffer;
        this.buffer = '';
        this.inCall = false;
        this.afterCall = true;
        this.calls.push(...parseRawToolCalls(raw));
        continue;
      }

      if (this.buffer.length > MAX_TOOL_CALL_BYTES) {
        throw new ToolCallParseError('Gemini tool call exceeded the maximum supported size.');
      }
      return;
    }
  }
}

/**
 * Extract tool calls from a complete assistant string (used for tests and
 * non-streaming callers that already have full text).
 */
export function extractToolCallsFromText(text) {
  const filter = new ToolCallStreamFilter();
  filter.push(String(text || ''));
  filter.finish();
  return filter.calls;
}
