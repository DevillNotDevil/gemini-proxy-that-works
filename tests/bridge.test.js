import test from 'node:test';
import assert from 'node:assert/strict';

import { createBridgeServer, PUBLIC_MODELS, resolveConfig } from '../bridge/server.js';
import { MODEL_CATALOG } from '../extension/lib/constants.js';

const KEY = 'sk-local-test-key-0123456789';

class FakeExtension {
  constructor(wsUrl, options = {}) {
    this.wsUrl = wsUrl;
    this.clientId = options.clientId || 'client-a';
    this.enabled = options.enabled !== false;
    this.onRequest = options.onRequest || null;
    this.messages = [];
    this.waiters = [];
    this.ws = null;
    this.helloAck = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.addEventListener('message', (event) => this._handleMessage(String(event.data)));
    await new Promise((resolve, reject) => {
      const onOpen = () => resolve();
      const onError = (event) => reject(new Error(`websocket error: ${event?.message || 'unknown'}`));
      this.ws.addEventListener('open', onOpen, { once: true });
      this.ws.addEventListener('error', onError, { once: true });
    });
    this.send({
      type: 'hello',
      clientId: this.clientId,
      info: {
        name: 'Test Extension',
        version: '1.0.0',
        enabled: this.enabled,
        ephemeral: true,
        models: ['gemini-2.5-flash'],
      },
    });
    this.helloAck = await this.waitFor((m) => m.type === 'hello_ack');
    return this;
  }

  _handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    this.messages.push(message);
    const remaining = [];
    for (const waiter of this.waiters) {
      if (waiter.predicate(message)) waiter.resolve(message);
      else remaining.push(waiter);
    }
    this.waiters = remaining;
    if (message.type === 'chat_request' && this.onRequest) {
      Promise.resolve(this.onRequest(message, this)).catch((error) => {
        this.send({
          type: 'chat_event',
          requestId: message.requestId,
          event: 'error',
          error: { message: error.message, status: 500, code: 'fake_ext_error', type: 'server_error' },
        });
      });
    }
  }

  waitFor(predicate, timeoutMs = 3000) {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (message) => {
          clearTimeout(waiter.timer);
          resolve(message);
        },
      };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error('Timed out waiting for WebSocket message'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error('Fake extension is not connected');
    this.ws.send(JSON.stringify(payload));
  }

  emit(requestId, event, data = {}) {
    this.send({ type: 'chat_event', requestId, event, ...data });
  }

  async close() {
    if (!this.ws) return;
    if (this.ws.readyState === 1) {
      this.ws.close(1000, 'test done');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 300);
        this.ws.addEventListener('close', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }
}

async function setup(t, options = {}) {
  const bridge = createBridgeServer({
    port: 0,
    apiKey: KEY,
    quiet: true,
    heartbeatIntervalMs: 60_000,
    requestTimeoutMs: 2500,
    ...options,
  });
  await bridge.listen();
  const port = bridge.config.port;
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/extension`;
  const extensions = [];
  t.after(async () => {
    for (const ext of extensions) {
      try {
        await ext.close();
      } catch {
        // ignore
      }
    }
    await bridge.close();
  });
  const connect = async (extOptions = {}) => {
    const ext = await new FakeExtension(wsUrl, extOptions).connect();
    extensions.push(ext);
    return ext;
  };
  return { bridge, port, base, wsUrl, connect };
}

function chatRequest(base, body, key = KEY) {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function readSSE(response) {
  const text = await response.text();
  const events = [];
  for (const block of text.split('\n\n')) {
    const line = block
      .split('\n')
      .find((l) => l.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6).trim();
    if (payload === '[DONE]') {
      events.push('[DONE]');
    } else {
      events.push(JSON.parse(payload));
    }
  }
  return events;
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test('public model lists stay in sync between bridge and extension', () => {
  assert.deepEqual(
    PUBLIC_MODELS.map((m) => m.id),
    MODEL_CATALOG.map((m) => m.id),
  );
});

test('resolveConfig auto-generates and persists a local API key', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-relay-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, '.bridge-key');
  const config = resolveConfig({ port: 0, env: {}, keyFile });
  assert.match(config.apiKey, /^sk-local-/);
  assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), config.apiKey);
  const second = resolveConfig({ port: 0, env: {}, keyFile });
  assert.equal(second.apiKey, config.apiKey);
  const unlocked = resolveConfig({ port: 0, env: {}, keyFile, allowNoAuth: true });
  assert.equal(unlocked.apiKey, '');
});

test('HTTP auth, models, health and validation errors', async (t) => {
  const { base } = await setup(t);

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.status, 'ok');
  assert.equal(healthJson.authRequired, true);

  const noAuth = await fetch(`${base}/v1/models`);
  assert.equal(noAuth.status, 401);
  assert.equal((await noAuth.json()).error.code, 'invalid_api_key');

  const wrongAuth = await fetch(`${base}/v1/models`, {
    headers: { Authorization: 'Bearer sk-local-wrong' },
  });
  assert.equal(wrongAuth.status, 401);

  const models = await fetch(`${base}/v1/models`, {
    headers: { Authorization: `Bearer ${KEY}` },
  });
  assert.equal(models.status, 200);
  const modelsJson = await models.json();
  assert.equal(modelsJson.object, 'list');
  assert.deepEqual(
    modelsJson.data.map((m) => m.id),
    PUBLIC_MODELS.map((m) => m.id),
  );
  assert.equal(modelsJson.data[0].object, 'model');

  const single = await fetch(`${base}/v1/models/gemini-3.6-flash`, {
    headers: { Authorization: `Bearer ${KEY}` },
  });
  assert.equal(single.status, 200);
  assert.equal((await single.json()).id, 'gemini-3.6-flash');
  assert.equal(
    (await fetch(`${base}/v1/models/nope`, { headers: { Authorization: `Bearer ${KEY}` } })).status,
    404,
  );

  const badJson = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: '{bad',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, 'invalid_json');

  const emptyMessages = await chatRequest(base, { model: 'gemini-2.5-flash', messages: [] });
  assert.equal(emptyMessages.status, 400);
  assert.equal((await emptyMessages.json()).error.type, 'invalid_request_error');

  const nTwo = await chatRequest(base, {
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hi' }],
    n: 2,
  });
  assert.equal(nTwo.status, 400);

  const options = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), '*');

  const missing = await fetch(`${base}/v1/unknown`, {
    headers: { Authorization: `Bearer ${KEY}` },
  });
  assert.equal(missing.status, 404);
});

test('returns 503 no_extension_connected when no extension is registered', async (t) => {
  const { base } = await setup(t, { apiKey: '' , allowNoAuth: true });
  const res = await chatRequest(
    base,
    { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] },
    null,
  );
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'no_extension_connected');
});

test('non-streaming completion aggregates content, reasoning, usage and tool calls', async (t) => {
  const { base, connect } = await setup(t);

  await connect({
    onRequest(message, ext) {
      const id = message.requestId;
      ext.emit(id, 'start', { model: message.payload.model });
      ext.emit(id, 'reasoning', { content: 'Thinking' });
      ext.emit(id, 'delta', { content: 'Hello ' });
      ext.emit(id, 'delta', { content: 'world' });
      ext.emit(id, 'done', {
        finish_reason: 'stop',
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
      });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-3.6-flash',
    messages: [{ role: 'user', content: 'Hi' }],
    stream: false,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  const json = await res.json();
  assert.equal(json.object, 'chat.completion');
  assert.equal(json.model, 'gemini-3.6-flash');
  assert.equal(json.choices[0].message.role, 'assistant');
  assert.equal(json.choices[0].message.content, 'Hello world');
  assert.equal(json.choices[0].message.reasoning_content, 'Thinking');
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.deepEqual(json.usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
  assert.match(json.id, /^chatcmpl-/);
});

test('non-streaming tool calls are returned in OpenAI shape', async (t) => {
  const { base, connect } = await setup(t);
  await connect({
    onRequest(message, ext) {
      const id = message.requestId;
      ext.emit(id, 'start');
      ext.emit(id, 'tool_calls', {
        tool_calls: [
          {
            id: 'call_abc',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
          },
        ],
      });
      ext.emit(id, 'done', { finish_reason: 'tool_calls' });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-3.6-flash',
    messages: [{ role: 'user', content: 'Weather?' }],
    tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.equal(json.choices[0].message.content, null);
  assert.deepEqual(json.choices[0].message.tool_calls, [
    { id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
  ]);
});

test('streaming emits standard SSE chunks, reasoning_content, usage and [DONE]', async (t) => {
  const { base, connect } = await setup(t);
  await connect({
    onRequest(message, ext) {
      const id = message.requestId;
      ext.emit(id, 'start', { model: message.payload.model });
      ext.emit(id, 'reasoning', { content: 'Step 1. ' });
      ext.emit(id, 'reasoning', { content: 'Step 2.' });
      ext.emit(id, 'delta', { content: '    indented\n' });
      ext.emit(id, 'delta', { content: 'code()' });
      ext.emit(id, 'done', {
        finish_reason: 'stop',
        usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
      });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: 'Write code' }],
    stream: true,
    stream_options: { include_usage: true },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');

  const events = await readSSE(res);
  assert.equal(events.at(-1), '[DONE]');
  assert.equal(events[0].object, 'chat.completion.chunk');
  assert.deepEqual(events[0].choices[0].delta, { role: 'assistant' });
  assert.equal(events[0].choices[0].finish_reason, null);
  assert.equal(events[1].choices[0].delta.reasoning_content, 'Step 1. ');
  assert.equal(events[2].choices[0].delta.reasoning_content, 'Step 2.');
  assert.equal(events[3].choices[0].delta.content, '    indented\n');
  assert.equal(events[4].choices[0].delta.content, 'code()');
  const finish = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, 'stop');
  assert.deepEqual(finish.choices[0].delta, {});
  assert.equal(events.at(-2).choices.length, 0);
  assert.deepEqual(events.at(-2).usage, { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 });
  assert.ok(events.every((e) => e === '[DONE]' || e.id === events[0].id));
});

test('streaming tool_calls delta chunks carry index and finish_reason tool_calls', async (t) => {
  const { base, connect } = await setup(t);
  await connect({
    onRequest(message, ext) {
      const id = message.requestId;
      ext.emit(id, 'start');
      ext.emit(id, 'delta', { content: 'Checking.' });
      ext.emit(id, 'tool_calls', {
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"x"}' },
          },
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"y"}' },
          },
        ],
      });
      ext.emit(id, 'done', { finish_reason: 'tool_calls' });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-3.6-flash',
    messages: [{ role: 'user', content: 'Search' }],
    stream: true,
  });
  const events = await readSSE(res);
  const toolEvent = events.find(
    (e) => e !== '[DONE]' && Array.isArray(e.choices?.[0]?.delta?.tool_calls),
  );
  assert.equal(toolEvent.choices[0].delta.tool_calls.length, 2);
  assert.equal(toolEvent.choices[0].delta.tool_calls[0].index, 0);
  assert.equal(toolEvent.choices[0].delta.tool_calls[1].index, 1);
  assert.equal(toolEvent.choices[0].delta.tool_calls[0].function.name, 'lookup');
  const finish = events.find((e) => e !== '[DONE]' && e.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, 'tool_calls');
  assert.equal(events.at(-1), '[DONE]');
});

test('round-robin pools multiple extension connections', async (t) => {
  const { base, connect } = await setup(t);
  const seen = [];
  const respond = (label) => (message, ext) => {
    seen.push(label);
    const id = message.requestId;
    ext.emit(id, 'start');
    ext.emit(id, 'delta', { content: label });
    ext.emit(id, 'done', { finish_reason: 'stop' });
  };
  await connect({ clientId: 'profile-a', onRequest: respond('A') });
  await connect({ clientId: 'profile-b', onRequest: respond('B') });

  const ask = async () => {
    const res = await chatRequest(base, {
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'which?' }],
    });
    assert.equal(res.status, 200);
    return (await res.json()).choices[0].message.content;
  };
  const first = await ask();
  const second = await ask();
  const third = await ask();
  assert.deepEqual(seen, [first, second, first]);
  assert.notEqual(first, second);
  assert.ok(['A', 'B'].includes(third));
});

test('disabled proxies are excluded from the pool and report proxy_disabled', async (t) => {
  const { base, connect } = await setup(t);
  const ext = await connect({ clientId: 'disabled-one', enabled: false, onRequest() {} });
  assert.equal(ext.helloAck.apiKey, KEY);

  const res = await chatRequest(base, {
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'proxy_disabled');

  // Re-enable via client_state; bridge should accept the next request.
  ext.send({
    type: 'client_state',
    clientId: ext.clientId,
    info: { name: 'Test Extension', version: '1.0.0', enabled: true, ephemeral: true },
  });
  await ext.waitFor((m) => m.type === 'state_ack' && m.enabled === true);
  ext.onRequest = (message, sender) => {
    sender.emit(message.requestId, 'start');
    sender.emit(message.requestId, 'delta', { content: 'back online' });
    sender.emit(message.requestId, 'done', { finish_reason: 'stop' });
  };
  const ok = await chatRequest(base, {
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).choices[0].message.content, 'back online');
});

test('fails over to another extension when the first errors before streaming starts', async (t) => {
  const { base, connect } = await setup(t);
  let aRequests = 0;
  let bRequests = 0;
  await connect({
    clientId: 'profile-a',
    onRequest(message, ext) {
      aRequests += 1;
      ext.emit(message.requestId, 'error', {
        error: {
          message: 'Temporary Gemini error',
          status: 503,
          code: 'gemini_temporary_error',
          type: 'server_error',
          retryable: true,
        },
      });
    },
  });
  await connect({
    clientId: 'profile-b',
    onRequest(message, ext) {
      bRequests += 1;
      ext.emit(message.requestId, 'start');
      ext.emit(message.requestId, 'delta', { content: 'from B' });
      ext.emit(message.requestId, 'done', { finish_reason: 'stop' });
    },
  });

  const streamRes = await chatRequest(base, {
    model: 'gemini-3.6-flash',
    messages: [{ role: 'user', content: 'failover please' }],
    stream: true,
  });
  assert.equal(streamRes.status, 200);
  const events = await readSSE(streamRes);
  const content = events
    .filter((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.content)
    .map((e) => e.choices[0].delta.content)
    .join('');
  assert.equal(content, 'from B');
  assert.equal(aRequests, 1);
  assert.equal(bRequests, 1);
});

test('non-retryable client errors are returned without failover', async (t) => {
  const { base, connect } = await setup(t);
  let secondRequests = 0;
  await connect({
    clientId: 'profile-a',
    onRequest(message, ext) {
      ext.emit(message.requestId, 'error', {
        error: {
          message: 'Model unavailable',
          status: 400,
          code: 'model_unavailable',
          type: 'invalid_request_error',
          retryable: false,
        },
      });
    },
  });
  await connect({
    clientId: 'profile-b',
    onRequest(message, ext) {
      secondRequests += 1;
      ext.emit(message.requestId, 'start');
      ext.emit(message.requestId, 'done', { finish_reason: 'stop' });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-3.6-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.error.code, 'model_unavailable');
  assert.equal(secondRequests, 0);
});

test('streaming error after headers commits an SSE error event without failover', async (t) => {
  const { base, connect } = await setup(t);
  let bRequests = 0;
  await connect({
    clientId: 'profile-a',
    onRequest(message, ext) {
      ext.emit(message.requestId, 'start');
      ext.emit(message.requestId, 'delta', { content: 'partial' });
      setTimeout(() => {
        ext.emit(message.requestId, 'error', {
          error: {
            message: 'Gemini stream was interrupted',
            status: 502,
            code: 'gemini_stream_error',
            type: 'server_error',
            retryable: true,
          },
        });
      }, 20);
    },
  });
  await connect({
    clientId: 'profile-b',
    onRequest(message, ext) {
      bRequests += 1;
      ext.emit(message.requestId, 'start');
      ext.emit(message.requestId, 'done', { finish_reason: 'stop' });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-3.6-flash',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  assert.equal(res.status, 200);
  const events = await readSSE(res);
  assert.equal(bRequests, 0);
  assert.equal(events.at(-1), '[DONE]');
  const errorEvent = events.find((e) => e !== '[DONE]' && e.error);
  assert.ok(errorEvent);
  assert.equal(errorEvent.error.code, 'gemini_stream_error');
});

test('disconnect mid-flight fails over to a healthy extension', async (t) => {
  const { base, connect } = await setup(t);
  let bRequests = 0;
  await connect({
    clientId: 'profile-a',
    onRequest(message, ext) {
      // Close abruptly without completing.
      ext.ws.close(4000, 'simulated crash');
    },
  });
  await connect({
    clientId: 'profile-b',
    onRequest(message, ext) {
      bRequests += 1;
      ext.emit(message.requestId, 'start');
      ext.emit(message.requestId, 'delta', { content: 'recovered' });
      ext.emit(message.requestId, 'done', { finish_reason: 'stop' });
    },
  });

  const res = await chatRequest(base, {
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, 'recovered');
  assert.equal(bRequests, 1);
});

test('request timeout returns 504 and cancels the extension job', async (t) => {
  const { base, connect } = await setup(t, { requestTimeoutMs: 120 });
  const ext = await connect({ onRequest() {} });
  const res = await chatRequest(base, {
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'never answers' }],
    stream: false,
  });
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error.code, 'gemini_timeout');
  await wait(30);
  const cancel = ext.messages.find((m) => m.type === 'cancel');
  assert.ok(cancel, 'extension should receive a cancel message');
});

test('client abort cancels the extension job', async (t) => {
  const { base, connect } = await setup(t);
  const ext = await connect({ onRequest() {} });
  const controller = new AbortController();
  const pending = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'abort me' }],
      stream: true,
    }),
    signal: controller.signal,
  });
  await ext.waitFor((m) => m.type === 'chat_request');
  controller.abort();
  await assert.rejects(pending, /abort/i);
  await wait(60);
  assert.ok(ext.messages.some((m) => m.type === 'cancel'));
});

test('WebSocket rejects non-extension browser origins', async (t) => {
  const { wsUrl, port } = await setup(t);
  // Node's WebSocket client does not send an Origin header, so use a raw HTTP upgrade request.
  const net = await import('node:net');
  const crypto = await import('node:crypto');
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const key = crypto.randomBytes(16).toString('base64');
      socket.write(
        `GET /ws/extension HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://evil.example\r\n\r\n`,
      );
    });
    socket.on('data', (data) => {
      resolve(data.toString('utf8'));
      socket.destroy();
    });
    socket.on('error', reject);
  });
  assert.match(response, /^HTTP\/1\.1 403/);
  // Keep unused variable referenced for clarity.
  assert.ok(wsUrl.endsWith('/ws/extension'));
});
