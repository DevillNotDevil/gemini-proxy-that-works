import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DeltaTracker,
  FrameParser,
  GeminiRelayError,
  accountPrefixFromUrl,
  cleanText,
  extractCandidateUpdate,
  extractTokens,
  parseRawStreamText,
  stripArtifacts,
} from '../extension/lib/protocol.js';
import {
  FailureGuard,
  buildGenerateRequest,
  isCannedFailure,
} from '../extension/lib/gemini.js';

function makeEnvelope({ text = '', thoughts = '', indicator = 2, errorCode = null } = {}) {
  const candidate = new Array(38).fill(null);
  candidate[0] = 'rc_1';
  candidate[1] = [text];
  candidate[8] = [indicator];
  if (thoughts) candidate[37] = [[thoughts]];
  const inner = [null, ['cid_1', 'rid_1'], null, null, [candidate]];
  const part = ['wrb.fr', null, JSON.stringify(inner)];
  if (errorCode !== null) part[5] = [null, null, [[null, [errorCode]]]];
  return part;
}

function makeFramedStream(envelopes) {
  const payload = JSON.stringify(envelopes);
  // JS .length is UTF-16 code units, matching Google's length prefix.
  return `)]}'\n${payload.length}\n${payload}`;
}

test('extractTokens reads quoted, unquoted and bootstrapped tokens', () => {
  const html = `
    <script>window.WIZ_global_data = {"SNlM0e":"AKpQ-abc_123","cfb2h":"boq_build","FdrFJe":"123456789","qKIAYe":"feeds/mcudyrk2a4khkz","TuX5cc":"en-US"};</script>
  `;
  const tokens = extractTokens(html);
  assert.equal(tokens.accessToken, 'AKpQ-abc_123');
  assert.equal(tokens.buildLabel, 'boq_build');
  assert.equal(tokens.sessionId, '123456789');
  assert.equal(tokens.pushId, 'feeds/mcudyrk2a4khkz');
  assert.equal(tokens.language, 'en-US');

  const unquoted = extractTokens('SNlM0e: "token-2", cfb2h: "build-2", FdrFJe: "sid-2"');
  assert.equal(unquoted.accessToken, 'token-2');
  assert.equal(unquoted.buildLabel, 'build-2');
  assert.equal(unquoted.sessionId, 'sid-2');

  const escaped = extractTokens('{"SNlM0e":"abc\\u003d\\u003d","cfb2h":"b\\"q"}');
  assert.equal(escaped.accessToken, 'abc==');
  assert.equal(escaped.buildLabel, 'b"q');
});

test('FrameParser handles split chunks, Unicode lengths and multiple frames', () => {
  const first = makeFramedStream([makeEnvelope({ text: 'Hello 😀', indicator: 1 })]);
  const second = JSON.stringify([makeEnvelope({ text: 'Hello 😀 world', indicator: 2 })]);
  const secondFrame = `${second.length}\n${second}`;
  const combined = first + secondFrame;

  const parser = new FrameParser();
  const frames = [];
  // Split every 3 characters to stress partial markers and surrogate pairs.
  for (let i = 0; i < combined.length; i += 3) {
    frames.push(...parser.feed(combined.slice(i, i + 3)));
  }
  frames.push(...parser.flush());
  assert.equal(frames.length, 2);
  const update = extractCandidateUpdate(frames);
  assert.equal(update.candidate.text, 'Hello 😀 world');
  assert.equal(update.candidate.indicator, 2);
  assert.equal(update.cid, 'cid_1');
});

test('FrameParser tolerates Google length markers that count extra newline units', () => {
  // Real batchexecute/StreamGenerate responses can declare marker = JSON
  // length + 2 while sending only one trailing newline, followed by small
  // trailer frames. The parser must still recover every frame.
  const main = JSON.stringify([makeEnvelope({ text: 'Marker drift "quoted" [ok]', indicator: 2 })]);
  const trailer = JSON.stringify([['di', 68], ['af.httprm', 68, '-123', 34]]);
  const end = JSON.stringify([['e', 4, null, null, 273]]);
  const wire =
    `)]}'\n\n${main.length + 2}\n${main}\n` +
    `${trailer.length + 2}\n${trailer}\n` +
    `${end.length + 2}\n${end}\n`;

  const parser = new FrameParser();
  const frames = [];
  // One character at a time exercises incremental bracket/string scanning.
  for (let i = 0; i < wire.length; i += 1) frames.push(...parser.feed(wire[i]));
  frames.push(...parser.flush());
  assert.equal(frames.length, 4);
  assert.equal(frames[0][0], 'wrb.fr');
  assert.equal(frames[1][0], 'di');
  assert.equal(frames[3][0], 'e');
  const update = extractCandidateUpdate(frames);
  assert.equal(update.candidate.text, 'Marker drift "quoted" [ok]');
});

test('extractCandidateUpdate reads both string and array-shaped thinking blocks', () => {
  const classic = extractCandidateUpdate([makeEnvelope({ text: 'Answer', thoughts: 'Old thought', indicator: 2 })]);
  assert.equal(classic.candidate.thoughts, 'Old thought');

  // 2026 web client shape: candidate[37][0][0] = ["thought text"]
  const modern = extractCandidateUpdate([makeEnvelope({ text: 'Answer', thoughts: ['Solving step by step\n\n'], indicator: 2 })]);
  assert.equal(modern.candidate.thoughts, 'Solving step by step\n\n');

  const nested = extractCandidateUpdate([makeEnvelope({ text: 'Answer', thoughts: [['Deep thought']], indicator: 2 })]);
  assert.equal(nested.candidate.thoughts, 'Deep thought');
});

test('FrameParser fallback parses an unframed JSON body', () => {
  const env = makeEnvelope({ text: 'plain body' });
  const parser = new FrameParser();
  const frames = parser.feed(JSON.stringify([env]));
  frames.push(...parser.flush());
  assert.equal(frames.length, 1);
  const update = extractCandidateUpdate(frames);
  assert.equal(update.candidate.text, 'plain body');
});

test('parseRawStreamText finds the longest assistant snapshot', () => {
  const raw =
    makeFramedStream([makeEnvelope({ text: 'Hel', indicator: 1 })]) +
    makeFramedStream([makeEnvelope({ text: 'Hello there', indicator: 2 })]);
  assert.equal(parseRawStreamText(raw), 'Hello there');
});

test('DeltaTracker preserves whitespace and code indentation', () => {
  const tracker = new DeltaTracker();
  const snapshots = [
    'Here is code:\n',
    'Here is code:\n```python\n',
    'Here is code:\n```python\ndef add(a, b):\n',
    'Here is code:\n```python\ndef add(a, b):\n    return a + b\n```',
  ];
  let out = '';
  for (let i = 0; i < snapshots.length; i += 1) {
    const isFinal = i === snapshots.length - 1;
    const { delta } = tracker.update(snapshots[i], isFinal);
    out += delta;
    if (i === 1) {
      // The opening code fence is real content and streams immediately.
      assert.equal(out, 'Here is code:\n```python\n');
    }
  }
  assert.equal(out, 'Here is code:\n```python\ndef add(a, b):\n    return a + b\n```');
});

test('DeltaTracker emits closing fence on final snapshot without duplication', () => {
  const tracker = new DeltaTracker();
  let out = '';
  const steps = [
    ['```js\nconst x = 1', false],
    ['```js\nconst x = 1;', false],
    ['```js\nconst x = 1;\n```', false], // non-final strips trailing fence
    ['```js\nconst x = 1;\n```', true],
  ];
  for (const [raw, isFinal] of steps) {
    out += tracker.update(raw, isFinal).delta;
  }
  assert.equal(out, '```js\nconst x = 1;\n```');
});

test('DeltaTracker handles transient trailing flicker and escaping drift', () => {
  const tracker = new DeltaTracker();
  let out = '';
  out += tracker.update('Hello **bo', false).delta;
  out += tracker.update('Hello **bo\\*', false).delta; // cleaned back to "Hello **bo"
  out += tracker.update('Hello **bold**', false).delta;
  assert.equal(out, 'Hello **bold**');

  out += tracker.update('Hello **bold** \\`', false).delta;
  out += tracker.update('Hello **bold** `x`', false).delta;
  assert.equal(out, 'Hello **bold** `x`');
});

test('cleanText / stripArtifacts remove known Gemini noise', () => {
  assert.equal(cleanText('abc\\*', false), 'abc');
  assert.equal(cleanText('abc\n```', false), 'abc');
  assert.equal(cleanText('abc\\*', true), 'abc\\*');
  assert.equal(
    stripArtifacts('Look https://googleusercontent.com/image_collection/image_retrieval/123\nhere'),
    'Look here',
  );
});

test('extractCandidateUpdate maps StreamGenerate error codes', () => {
  const env = makeEnvelope({ text: '', errorCode: 1037 });
  assert.throws(
    () => extractCandidateUpdate([env]),
    (error) => {
      assert.ok(error instanceof GeminiRelayError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 'gemini_usage_limit');
      return true;
    },
  );
});

test('extractCandidateUpdate maps rate limit code 1173 to HTTP 429', () => {
  const env = makeEnvelope({ text: '', errorCode: 1173 });
  assert.throws(
    () => extractCandidateUpdate([env]),
    (error) => {
      assert.ok(error instanceof GeminiRelayError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 'gemini_usage_limit');
      assert.equal(error.type, 'rate_limit_error');
      return true;
    },
  );
});

test('buildGenerateRequest builds the current 99-slot JSPB payload and headers', () => {
  const tokens = {
    accessToken: 'at-token',
    buildLabel: 'build-label',
    sessionId: 'sid-123',
    language: 'en-US',
  };
  const resolvedModel = {
    headerParams: {
      modelId: 'abc123',
      capacity: 1,
      capacityField: 12,
      modelNumber: 3,
      extendedThinking: true,
    },
  };
  const request = buildGenerateRequest({
    prompt: 'Hello',
    fileData: [[['/contrib_service/ttl_1d/file'], 'image_1.png']],
    temporary: true,
    tokens,
    resolvedModel,
    uuid: 'UUID-1',
    clientSessionId: 'CLIENT-SESSION-1',
  });

  assert.match(request.url, /\/StreamGenerate\?/);
  assert.match(request.url, /bl=build-label/);
  assert.match(request.url, /f\.sid=sid-123/);
  assert.equal(request.headers['X-Same-Domain'], '1');
  const selector = JSON.parse(request.headers['x-goog-ext-525001261-jspb']);
  assert.equal(selector[4], 'abc123');
  assert.equal(selector[6], 'en-US');
  assert.equal(selector[11], 2);
  assert.equal(selector[14], 3);
  assert.equal(selector[15], 2); // thinking code
  assert.equal(selector[16], 'CLIENT-SESSION-1');
  assert.equal(selector[17][0], 'build-label');
  assert.deepEqual(JSON.parse(request.headers['x-goog-ext-525005358-jspb']), ['UUID-1', 1]);

  const body = new URLSearchParams(request.body);
  assert.equal(body.get('at'), 'at-token');
  const freq = JSON.parse(body.get('f.req'));
  assert.equal(freq[0], null);
  const inner = JSON.parse(freq[1]);
  assert.equal(inner.length, 99);
  assert.equal(inner[0][0], 'Hello');
  assert.deepEqual(inner[0][3], [[['/contrib_service/ttl_1d/file'], 'image_1.png']]);
  assert.deepEqual(inner[1], ['en-US']);
  assert.equal(inner[2], null);
  assert.match(inner[4], /^[0-9a-f]{32}$/);
  assert.deepEqual(inner[6], [0]);
  assert.equal(inner[7], 1);
  assert.equal(inner[22][7][0], 1);
  assert.deepEqual(inner[30], [4, 52, 27, 28, 48, 54, 16, 19, 12, 41]);
  assert.equal(inner[45], 1);
  assert.equal(inner[49], 0);
  assert.equal(inner[59], 'UUID-1');
  assert.equal(inner[68], 1);
  assert.equal(inner[79], 3);
  assert.equal(inner[80], 2);
  assert.equal(inner[91], 1);
  assert.equal(inner[96], 0);
  assert.equal(inner[98], 1);
});

test('buildGenerateRequest scopes endpoints to the /u/<n> account prefix when present', () => {
  const tokens = { accessToken: 'at', buildLabel: 'bl', sessionId: 'sid', language: 'en', accountPrefix: '/u/1' };
  const resolvedModel = {
    headerParams: {
      modelId: '56fdd199312815e2',
      capacity: 1,
      capacityField: 12,
      mode: 1,
      modelNumber: 1,
      think: 4,
      extendedThinking: true,
      slot49: true,
      carbon: false,
    },
  };
  const request = buildGenerateRequest({ prompt: 'hi', tokens, resolvedModel, uuid: 'U' });
  assert.match(request.url, /^https:\/\/gemini\.google\.com\/u\/1\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate\?/);
  const unprefixed = buildGenerateRequest({
    prompt: 'hi',
    tokens: { ...tokens, accountPrefix: '' },
    resolvedModel,
    uuid: 'U',
  });
  assert.match(unprefixed.url, /^https:\/\/gemini\.google\.com\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate\?/);
});

test('accountPrefixFromUrl extracts /u/<n> account prefixes', () => {
  assert.equal(accountPrefixFromUrl('https://gemini.google.com/u/1/app?pageId=none'), '/u/1');
  assert.equal(accountPrefixFromUrl('https://gemini.google.com/u/0/app'), '');
  assert.equal(accountPrefixFromUrl('https://gemini.google.com/app'), '');
});

test('buildGenerateRequest uses the current web schema and Carbon extra slots', () => {
  const tokens = { accessToken: 'at', buildLabel: 'bl', sessionId: 'sid', language: 'en' };
  const base = {
    modelId: '56fdd199312815e2',
    capacity: 1,
    capacityField: 12,
    mode: 1,
    modelNumber: 1,
    think: 4,
    extendedThinking: true,
    slot49: true,
    carbon: false,
  };
  const helium = buildGenerateRequest({
    prompt: 'hi',
    tokens,
    resolvedModel: { headerParams: base },
    uuid: 'U1',
  });
  const inner = JSON.parse(new URLSearchParams(helium.body).get('f.req'))[1];
  const parsed = JSON.parse(inner);
  assert.equal(parsed[49], 0);
  assert.match(parsed[4], /^[0-9a-f]{32}$/);
  assert.equal(parsed[79], 1);
  assert.equal(parsed[80], 4);
  const selector = JSON.parse(helium.headers['x-goog-ext-525001261-jspb']);
  assert.equal(selector[4], '56fdd199312815e2');
  assert.equal(selector[11], 2);
  assert.equal(selector[14], 1);
  assert.equal(selector[15], 4);
  assert.equal(selector[16], 'U1');

  const carbon = buildGenerateRequest({
    prompt: 'hi',
    tokens,
    resolvedModel: {
      headerParams: {
        ...base,
        modelId: '95a4c0abcba24364',
        mode: 8,
        modelNumber: 8,
        think: 2,
        carbon: true,
      },
    },
    uuid: 'U2',
  });
  const carbonInner = JSON.parse(JSON.parse(new URLSearchParams(carbon.body).get('f.req'))[1]);
  assert.deepEqual(carbonInner[6], [0]);
  assert.deepEqual(carbonInner[30], [4, 52, 27, 28, 48, 54, 16, 19, 12, 41]);
  assert.equal(carbonInner[49], 0);
  assert.equal(carbonInner[68], 1);
  assert.equal(carbonInner[83], 1);
  assert.equal(carbonInner[96], 1);
  assert.equal(carbonInner[98], 1);
  assert.equal(carbonInner[79], 8);
  assert.equal(carbonInner[80], 2);
});

test('FailureGuard suppresses canned HTTP-200 failure replies until disambiguated', () => {
  const guard = new FailureGuard();
  let visible = '';
  for (const chunk of ['I seem to be ', 'encountering an error. ', 'Can I try something else for you?']) {
    visible += guard.push(chunk);
  }
  assert.equal(visible, '');
  const result = guard.finish();
  assert.equal(result.failed, true);
  assert.equal(result.text, '');
  assert.ok(isCannedFailure('I seem to be encountering an error. Can I try something else for you?'));

  // Canned failure followed by extra prose must still be treated as a failure.
  const leaked = new FailureGuard();
  let leakedVisible = '';
  for (const chunk of [
    "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    "You're right—I didn't apply them because I don't have file-editing tools.",
  ]) {
    leakedVisible += leaked.push(chunk);
  }
  leakedVisible += leaked.finish().text;
  assert.equal(leakedVisible, '');
  assert.equal(leaked.finish().failed, true);

  const normal = new FailureGuard();
  let normalVisible = '';
  for (const chunk of ['Something ', 'is wrong with ', 'the config.']) {
    normalVisible += normal.push(chunk);
  }
  normalVisible += normal.finish().text;
  assert.equal(normalVisible, 'Something is wrong with the config.');
});
