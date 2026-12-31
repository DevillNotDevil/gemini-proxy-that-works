import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ToolCallParseError,
  ToolCallStreamFilter,
  extractToolCallsFromText,
  normalizeToolArguments,
} from '../extension/lib/tool-filter.js';
import {
  buildPrompt,
  extractContentParts,
  looksLikeNoToolHallucination,
} from '../extension/lib/prompt.js';
import {
  buildModelHeaders,
  computeCapacity,
  parseDiscoveryBody,
  parseDiscoveryFromFrames,
  resolveModel,
} from '../extension/lib/models.js';
import { MODEL_CATALOG } from '../extension/lib/constants.js';

test('ToolCallStreamFilter parses a split tool call without leaking tags', () => {
  let content = '';
  const filter = new ToolCallStreamFilter({ onContent: (t) => (content += t) });
  const pieces = [
    'Let me check. <tool',
    '_call>{"name":"get_weather","arguments":{"city":"Paris"}}</tool_',
    'call>',
  ];
  for (const piece of pieces) filter.push(piece);
  const calls = filter.finish();
  assert.equal(content, 'Let me check.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id.startsWith('call_'), true);
  assert.equal(calls[0].type, 'function');
  assert.equal(calls[0].function.name, 'get_weather');
  assert.equal(calls[0].function.arguments, '{"city":"Paris"}');
});

test('ToolCallStreamFilter parses multiple calls and tolerates markdown fences', () => {
  let content = '';
  const filter = new ToolCallStreamFilter({ onContent: (t) => (content += t) });
  const text =
    '```xml\n' +
    '<tool_call>{"name":"a","arguments":{"x":1}}</tool_call>\n' +
    '<tool_call>{"name":"b","arguments":"{\\"y\\":2}"}</tool_call>\n' +
    '```';
  for (let i = 0; i < text.length; i += 7) filter.push(text.slice(i, i + 7));
  const calls = filter.finish();
  assert.equal(content, '');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].function.name, 'a');
  assert.equal(calls[0].function.arguments, '{"x":1}');
  assert.equal(calls[1].function.name, 'b');
  assert.equal(calls[1].function.arguments, '{"y":2}');
});

test('ToolCallStreamFilter preserves short normal text and flushes at finish', () => {
  let content = '';
  const filter = new ToolCallStreamFilter({ onContent: (t) => (content += t) });
  filter.push('Hi');
  assert.equal(content, '');
  filter.push('!');
  assert.equal(filter.finish().length, 0);
  assert.equal(content, 'Hi!');
});

test('ToolCallStreamFilter streams long text incrementally while holding a small suffix', () => {
  let content = '';
  const filter = new ToolCallStreamFilter({ onContent: (t) => (content += t) });
  const long = 'a'.repeat(100);
  filter.push(long);
  assert.ok(content.length > 50, 'most of the text should stream immediately');
  assert.ok(content.length < long.length, 'a small holdback remains for tag/fence safety');
  filter.finish();
  assert.equal(content, long);
});

test('ToolCallStreamFilter rejects invalid tool call JSON', () => {
  const filter = new ToolCallStreamFilter();
  assert.throws(() => {
    filter.push('<tool_call>{"name": "broken", "arguments": {not json}}</tool_call>');
    filter.finish();
  }, ToolCallParseError);
});

test('ToolCallStreamFilter repairs raw newlines, unescaped quotes, and trailing commas', () => {
  const rawNewlines =
    '<tool_call>{"name":"edit","arguments":{"path":"src/app.tsx","oldString":"const a = 1;\nconst b = 2;","newString":"line one\nline two\nline three"}}</tool_call>';
  const calls1 = extractToolCallsFromText(rawNewlines);
  assert.equal(calls1.length, 1);
  assert.deepEqual(JSON.parse(calls1[0].function.arguments), {
    path: 'src/app.tsx',
    oldString: 'const a = 1;\nconst b = 2;',
    newString: 'line one\nline two\nline three',
  });

  const rawQuotes =
    '<tool_call>{"name":"write","arguments":{"path":"a.js","content":"console.log("hello");","flag":true,}}</tool_call>';
  const calls2 = extractToolCallsFromText(rawQuotes);
  assert.equal(calls2.length, 1);
  const args2 = JSON.parse(calls2[0].function.arguments);
  assert.equal(args2.content, 'console.log("hello");');
  assert.equal(args2.flag, true);

  const doubleEncoded =
    '<tool_call>{"name":"read","arguments":"{\\"path\\":\\"src/index.js\\",\\"limit\\":20}"}</tool_call>';
  const calls3 = extractToolCallsFromText(doubleEncoded);
  assert.equal(calls3.length, 1);
  assert.deepEqual(JSON.parse(calls3[0].function.arguments), { path: 'src/index.js', limit: 20 });
});

test('ToolCallStreamFilter handles unclosed tag at end of stream', () => {
  const calls = extractToolCallsFromText('Before <tool_call>{"name":"ping","arguments":{}}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'ping');
});

test('normalizeToolArguments validates and normalizes arguments', () => {
  assert.equal(normalizeToolArguments(undefined), '{}');
  assert.equal(normalizeToolArguments('{"a":1}'), '{"a":1}');
  assert.deepEqual(JSON.parse(normalizeToolArguments('{"a":1}')), { a: 1 });
  assert.throws(() => normalizeToolArguments('[1,2]'), ToolCallParseError);
  assert.throws(() => normalizeToolArguments('{bad'), ToolCallParseError);
});

test('extractContentParts handles text and image parts', () => {
  const result = extractContentParts([
    { type: 'text', text: 'First' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA', detail: 'high' } },
    { type: 'text', text: 'Second' },
  ]);
  assert.equal(result.text, 'First\nSecond');
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].url, 'data:image/png;base64,AAA');
});

test('buildPrompt fast-path returns a single user message verbatim', () => {
  const built = buildPrompt([{ role: 'user', content: '  Keep my whitespace\n    indented  ' }]);
  assert.equal(built.prompt, '  Keep my whitespace\n    indented  ');
  assert.equal(built.toolMode.enabled, false);
  assert.equal(built.usedTranscript, false);
});

test('buildPrompt injects tool schema, format and tool_choice rules', () => {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from disk',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    },
  ];
  const built = buildPrompt(
    [
      { role: 'system', content: 'You are a careful coding agent.' },
      { role: 'user', content: 'Read package.json and summarize it.' },
    ],
    { tools, tool_choice: { type: 'function', function: { name: 'read_file' } } },
  );
  assert.equal(built.toolMode.enabled, true);
  assert.equal(built.toolMode.forcedName, 'read_file');
  assert.match(built.prompt, /\[SYSTEM INSTRUCTIONS\]/);
  assert.match(built.prompt, /You are a careful coding agent\./);
  assert.match(built.prompt, /<tool_call>\{"name": "function_name"/);
  assert.match(built.prompt, /"read_file"/);
  assert.match(built.prompt, /MUST call the tool "read_file"/);
  assert.match(built.prompt, /\[CONVERSATION\][\s\S]*\[USER\][\s\S]*Read package\.json/);
  assert.match(built.prompt, /\[ASSISTANT\]$/);
});

test('buildPrompt tool_choice none disables tool protocol', () => {
  const built = buildPrompt([{ role: 'user', content: 'Hello' }], {
    tools: [{ type: 'function', function: { name: 'x', parameters: { type: 'object' } } }],
    tool_choice: 'none',
  });
  assert.equal(built.toolMode.enabled, false);
  assert.doesNotMatch(built.prompt, /Tool calling/);
  assert.equal(built.prompt, 'Hello');
});

test('buildPrompt formats multi-turn tool calls and tool results', () => {
  const built = buildPrompt(
    [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Weather in Paris?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '{"temp":21}' },
    ],
    { tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }] },
  );
  assert.match(built.prompt, /\[ASSISTANT\]\n<tool_call>\{"name":"get_weather","arguments":\{"city":"Paris"\}\}<\/tool_call>/);
  assert.match(built.prompt, /\[TOOL RESULT \(tool: get_weather, call_id: call_1\)\]\n\{"temp":21\}/);
  assert.match(built.prompt, /\[ASSISTANT\]$/);
});

test('buildPrompt attaches images from the latest user message only', () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  const built = buildPrompt([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'First' },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    },
    { role: 'assistant', content: 'Noted' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Second' },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    },
  ]);
  assert.equal(built.images.length, 1);
  assert.equal(built.images[0].sourceMessageIndex, 2);
  assert.match(built.prompt, /earlier image\(s\) omitted/);
});

test('looksLikeNoToolHallucination detects English and Thai no-tool claims', () => {
  assert.equal(
    looksLikeNoToolHallucination("I don't have file-editing or shell tools available in this session."),
    true,
  );
  assert.equal(
    looksLikeNoToolHallucination("You're right—I didn't apply them because I don't have file-editing or terminal tools available in this session."),
    true,
  );
  assert.equal(
    looksLikeNoToolHallucination("I can't edit files directly, but here are the changes:"),
    true,
  );
  assert.equal(
    looksLikeNoToolHallucination('ฉันเป็น AI ที่ทำงานตามข้อความโต้ตอบ เรื่องนี้เกินความสามารถของฉัน'),
    true,
  );
  assert.equal(looksLikeNoToolHallucination('deva-chat'), false);
  assert.equal(looksLikeNoToolHallucination("Done — I've updated app/globals.css."), false);
});

test('buildPrompt includes a tool reminder after a tool result', () => {
  const built = buildPrompt(
    [
      { role: 'user', content: 'Fix the CSS' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'edit', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', name: 'edit', content: 'Error: oldString not found' },
    ],
    { tools: [{ type: 'function', function: { name: 'edit', parameters: { type: 'object' } } }] },
  );
  assert.match(built.prompt, /\[TOOL REMINDER\]/);
  assert.match(built.prompt, /The latest message is a TOOL RESULT/);
  assert.match(built.prompt, /Disregard any earlier assistant messages/);
  assert.match(built.prompt, /oldString not found/);
});

test('buildPrompt rejects empty messages, bad roles and excessive images', () => {
  assert.throws(() => buildPrompt([]), /non-empty array/);
  assert.throws(() => buildPrompt([{ role: 'wizard', content: 'x' }]), /Unsupported message role/);
  const parts = Array.from({ length: 9 }, () => ({
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,AAAA' },
  }));
  assert.throws(() => buildPrompt([{ role: 'user', content: parts }]), /At most 8 images/);
});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

const discoveryBody = [
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  null,
  1000,
  [
    ['56fdd199312815e2', 'Flash', null, null, null, null, null, null, null, null, null, 'Gemini 3.6 Flash', 'Fast model', 1, null, null, null, 1],
    ['e6fa609c3fa255c0', 'Pro', null, null, null, null, null, null, null, null, null, 'Gemini 3.1 Pro', 'Pro model', 1, null, null, null, 3],
    ['cf41b0e0dd7d53e5', 'Flash-Lite', null, null, null, null, null, null, null, null, null, 'Gemini 3.5 Flash-Lite', 'Lite model', 1, null, null, null, 6],
    ['fbb127bbb056c959', 'Flash', null, null, null, null, null, null, null, null, null, 'Gemini 2.5 Flash', 'Older flash', 1, null, null, null, 1],
  ],
  [8],
  [],
];

test('parseDiscoveryBody and parseDiscoveryFromFrames build a live registry', () => {
  const parsed = parseDiscoveryBody(discoveryBody);
  assert.equal(parsed.statusCode, 1000);
  assert.equal(parsed.models.length, 4);
  assert.equal(parsed.models[0].modelId, '56fdd199312815e2');
  assert.equal(parsed.models[0].displayName, 'Gemini 3.6 Flash');
  assert.ok(parsed.models[0].aliases.includes('gemini-flash'));
  assert.equal(parsed.models[1].modelNumber, 3);
  assert.equal(parsed.models[1].capacity, 2);

  const frames = [['wrb.fr', 'otAQ7b', JSON.stringify(discoveryBody)]];
  const result = parseDiscoveryFromFrames(frames);
  assert.equal(result.unauthenticated, false);
  assert.equal(result.models.length, 4);

  const unauthenticated = parseDiscoveryFromFrames([['wrb.fr', 'otAQ7b', null, null, null, [7]]]);
  assert.equal(unauthenticated.unauthenticated, true);
});

test('computeCapacity maps tier/capability flags', () => {
  assert.deepEqual(computeCapacity([8], []), { capacity: 2, capacityField: 12 });
  assert.deepEqual(computeCapacity([], [115]), { capacity: 4, capacityField: 12 });
  assert.deepEqual(computeCapacity([16], []), { capacity: 3, capacityField: 12 });
  assert.deepEqual(computeCapacity([], []), { capacity: 1, capacityField: 12 });
  assert.deepEqual(computeCapacity([21], []), { capacity: 1, capacityField: 13 });
});

test('resolveModel prefers live-discovered version matches over legacy fallback', () => {
  const discovered = parseDiscoveryBody(discoveryBody).models;
  const flash36 = resolveModel('gemini-3.6-flash', discovered);
  assert.equal(flash36.source, 'discovered');
  assert.equal(flash36.headerParams.modelId, '56fdd199312815e2');
  assert.equal(flash36.headerParams.modelNumber, 1);
  assert.equal(flash36.headerParams.think, 4);
  assert.equal(flash36.headerParams.thinking, 'medium');

  const flash25 = resolveModel('gemini-2.5-flash', discovered);
  assert.equal(flash25.source, 'discovered');
  assert.equal(flash25.headerParams.modelId, 'fbb127bbb056c959');

  const pro = resolveModel('gemini-3.1-pro', discovered);
  assert.equal(pro.headerParams.modelId, 'e6fa609c3fa255c0');

  const extended = resolveModel('gemini-pro-extended', discovered);
  assert.equal(extended.headerParams.modelId, 'e6fa609c3fa255c0');
  assert.equal(extended.headerParams.think, 2);
  assert.equal(extended.headerParams.extendedThinking, true);
});

test('resolveModel falls back to legacy internal ids without discovery', () => {
  const flash = resolveModel('gemini-3.6-flash', []);
  assert.equal(flash.source, 'fallback');
  assert.equal(flash.headerParams.modelId, 'gemini-2-5-flash');

  const pro = resolveModel('gemini-3.1-pro', []);
  assert.equal(pro.headerParams.modelId, '9d8ca3786ebdfbea');

  assert.throws(
    () => resolveModel('not-a-model', []),
    (error) => error.status === 400 && error.code === 'model_not_found',
  );
  assert.equal(resolveModel('', []).id, 'gemini-helium');

  const heliumFallback = resolveModel('gemini-helium', []);
  assert.equal(heliumFallback.source, 'fallback');
  assert.equal(heliumFallback.headerParams.modelId, '56fdd199312815e2');
  assert.equal(heliumFallback.headerParams.mode, 1);
  assert.equal(heliumFallback.headerParams.think, 4);

  const carbonFallback = resolveModel('gemini-carbon-high', []);
  assert.equal(carbonFallback.headerParams.modelId, '95a4c0abcba24364');
  assert.equal(carbonFallback.headerParams.mode, 8);
  assert.equal(carbonFallback.headerParams.think, 2);
  assert.equal(carbonFallback.headerParams.carbon, true);
});

function currentModel(id, name, mode, description = '') {
  const item = new Array(20).fill(null);
  item[0] = id;
  item[1] = name;
  item[2] = description;
  item[10] = name;
  item[11] = name;
  item[12] = description;
  item[17] = mode;
  return item;
}

function currentDiscoveryBody() {
  const body = new Array(25).fill(null);
  body[14] = 1000;
  body[15] = [
    currentModel('56fdd199312815e2', 'Helium', 1, 'Everyday help'),
    currentModel('cf41b0e0dd7d53e5', 'Auto', 6, 'Adapts to your needs'),
    currentModel('e6fa609c3fa255c0', 'Neon', 3, 'Deeper analysis'),
  ];
  body[24] = [
    'policy',
    [
      [[null, 1, null, null, 'Helium'], [[1, 'Low'], [4, 'Medium'], [2, 'High']]],
      [[null, 6, null, null, 'Auto'], null],
      [[null, 3, null, null, 'Neon'], [[1, 'Low'], [4, 'Medium'], [2, 'High']]],
    ],
  ];
  return body;
}

test('current Helium/Neon models expose thinking levels and accept effort overrides', () => {
  const parsed = parseDiscoveryBody(currentDiscoveryBody());
  assert.equal(parsed.models.length, 3);
  const heliumModel = parsed.models.find((m) => m.modelId === '56fdd199312815e2');
  assert.ok(heliumModel);
  assert.deepEqual(heliumModel.thinkingLevels, { 1: 'Low', 4: 'Medium', 2: 'High' });
  assert.equal(heliumModel.mode, 1);
  assert.ok(heliumModel.aliases.includes('gemini-helium'));

  const helium = resolveModel('gemini-helium', parsed.models);
  assert.equal(helium.source, 'discovered');
  assert.equal(helium.headerParams.modelId, '56fdd199312815e2');
  assert.equal(helium.headerParams.mode, 1);
  assert.equal(helium.headerParams.think, 4); // default medium
  assert.equal(helium.headerParams.carbon, false);

  const low = resolveModel('gemini-helium-low', parsed.models);
  assert.equal(low.headerParams.think, 1);
  const highEffort = resolveModel('gemini-helium', parsed.models, { effort: 'high' });
  assert.equal(highEffort.headerParams.think, 2);
  const minimal = resolveModel('gemini-helium', parsed.models, { effort: 'minimal' });
  assert.equal(minimal.headerParams.think, 1);
  const auto = resolveModel('gemini-auto', parsed.models);
  assert.equal(auto.headerParams.modelId, 'cf41b0e0dd7d53e5');
  assert.equal(auto.headerParams.mode, 6);
  assert.equal(auto.headerParams.think, 1);
  const neonHigh = resolveModel('gemini-neon-high', parsed.models);
  assert.equal(neonHigh.headerParams.modelId, 'e6fa609c3fa255c0');
  assert.equal(neonHigh.headerParams.mode, 3);
  assert.equal(neonHigh.headerParams.think, 2);

  // Compatibility aliases map onto the live model family instead of retiring to legacy ids.
  const compatFlash = resolveModel('gemini-3.6-flash', parsed.models);
  assert.equal(compatFlash.source, 'discovered-compat');
  assert.equal(compatFlash.headerParams.modelId, '56fdd199312815e2');
  assert.equal(compatFlash.headerParams.think, 4);
  const compatPro = resolveModel('gemini-pro-extended', parsed.models);
  assert.equal(compatPro.source, 'discovered-compat');
  assert.equal(compatPro.headerParams.modelId, 'e6fa609c3fa255c0');
  assert.equal(compatPro.headerParams.think, 2);
});

test('buildModelHeaders emits the current selector shape', () => {
  const headers = buildModelHeaders(
    {
      modelId: 'hexid',
      capacity: 1,
      capacityField: 12,
      modelNumber: 3,
      extendedThinking: false,
    },
    'SID',
    'UUID',
  );
  const selector = JSON.parse(headers['x-goog-ext-525001261-jspb']);
  assert.deepEqual(selector.slice(0, 5), [1, null, null, null, 'hexid']);
  assert.equal(selector[6], 'en');
  assert.equal(selector[7], 0);
  assert.deepEqual(selector[8], [4, 33, 22, 5, 6, 8, 16, 19, 20, 38, 41, 43, 52]);
  assert.equal(selector[11], 2);
  assert.equal(selector[14], 3);
  assert.equal(selector[15], 1);
  assert.equal(selector[16], 'SID');
  assert.ok(Array.isArray(selector[17]));
  assert.equal(selector[17][4][0], 3);
  assert.ok(Array.isArray(selector[19]));
  assert.equal(typeof selector[27], 'string');
  assert.deepEqual(selector[28], [1, null, null, null, 1]);
  assert.equal(headers['x-goog-ext-73010989-jspb'], '[0]');
  assert.deepEqual(JSON.parse(headers['x-goog-ext-525005358-jspb']), ['UUID', 1]);
});

test('MODEL_CATALOG exposes required public aliases', () => {
  const ids = MODEL_CATALOG.map((m) => m.id);
  for (const id of [
    'gemini-helium',
    'gemini-helium-medium',
    'gemini-auto',
    'gemini-neon',
    'gemini-neon-high',
    'gemini-carbon',
    'gemini-carbon-low',
    'gemini-3.6-flash',
    'gemini-3.1-pro',
    'gemini-pro-extended',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
  ]) {
    assert.ok(ids.includes(id), `${id} should be present`);
  }
});
