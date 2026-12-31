// Streaming filter that turns Gemini's text output into normal assistant text
// plus parsed <tool_call>{...}</tool_call> blocks, without ever leaking raw
// tool tags into content deltas.

import { GeminiRelayError, randomId } from './protocol.js';

export const TOOL_OPEN_TAG = '<tool_call>';
export const TOOL_CLOSE_TAG = '</tool_call>';

const MAX_TOOL_CALL_BYTES = 262_144;
const CONTENT_HOLDBACK = 24;

export class ToolCallParseError extends GeminiRelayError {
  constructor(message, detail = '') {
    super(message, {
      status: 502,
      code: 'tool_call_parse_error',
      type: 'server_error',
      retryable: true,
    });
    this.name = 'ToolCallParseError';
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// Lenient JSON parsing for model-generated tool arguments
// ---------------------------------------------------------------------------
// Gemini frequently emits multi-line file contents inside tool arguments with
// literal newlines or unescaped quotes, which strict JSON rejects. These
// helpers repair the common cases before giving up and retrying generation.

function escapeControlCharsInStrings(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      continue;
    }
    if (ch < ' ') {
      out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  return out;
}

function removeTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Escape control characters inside strings and treat a double quote as a
 * closing quote only when the next non-whitespace token can legally follow a
 * JSON string (`,`, `}`, `]`, `:` or end of input). Other quotes inside a
 * string are escaped. This repairs code snippets such as
 * `"newString": "const x = "hello";"`.
 */
function repairQuotesAndControls(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      const next = text[j];
      const legitimateClose = j >= text.length || next === ':' || next === ',' || next === '}' || next === ']';
      if (legitimateClose) {
        out += ch;
        inString = false;
      } else {
        out += '\\"';
      }
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      continue;
    }
    if (ch < ' ') {
      out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripOuterFences(text) {
  let out = String(text || '').trim();
  for (let i = 0; i < 4; i += 1) {
    const next = out
      .replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '')
      .replace(/\n?\s*```$/, '')
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Parse JSON with a few progressive repairs. Returns { ok, value }.
 */
export function parseJsonLenient(input) {
  const base = stripOuterFences(input);
  if (!base) return { ok: false, value: undefined };

  const candidates = [];
  const add = (value) => {
    if (typeof value === 'string' && value.trim() && !candidates.includes(value)) {
      candidates.push(value);
    }
  };

  add(base);
  // Some models add a short sentence before the JSON object inside the tag.
  const firstBrace = base.search(/[[{]/);
  if (firstBrace > 0) add(base.slice(firstBrace));
  const noControls = escapeControlCharsInStrings(base);
  add(noControls);
  add(removeTrailingCommas(noControls));
  const fixedQuotes = repairQuotesAndControls(base);
  add(fixedQuotes);
  add(removeTrailingCommas(fixedQuotes));
  if (firstBrace > 0) {
    const slice = base.slice(firstBrace);
    add(removeTrailingCommas(escapeControlCharsInStrings(slice)));
    add(removeTrailingCommas(repairQuotesAndControls(slice)));
  }

  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // try next repair
    }
  }
  return { ok: false, value: undefined };
}

function coerceArgumentsObject(value) {
  let current = value;
  if (current === undefined || current === null || current === '') return {};
  for (let depth = 0; depth < 3 && typeof current === 'string'; depth += 1) {
    if (!current.trim()) return {};
    const parsed = parseJsonLenient(current);
    if (!parsed.ok) break;
    current = parsed.value;
  }
  if (typeof current === 'string') {
    throw new ToolCallParseError('Tool call arguments were not valid JSON.', current.slice(0, 300));
  }
  if (Array.isArray(current) || typeof current !== 'object' || current === null) {
    throw new ToolCallParseError('Tool call arguments must be a JSON object.', String(value).slice(0, 300));
  }
  return current;
}

export function normalizeToolArguments(args) {
  return JSON.stringify(coerceArgumentsObject(args));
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

function extractBalancedSlices(text) {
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
        if (balanced) results.push(text.slice(start, i + 1));
        start = -1;
        depth = 0;
        inString = false;
        escaped = false;
      }
    }
  }
  return results;
}

function looksLikeToolCall(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value.name ?? value.tool) === 'string',
  );
}

function collectParsedCalls(value, out, depth = 0) {
  if (depth > 3) return;
  if (Array.isArray(value)) {
    for (const item of value) collectParsedCalls(item, out, depth + 1);
    return;
  }
  if (typeof value === 'string') {
    const parsed = parseJsonLenient(value);
    if (parsed.ok) collectParsedCalls(parsed.value, out, depth + 1);
    return;
  }
  if (looksLikeToolCall(value)) out.push(value);
}

/**
 * Last-resort salvage for a malformed outer object: read the name and the
 * arguments value independently, repairing the arguments as its own JSON.
 */
function salvageToolCall(text) {
  const nameMatch = /"(?:name|tool)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  if (!nameMatch) return null;
  let name = nameMatch[1];
  try {
    name = JSON.parse(`"${name}"`);
  } catch {
    // keep raw
  }
  const argsMatch = /"(?:arguments|parameters|args)"\s*:\s*/.exec(text);
  if (!argsMatch) return { name, arguments: {} };
  const rest = text.slice(argsMatch.index + argsMatch[0].length).trim();

  if (rest.startsWith('"')) {
    // Arguments were emitted as a JSON string containing JSON.
    const endQuote = rest.lastIndexOf('"');
    let inner = rest.slice(1, endQuote < 0 ? rest.length : endQuote);
    try {
      inner = JSON.parse(`"${inner}"`);
    } catch {
      inner = inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    const parsed = parseJsonLenient(inner);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
      return { name, arguments: parsed.value };
    }
    return null;
  }

  const candidates = [rest, rest.replace(/}\s*$/, ''), rest.replace(/[,\s]+$/, '')];
  for (const candidate of candidates) {
    const parsed = parseJsonLenient(candidate);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
      return { name, arguments: parsed.value };
    }
  }
  const first = rest.indexOf('{');
  const last = rest.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const parsed = parseJsonLenient(rest.slice(first, last + 1));
    if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
      return { name, arguments: parsed.value };
    }
  }
  return null;
}

function collectToolCallValues(source) {
  const out = [];
  // 1. Whole payload (object or array of objects), with progressive JSON repair.
  const whole = parseJsonLenient(source);
  if (whole.ok) collectParsedCalls(whole.value, out);
  if (out.length) return out;

  // 2. Balanced JSON chunks inside extra prose or concatenated objects.
  for (const slice of extractBalancedSlices(source)) {
    const parsed = parseJsonLenient(slice);
    if (parsed.ok) collectParsedCalls(parsed.value, out);
  }
  if (out.length) return out;

  // 3. Multiple concatenated calls starting with {"name": / {"tool":.
  const starts = [];
  const re = /\{\s*"(?:name|tool)"\s*:/g;
  let match;
  while ((match = re.exec(source))) starts.push(match.index);
  for (let k = 0; k < starts.length; k += 1) {
    const segment = source.slice(starts[k], k + 1 < starts.length ? starts[k + 1] : source.length).trim();
    const candidates = [segment, segment.replace(/[\s,\]]+$/, ''), segment.replace(/}\s*$/, '')];
    let found = null;
    for (const candidate of candidates) {
      const parsed = parseJsonLenient(candidate);
      if (parsed.ok && looksLikeToolCall(parsed.value)) {
        found = parsed.value;
        break;
      }
    }
    if (!found) {
      let shortened = segment;
      for (let attempt = 0; attempt < 8 && !found; attempt += 1) {
        const idx = shortened.lastIndexOf('}');
        if (idx <= 0) break;
        shortened = shortened.slice(0, idx).trimEnd().replace(/[,\s]+$/, '');
        const parsed = parseJsonLenient(shortened);
        if (parsed.ok && looksLikeToolCall(parsed.value)) found = parsed.value;
      }
    }
    if (found) out.push(found);
  }
  if (out.length) return out;

  // 4. Field-level salvage: repair the arguments value on its own.
  const salvaged = salvageToolCall(source);
  return salvaged ? [salvaged] : [];
}

function parseRawToolCalls(raw) {
  const source = stripOuterFences(raw);
  if (!source) throw new ToolCallParseError('Gemini emitted an empty tool call block.');

  const values = collectToolCallValues(source);
  if (!values.length) {
    throw new ToolCallParseError(
      'Gemini emitted a tool call that is not valid JSON.',
      source.slice(0, 500),
    );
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
