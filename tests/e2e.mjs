// Optional end-to-end test: loads the real unpacked extension in Chromium,
// mocks Gemini's web endpoints with Playwright routes, and exercises the full
// bridge <-> extension <-> Gemini pipeline.
//
// Setup (not part of the zero-dependency install):
//   npm install --no-save playwright-core
//   npx playwright-core install chromium
// Run:
//   node tests/e2e.mjs
//
// The script verifies:
//   • popup bridge URL editing + automatic API key sync over WebSocket
//   • token extraction (default /app session + MAIN-world page fallback) + model discovery
//   • non-streaming completions and live model/headers/temporary flag
//   • SSE streaming with reasoning_content and usage
//   • tool call parsing (streaming), no tag leakage, and tool-result follow-up
//   • base64 image upload and attachment
//   • HTML login-page detection, token refresh, and single automatic retry
//   • popup counters, copy button, proxy disable toggle

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBridgeServer } from '../bridge/server.js';

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error('Optional E2E test requires Playwright:');
  console.error('  npm install --no-save playwright-core');
  console.error('  npx playwright-core install chromium');
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-relay-e2e-'));
const screenshotPath = path.join(os.tmpdir(), 'gemini-relay-popup.png');
const KEY = 'sk-local-e2e-test-key';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
assert.equal = (actual, expected, message) => {
  if (actual !== expected) {
    throw new Error(`${message || 'assert.equal'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};
assert.deepEqual = (actual, expected, message) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message || 'assert.deepEqual'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};
assert.match = (actual, regexp, message) => {
  if (!regexp.test(String(actual))) {
    throw new Error(`${message || 'assert.match'}: ${JSON.stringify(actual)} does not match ${regexp}`);
  }
};

function frame(envelopes) {
  const payload = JSON.stringify(envelopes);
  return `)]}'\n${payload.length}\n${payload}`;
}

function envelope({ text = '', thoughts = '', indicator = 2 }) {
  const candidate = new Array(38).fill(null);
  candidate[0] = 'rc_mock';
  candidate[1] = [text];
  candidate[8] = [indicator];
  if (thoughts) candidate[37] = [[thoughts]];
  const inner = [null, ['cid_mock', 'rid_mock'], null, null, [candidate]];
  return ['wrb.fr', null, JSON.stringify(inner)];
}

const discoveryBody = [
  null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1000,
  [
    ['56fdd199312815e2', 'Flash', null, null, null, null, null, null, null, null, null, 'Gemini 3.6 Flash', 'Fast model', 1, null, null, null, 1],
    ['e6fa609c3fa255c0', 'Pro', null, null, null, null, null, null, null, null, null, 'Gemini 3.1 Pro', 'Pro model', 1, null, null, null, 3],
    ['fbb127bbb056c959', 'Flash', null, null, null, null, null, null, null, null, null, 'Gemini 2.5 Flash', 'Older flash', 1, null, null, null, 1],
  ],
  [8],
  [],
];

const captured = { generate: [], batch: [], upload: [] };
let failHtmlOnce = true;
let failCannedOnce = true;
let failMalformedToolOnce = true;
let failNoToolOnce = true;
let bridge;
let context;

function parseSSE(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6).trim();
    events.push(payload === '[DONE]' ? payload : JSON.parse(payload));
  }
  return events;
}

async function main() {
  bridge = createBridgeServer({
    port: 0,
    apiKey: KEY,
    quiet: true,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 20_000,
  });
  await bridge.listen();
  const port = bridge.config.port;
  const base = `http://127.0.0.1:${port}`;

  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    // Playwright passes --disable-extensions in headless mode; remove it so
    // the unpacked extension loads in Chromium's new headless implementation.
    ignoreDefaultArgs: [
      '--disable-extensions',
      '--disable-extensions-except',
      '--disable-component-extensions-with-background-pages',
    ],
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
  });

  await context.addCookies([
    { name: '__Secure-1PSID', value: 'fake-psid-value', domain: '.google.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
    { name: '__Secure-1PSIDTS', value: 'fake-psidts-value', domain: '.google.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);

  await context.route('https://gemini.google.com/**', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/app')) {
      const html = `<!doctype html><html><head><script>window.WIZ_global_data = {"SNlM0e":"mock-access-token","cfb2h":"mock-build-label","FdrFJe":"123456789","qKIAYe":"feeds/mcudyrk2a4khkz","TuX5cc":"en-US"};</script></head><body>mock gemini</body></html>`;
      await route.fulfill({ status: 200, contentType: 'text/html', body: html });
      return;
    }
    if (url.includes('batchexecute')) {
      captured.batch.push({ headers: req.headers(), body: req.postData() });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: frame([['wrb.fr', 'otAQ7b', JSON.stringify(discoveryBody)]]),
      });
      return;
    }
    if (url.includes('StreamGenerate')) {
      const params = new URLSearchParams(req.postData() || '');
      const freq = JSON.parse(params.get('f.req'));
      const inner = JSON.parse(freq[1]);
      const prompt = inner[0][0];
      const headers = req.headers();
      if (prompt.includes('auth retry test') && failHtmlOnce) {
        // Simulate an expired web session: HTTP 200 with a login page. The
        // extension should refresh tokens from the page and retry once.
        failHtmlOnce = false;
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Sign in</body></html>' });
        return;
      }
      if (prompt.includes('canned failure test') && failCannedOnce) {
        // Simulate Gemini's HTTP-200 canned failure reply. It must be held
        // back and retried, never returned to the API client as an answer.
        failCannedOnce = false;
        await route.fulfill({
          status: 200,
          contentType: 'text/plain; charset=utf-8',
          body: frame([envelope({ text: 'I seem to be encountering an error. Can I try something else for you?', indicator: 2 })]),
        });
        return;
      }
      if (prompt.includes('malformed tool retry test') && !prompt.includes('Tool call JSON correction') && failMalformedToolOnce) {
        // Unrepairable tool JSON on the first attempt. The extension must not
        // emit any start/content yet, add a correction note, and retry.
        failMalformedToolOnce = false;
        await route.fulfill({
          status: 200,
          contentType: 'text/plain; charset=utf-8',
          body: frame([envelope({ text: '<tool_call>{"name":"write","arguments":{not valid json at all</tool_call>', indicator: 2 })]),
        });
        return;
      }
      if (prompt.includes('no tool claim test') && !prompt.includes('Tool availability correction') && failNoToolOnce) {
        // Model hallucinates that it has no tools. Must be held back, retried
        // with a tool-availability correction, and never shown to the client.
        failNoToolOnce = false;
        await route.fulfill({
          status: 200,
          contentType: 'text/plain; charset=utf-8',
          body: frame([envelope({ text: "I don't have file-editing or shell tools available in this session.", indicator: 2 })]),
        });
        return;
      }
      captured.generate.push({ prompt, inner, headers });
      let text = prompt.includes('auth retry test')
        ? 'Recovered after token refresh.'
        : prompt.includes('canned failure test')
          ? 'Recovered from canned failure.'
          : prompt.includes('malformed tool retry test')
            ? '<tool_call>{"name":"write","arguments":{"path":"a.txt","content":"ok"}}</tool_call>'
            : prompt.includes('no tool claim test')
              ? '<tool_call>{"name":"write","arguments":{"path":"b.txt","content":"ok"}}</tool_call>'
              : 'Hello from mock Gemini.';
      let thoughts = '';
      if (prompt.includes('Think it through')) {
        thoughts = 'Let x be the ball price. Bat is x + 1.00. 2x + 1.00 = 1.10, so x = 0.05.';
        text = 'The ball costs $0.05.';
      }
      if (prompt.includes('What is the weather') && prompt.includes('get_weather')) {
        text = prompt.includes('[TOOL RESULT')
          ? 'It is 21°C and clear in Paris.'
          : '<tool_call>{"name": "get_weather", "arguments": {"city": "Paris"}}</tool_call>';
      }
      if (prompt.includes('Describe this image')) text = 'I can see the attached mock image.';
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: frame([
          envelope({ text: text.slice(0, Math.ceil(text.length / 2)), thoughts: thoughts ? thoughts.slice(0, 20) : '', indicator: 1 }),
          envelope({ text, thoughts, indicator: 2 }),
        ]),
      });
      return;
    }
    await route.continue();
  });

  await context.route('https://content-push.googleapis.com/**', async (route) => {
    captured.upload.push({ url: route.request().url(), headers: route.request().headers() });
    await route.fulfill({ status: 200, contentType: 'text/plain', body: '/contrib_service/ttl_1d/mock-uploaded-image' });
  });

  let workers = context.serviceWorkers();
  if (!workers.length) workers = [await context.waitForEvent('serviceworker', { timeout: 10_000 })];
  let ours = null;
  for (const worker of workers) {
    try {
      const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
      if (manifest.name === 'Gemini Relay') ours = worker;
    } catch {
      // built-in component extension, ignore
    }
  }
  assert(ours, 'Gemini Relay service worker did not start');
  const extId = ours.url().split('/')[2];

  // Mocked Gemini tab so the MAIN-world page token extractor runs for real.
  const geminiPage = await context.newPage();
  await geminiPage.goto('https://gemini.google.com/app');
  await geminiPage.waitForTimeout(700);
  assert((await geminiPage.evaluate(() => window.WIZ_global_data?.SNlM0e)) === 'mock-access-token', 'mock page did not load');

  const page = await context.newPage();
  await page.goto(`chrome-extension://${extId}/popup/popup.html`);
  await page.waitForTimeout(600);

  // 1. Bridge URL via popup + API key sync.
  await page.fill('#bridgeUrlInput', `ws://localhost:${port}/ws/extension`);
  await page.click('#saveBridgeBtn');
  await page.waitForFunction(() => document.querySelector('#bridgeState')?.textContent === 'Connected', null, { timeout: 8000 });
  let status = await page.evaluate(() => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_STATUS' }, resolve)));
  assert(status.ok && status.status.apiKey === KEY, 'bridge key was not synced to the extension');
  assert(status.status.baseUrl === `http://localhost:${port}/v1`, 'base URL derivation is wrong');
  console.log('✓ popup bridge address, WebSocket connection, and API key sync');

  // 2. Session refresh: page tokens + model discovery.
  await page.click('#refreshSessionBtn');
  await page.waitForFunction(() => document.querySelector('#sessionState')?.textContent === 'Authenticated', null, { timeout: 10_000 });
  status = await page.evaluate(() => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_STATUS' }, resolve)));
  assert(
    ['html', 'page'].includes(status.status.session.tokenSource),
    `tokens should come from the default /app session or page-context fallback, got ${status.status.session.tokenSource}`,
  );
  assert(status.status.session.discoveredModels.length === 3, 'live model discovery did not run');
  console.log('✓ session token extraction (default /app + page fallback) + live model discovery');

  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` };

  // 3. Non-streaming completion + model selector / ephemeral flag.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ model: 'gemini-3.6-flash', stream: false, messages: [{ role: 'user', content: 'Say hello' }] }),
    });
    const json = await res.json();
    assert(res.status === 200 && json.choices[0].message.content === 'Hello from mock Gemini.', 'non-stream completion failed');
    const last = captured.generate.at(-1);
    assert(last.inner[45] === 1, 'ephemeral flag missing');
    assert(last.headers['x-goog-ext-525001261-jspb'].includes('56fdd199312815e2'), 'discovered model id not selected');
    assert(last.headers['x-goog-ext-525005358-jspb'], 'per-request selector header missing');
    console.log('✓ non-streaming completion with discovered model id + ephemeral flag');
  }

  // 3b. Current Helium model falls back cleanly when otAQ7b only reports Auto.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ model: 'gemini-helium', stream: false, messages: [{ role: 'user', content: 'Say hello' }] }),
    });
    const json = await res.json();
    assert(res.status === 200 && json.choices[0].message.content === 'Hello from mock Gemini.', 'Helium request failed');
    const last = captured.generate.at(-1);
    const selector = JSON.parse(last.headers['x-goog-ext-525001261-jspb']);
    assert.equal(selector[4], '56fdd199312815e2', 'Helium fallback model id');
    assert.equal(selector[11], 2, 'current web selector capacity slot');
    assert.equal(selector[14], 1, 'Helium mode should be 1');
    assert.equal(selector[15], 4, 'gemini-helium defaults to Medium thinking (code 4)');
    assert.equal(last.inner[49], 0, 'current web schema uses slot 49 = 0');
    assert.match(last.inner[4], /^[0-9a-f]{32}$/, 'random request id in inner[4]');
    assert.deepEqual(last.inner[30], [4, 52, 27, 28, 48, 54, 16, 19, 12, 41]);
    assert.equal(last.inner[79], 1);
    assert.equal(last.inner[80], 4);
    console.log('✓ gemini-helium fallback (mode 1, Medium thinking, slot 49)');
  }

  // 4. Streaming + reasoning + usage.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-pro-extended', stream: true, stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'A bat and ball. Think it through, then answer.' }],
      }),
    });
    assert(res.headers.get('content-type').includes('text/event-stream'), 'not an SSE response');
    const events = parseSSE(await res.text());
    const reasoning = events.filter((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.reasoning_content).map((e) => e.choices[0].delta.reasoning_content).join('');
    const content = events.filter((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join('');
    assert(reasoning.includes('Let x'), 'reasoning_content missing');
    assert(content === 'The ball costs $0.05.', 'SSE content mismatch');
    assert(events.at(-1) === '[DONE]', '[DONE] missing');
    assert(events.at(-2).usage?.total_tokens > 0, 'usage chunk missing');
    const last = captured.generate.at(-1);
    assert(last.inner[80] === 2 && JSON.parse(last.headers['x-goog-ext-525001261-jspb'])[15] === 2, 'extended thinking flag missing');
    console.log('✓ SSE streaming with reasoning_content, usage chunk, and extended thinking');
  }

  // 5. Tool call streaming + tool result follow-up.
  {
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather', description: 'Get the current weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    }];
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-3.6-flash', stream: true,
        messages: [{ role: 'user', content: 'What is the weather in Paris right now? You must use the get_weather tool.' }],
        tools, tool_choice: 'auto',
      }),
    });
    const events = parseSSE(await res.text());
    const toolChunk = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.tool_calls);
    assert(toolChunk, 'tool_calls delta missing');
    const call = toolChunk.choices[0].delta.tool_calls[0];
    assert(call.function.name === 'get_weather' && call.function.arguments === '{"city":"Paris"}', 'bad tool call payload');
    const finish = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.finish_reason);
    assert(finish.choices[0].finish_reason === 'tool_calls', 'finish_reason should be tool_calls');
    const leaked = events.filter((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join('');
    assert(!leaked.includes('<tool_call>'), 'raw tool tag leaked into content');
    const sentPrompt = captured.generate.at(-1).prompt;
    assert(sentPrompt.includes('"get_weather"') && sentPrompt.includes('<tool_call>'), 'tool schema/protocol was not injected');

    const followUp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-3.6-flash', stream: false,
        messages: [
          { role: 'user', content: 'What is the weather in Paris right now?' },
          { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
          { role: 'tool', tool_call_id: call.id, name: 'get_weather', content: '{"temp_c":21,"condition":"clear"}' },
        ],
        tools,
      }),
    });
    const followJson = await followUp.json();
    assert(followJson.choices?.[0]?.message?.content === 'It is 21°C and clear in Paris.', 'tool result follow-up failed');
    const promptSent = captured.generate.at(-1).prompt;
    assert(promptSent.includes('[TOOL RESULT') && promptSent.includes('"arguments":{"city":"Paris"}'), 'tool history not formatted');
    console.log('✓ tool call streaming, tag interception, and multi-turn tool results');
  }

  // 6. Image input.
  {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-2.5-flash', stream: true,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image in one sentence.' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
          ],
        }],
      }),
    });
    const text = await res.text();
    assert(text.includes('I can see the attached mock image.'), 'image completion failed');
    const last = captured.generate.at(-1);
    assert(captured.upload.length === 1, 'image was not uploaded');
    assert(last.inner[0][3]?.[0]?.[0]?.[0] === '/contrib_service/ttl_1d/mock-uploaded-image', 'uploaded image was not attached');
    assert(last.inner[0][3]?.[0]?.[1] === 'image_1.png', 'image filename missing');
    console.log('✓ base64 image upload + attachment');
  }

  // 7. Expired-session HTML response -> token refresh + automatic retry.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ model: 'gemini-2.5-flash', stream: false, messages: [{ role: 'user', content: 'auth retry test' }] }),
    });
    const json = await res.json();
    assert(res.status === 200, `auth retry failed with HTTP ${res.status}`);
    assert(json.choices?.[0]?.message?.content === 'Recovered after token refresh.', 'auth retry did not recover');
    console.log('✓ HTML login page detection, session refresh, and single automatic retry');
  }

  // 7b. Canned failure reply is held back and retried transparently.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ model: 'gemini-helium', stream: false, messages: [{ role: 'user', content: 'canned failure test' }] }),
    });
    const json = await res.json();
    assert(res.status === 200, `canned failure retry failed with HTTP ${res.status}`);
    assert(json.choices?.[0]?.message?.content === 'Recovered from canned failure.', 'canned failure was leaked or not retried');
    console.log('✓ canned failure text detection + transparent retry');
  }

  // 7c. Malformed tool JSON is retried with a correction note before anything
  // is committed to the API client.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-helium', stream: true,
        messages: [{ role: 'user', content: 'malformed tool retry test' }],
        tools: [{
          type: 'function',
          function: {
            name: 'write',
            description: 'Write a file',
            parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
          },
        }],
      }),
    });
    const events = parseSSE(await res.text());
    const toolChunk = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.tool_calls);
    assert(toolChunk, 'malformed tool retry did not produce a tool call');
    const call = toolChunk.choices[0].delta.tool_calls[0];
    assert(call.function.name === 'write', 'wrong tool name after retry');
    assert.deepEqual(JSON.parse(call.function.arguments), { path: 'a.txt', content: 'ok' });
    const finish = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.finish_reason);
    assert(finish.choices[0].finish_reason === 'tool_calls', 'finish_reason should be tool_calls after retry');
    const attemptPrompts = captured.generate.slice(-2).map((g) => g.prompt);
    assert(attemptPrompts.some((p) => p.includes('Tool call JSON correction')), 'correction note was not added on retry');
    console.log('✓ malformed tool JSON retried with correction before commit');
  }

  // 7d. A hallucinated "I don't have tools" reply is retried with a
  // tool-availability correction instead of ending the agent turn.
  {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        model: 'gemini-helium', stream: true,
        messages: [{ role: 'user', content: 'no tool claim test' }],
        tools: [{
          type: 'function',
          function: { name: 'write', description: 'Write a file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
        }],
      }),
    });
    const events = parseSSE(await res.text());
    const toolChunk = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.tool_calls);
    assert(toolChunk, 'no-tool hallucination retry did not produce a tool call');
    const call = toolChunk.choices[0].delta.tool_calls[0];
    assert.equal(call.function.name, 'write');
    assert.deepEqual(JSON.parse(call.function.arguments), { path: 'b.txt', content: 'ok' });
    const textEvents = events.filter((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join('');
    assert(!textEvents.includes("don't have file-editing"), 'hallucinated no-tool text leaked to client');
    const attemptPrompts = captured.generate.slice(-2).map((g) => g.prompt);
    assert(attemptPrompts.some((p) => p.includes('Tool availability correction')), 'tool availability correction was not added on retry');
    console.log('✓ hallucinated no-tool claim retried with tool-availability correction');
  }

  // 8. Popup state, copy, disable toggle.
  await page.setViewportSize({ width: 376, height: 640 });
  await page.waitForTimeout(1000);
  status = await page.evaluate(() => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_STATUS' }, resolve)));
  assert(status.status.stats.requests === 10 && status.status.stats.errors === 0, 'request counters are wrong');
  assert((await page.locator('#requestCount').innerText()) === '10', 'popup request counter did not update');
  assert((await page.locator('#activeModel').innerText()) === 'gemini-helium', 'popup active model is wrong');
  await page.click('#copyBtn');
  await page.waitForTimeout(200);
  assert((await page.locator('#copyToast').innerText()).includes('Copied Base URL'), 'copy feedback missing');
  await page.screenshot({ path: screenshotPath, fullPage: true });

  await page.click('#enabledToggle');
  await page.waitForFunction(() => document.querySelector('#proxyLabel')?.textContent === 'Disabled', null, { timeout: 4000 });
  const disabled = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert(disabled.status === 503 && (await disabled.json()).error.code === 'proxy_disabled', 'disable toggle did not update the bridge pool');
  await page.click('#enabledToggle');
  await page.waitForFunction(() => document.querySelector('#proxyLabel')?.textContent === 'Enabled', null, { timeout: 4000 });
  console.log('✓ popup counters, copy button, and enable/disable toggle');
  console.log(`\nE2E OK — screenshot: ${screenshotPath}`);
}

try {
  await main();
} catch (error) {
  console.error('\nE2E FAILED:', error);
  process.exitCode = 1;
} finally {
  try {
    await bridge?.close();
  } catch {
    // ignore
  }
  try {
    await context?.close();
  } catch {
    // ignore
  }
  fs.rmSync(profile, { recursive: true, force: true });
}
