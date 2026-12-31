# Gemini Web Proxy That Actually Works

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

Turn an active, signed-in Google Gemini web session into a local **OpenAI-compatible API** (`http://localhost:8000/v1`).

Gemini Relay has two tightly integrated parts:

- **Chrome Extension (Manifest V3)** — lives inside your authenticated Chrome profile. It reads Gemini's session tokens, calls Gemini's internal `StreamGenerate` endpoint with the browser's own network stack and cookies, and connects out to the local bridge over a persistent WebSocket.
- **Local Bridge (zero-dependency Node.js)** — listens on `http://localhost:8000`, exposes `/v1/chat/completions` and `/v1/models`, validates an optional `sk-local-…` Bearer key, and forwards each request over WebSocket to a connected extension. Multiple Chrome profiles are pooled round-robin.

No cookie copying, no external npm/pip packages, no manual token refresh.

> **Disclaimer:** This project uses Gemini's internal web endpoints and is not affiliated with or endorsed by Google. Internal endpoints can change without notice. Use it with your own account responsibly and in accordance with Google's terms.

---

## Features

| Area | What you get |
| --- | --- |
| Real-time streaming | Incremental SSE chunks from Gemini's cumulative snapshots, including whitespace and code indentation. Works with `stream: true` and `stream: false`. |
| Reasoning + thinking levels | Gemini thinking blocks (both classic string and 2026 nested-array shapes) are extracted and mapped to `delta.reasoning_content` (and `message.reasoning_content` for non-streaming). `reasoning_effort` / `thinking_level` selects Low (`1`), Medium (`4`) or High (`2`) thinking where the model supports it. |
| Canned-failure guard | Gemini occasionally answers HTTP 200 with a fixed “I seem to be encountering an error…” text. Those replies are held back, never streamed as answers, and retried automatically before anything is sent to the API client. |
| Tool calling | OpenAI `tools` / `functions` and `tool_choice` (`auto`, `none`, `required`, named function). Strict `<tool_call>` protocol is injected, raw tags are intercepted and never leaked, and calls are emitted as standard OpenAI `tool_calls` chunks with `finish_reason: "tool_calls"`. |
| Multi-turn tool history | `assistant.tool_calls` and `role: "tool"` results are formatted back into the conversation cleanly. |
| Model mapping | Current Gemini web models `gemini-helium` (default, Medium thinking), `gemini-auto`, `gemini-neon`, `gemini-carbon`, each with `-low` / `-medium` / `-high` variants, plus compatibility aliases `gemini-3.6-flash`, `gemini-3.1-pro`, `gemini-pro-extended`, `gemini-2.5-pro`, `gemini-2.5-flash`. A live registry is discovered from the account (`otAQ7b` RPC, including thinking-level options); verified fallback ids cover accounts where Gemini reports only `Auto`. |
| Vision | OpenAI `image_url` parts (base64 `data:image/...;base64,...` URIs) are uploaded to Google's content-push endpoint and attached to the latest user turn. |
| Ephemeral chats | On by default. Requests use Gemini's temporary-chat flag so API calls do not clutter the Gemini sidebar history. |
| Session handling | `__Secure-1PSID` / `__Secure-1PSIDTS` cookies are detected/refreshed automatically. The relay uses the account of the open/recent Gemini tab (including school accounts at `/u/1`) and keeps its `/u/<n>` prefix on endpoints, batch RPCs and uploads; if no Gemini tab is open it falls back to the default `/app` session. Tokens come from the page context / `WIZ_global_data` or the tab's `/app` HTML. HTTP 400/401/403 and HTML login responses trigger one automatic token refresh + retry. |
| Multi-profile pool | Every Chrome profile that loads the extension joins the bridge. Requests are distributed round-robin, with failover when an extension errors before streaming starts or disconnects mid-flight. |
| Popup UI | Dark-mode status dashboard: bridge connection, port, Gemini session health, live request/active-model metrics, enable/disable toggle, ephemeral toggle, bridge URL editor, and one-click **Copy URL & key**. |

---

## Architecture

```
┌──────────────────────────────── Chrome (signed-in profile) ───────────────────────────────┐
│                                                                                           │
│  gemini.google.com tab                                                                    │
│  ┌──────────────────────┐   window.postMessage   ┌──────────────────────┐                  │
│  │ content/page.js      │ ─────────────────────▶ │ content/content.js   │                  │
│  │ MAIN world           │   SNlM0e / cfb2h /     │ isolated world       │                  │
│  │ WIZ_global_data +    │   FdrFJe / qKIAYe /    └──────────┬───────────┘                  │
│  │ inline bootstrap     │   TuX5cc                          │ chrome.runtime               │
│  └──────────────────────┘                                   ▼                              │
│                                              ┌─────────────────────────────────┐            │
│                                              │ background.js (MV3 service wk)  │            │
│                                              │  • session/token cache          │            │
│                                              │  • prompt + tool translation    │            │
│                                              │  • native fetch → StreamGenerate│────────────┼──▶ gemini.google.com
│                                              │  • incremental frame parser     │────────────┼──▶ content-push.googleapis.com
│                                              │  • SSE/tool/reasoning deltas    │            │
│                                              └────────────────┬────────────────┘            │
│                                                               │ WebSocket (heartbeat + auto-reconnect)
└───────────────────────────────────────────────────────────────┼───────────────────────────┘
                                                                ▼
┌──────────────────────────── Local Bridge (Node.js, zero deps) ────────────────────────────┐
│  http://localhost:8000                                                                   │
│   GET  /v1/models                                                                        │
│   POST /v1/chat/completions  ──▶ Bearer key check ──▶ round-robin pool ──▶ chat_request  │
│   WS   /ws/extension         ◀── hello_ack (syncs local API key)                          │
│   GET  /health                                                                           │
│   • SSE encoder / non-stream JSON assembler       • failover + timeout + cancel           │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

The extension never sends your Google cookies or session tokens to the bridge. Generation runs inside the browser's service worker; the bridge only sees OpenAI messages/tool schemas and generated deltas.

### Folder structure

```
.
├── extension/
│   ├── manifest.json
│   ├── background.js              # Service worker: WS client, session, jobs, streaming
│   ├── lib/
│   │   ├── constants.js           # Endpoints, model catalogue, status/error maps
│   │   ├── protocol.js            # Token extraction, length-prefixed frame parser, deltas
│   │   ├── models.js              # Live model discovery + alias resolution + headers
│   │   ├── prompt.js              # OpenAI messages/tools/images → Gemini prompt
│   │   ├── tool-filter.js         # Streaming <tool_call> interception and JSON parsing
│   │   └── gemini.js              # StreamGenerate / batchexecute / image upload
│   ├── content/
│   │   ├── page.js                # MAIN world: reads WIZ_global_data + inline tokens
│   │   └── content.js             # Isolated world: relays tokens, /app fallback
│   ├── popup/
│   │   ├── popup.html
│   │   ├── popup.css
│   │   └── popup.js
│   └── icons/                     # 16/32/48/128 PNGs + source SVG
├── bridge/
│   ├── server.js                  # Zero-dependency HTTP + RFC6455 WebSocket bridge
│   ├── package.json
│   └── .bridge-key                # Auto-generated on first run (gitignored)
├── examples/
│   └── curl-tests.sh              # Streaming, reasoning, tool-calling demos
├── tests/
│   ├── protocol.test.js
│   ├── translator.test.js
│   ├── bridge.test.js
│   └── e2e.mjs                   # Optional Playwright browser E2E test
├── package.json
└── README.md
```

---

## Requirements

- Google Chrome / Chromium **116 or newer** (MV3 module service worker + WebSocket keep-alive).
- **Node.js 18 or newer** (for the bridge; no npm install required).
- A Google account signed in at <https://gemini.google.com/app> in the Chrome profile where the extension is loaded.

---

## Installation

```bash
git clone https://github.com/DevillNotDevil/gemini-proxy-that-works.git
cd gemini-proxy-that-works
```

### 1. Start the local bridge

From the project root:

```bash
npm start
# or: node bridge/server.js
```

You should see:

```
  Gemini Relay Bridge v1.1.0
  ──────────────────────────────────────────────────────────
  OpenAI base URL   http://localhost:8000/v1
  Extension socket  ws://localhost:8000/ws/extension
  Health check      http://localhost:8000/health
  API key           sk-local-…
  ──────────────────────────────────────────────────────────
```

On first run the bridge generates a random `sk-local-…` key and stores it in `bridge/.bridge-key` (mode `0600`). Keep the terminal running.

Useful bridge options:

```bash
node bridge/server.js --port 8123
node bridge/server.js --host 0.0.0.0 --port 8000   # expose on LAN (not recommended without a key)
BRIDGE_API_KEY=sk-local-mykey node bridge/server.js
node bridge/server.js --no-auth                    # disable Bearer validation (localhost only)
node bridge/server.js --help
```

If you use a non-default port, update the extension's **Bridge address** in the popup (e.g. `ws://localhost:8123/ws/extension`).

### 2. Load the unpacked extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select the `extension/` folder from this project.
4. Pin **Gemini Relay** to the toolbar and open its popup. The bridge status should turn **Connected** within a second or two, and the API key is synced automatically over localhost WebSocket.
5. Make sure you are signed in at <https://gemini.google.com/app> in that same Chrome profile. If the popup says **Session expired**, click **Open Gemini** / **Sign in**, complete login, then click the refresh icon next to Gemini session.
6. Click **Copy URL & key** in the popup and paste the values into Cursor, Cline, OpenCode, Continue, or any OpenAI-compatible client:
   - **Base URL:** `http://localhost:8000/v1`
   - **API key:** the `sk-local-…` value shown in the popup (or `cat bridge/.bridge-key`).

> **Chrome must stay running** with the extension enabled; requests are executed in your browser session. Closing the bridge stops the HTTP API. The extension reconnects automatically after either restarts.

### 3. Verify

```bash
KEY=$(cat bridge/.bridge-key)
curl http://localhost:8000/v1/models -H "Authorization: Bearer $KEY"
```

```bash
curl -N http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [{"role": "user", "content": "Write a haiku about localhost."}]
  }'
```

Expected SSE shape:

```
data: {"id":"chatcmpl-…","object":"chat.completion.chunk","created":…,"model":"gemini-helium","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"id":"chatcmpl-…","object":"chat.completion.chunk",…,"choices":[{"index":0,"delta":{"content":"Local "},"finish_reason":null}]}

data: {"id":"chatcmpl-…","object":"chat.completion.chunk",…,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"chatcmpl-…","object":"chat.completion.chunk",…,"choices":[],"usage":{…}}

data: [DONE]
```

### 4. Use with OpenCode (preconfigured in this workspace)

The global OpenCode config (`~/.config/opencode/opencode.json`) has a `gemini-relay` provider pointing at `http://localhost:8000/v1` with the bridge key from `bridge/.bridge-key`:

```jsonc
{
  "providers": {
    "gemini-relay": {
      "name": "Gemini Relay (local Gemini web)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:8000/v1",
        "apiKey": "sk-local-…",
        "headerTimeout": 900000,
        "chunkTimeout": 300000
      },
      "compatibility": {
        "reasoningField": "reasoning_content",
        "streamUsage": true,
        "maxTokensField": "max_tokens"
      },
      "models": {
        "gemini-helium": { /* Default Medium thinking; variants low/medium/high */ },
        "gemini-auto": {},
        "gemini-neon": { /* variants low/medium/high */ },
        "gemini-carbon": { /* variants low/medium/high */ }
      }
    }
  }
}
```

Each model has `low`, `medium` and `high` variants that send `reasoning_effort` in the request body. Pick the provider in `/models`, or run:

```bash
opencode run --model gemini-relay/gemini-helium "Reply with exactly: relay ok"
opencode run --model gemini-relay/gemini-helium#high "Solve the bat and ball problem step by step."
opencode run --model 'gemini-relay/gemini-neon#high' "Read package.json and reply with only the project name."

# Vision: attach a PNG/JPEG/WebP image with --file
opencode run --model gemini-relay/gemini-helium --file ./photo.png "Describe this image in detail."
```

Vision was verified live through OpenCode and through the raw API: an attached test image (red circle, blue rectangle, yellow star, "HELLO 42") was correctly described, including its colors, shapes, and text.

The root default model in `opencode.json` was intentionally left unchanged. Keep the bridge running and the extension connected while using the provider. The provider entry was added with a timestamped backup of the previous config.

---

## API reference

### Authentication

Every `/v1/*` request requires one of:

```
Authorization: Bearer sk-local-…
X-API-Key: sk-local-…
```

If the bridge was started with `--no-auth` (or `BRIDGE_ALLOW_NO_AUTH=1`), no key is required. `/health` and `/` are always public and never reveal the key.

### `GET /v1/models`

Returns the available OpenAI-facing model ids (18 entries):

- Current web models: `gemini-helium` (default), `gemini-auto`, `gemini-neon`, `gemini-carbon`
- Thinking-level variants: `gemini-{helium,neon,carbon}-{low,medium,high}`
- Compatibility aliases: `gemini-3.6-flash`, `gemini-3.1-pro`, `gemini-pro-extended`, `gemini-2.5-pro`, `gemini-2.5-flash`

### `POST /v1/chat/completions`

Accepts the usual OpenAI Chat Completions fields: `model`, `messages`, `stream`, `stream_options.include_usage`, `tools`, `tool_choice`, `parallel_tool_calls`, legacy `functions` / `function_call`, `reasoning_effort` (also `reasoning.effort`, `thinking_level` or `thinkingLevel`), and message content parts (`text`, `image_url`). `n` must be `1` if provided.

**Thinking levels:** `low`, `medium`, and `high` (aliases `minimal`/`none` → low; `xhigh`/`max` → high) are mapped to Gemini web's wire codes `1`, `4`, and `2`. You can choose a level per request with `reasoning_effort`, or pin it in the model id (`gemini-helium-high`, `gemini-neon-medium`, …). `gemini-helium` defaults to **Medium**, matching the “Helium medium” picker state; `gemini-auto` leaves the choice to Google. Models that do not offer the requested level fall back to Low, as the Gemini web client does.

- `stream: false` → a standard `chat.completion` JSON response containing `choices[0].message` (`content`, optional `reasoning_content`, optional `tool_calls`) and `usage`.
- `stream: true` → `text/event-stream` with `chat.completion.chunk` events and a final `data: [DONE]`.
- The first SSE chunk carries `delta.role = "assistant"`. Reasoning chunks use `delta.reasoning_content`. Tool calls arrive as `delta.tool_calls` with `index`, `id`, `type`, `function.name`, `function.arguments`; the final chunk has `finish_reason: "tool_calls"`.
- `usage` is an estimate derived from character counts (`~4 chars/token`), because Gemini's web endpoint does not return token accounting. It is suitable for client display, not billing.
- Upstream errors use the OpenAI error envelope: `{"error":{"message","type","param","code"}}`. If a streaming error happens after bytes were sent, the bridge emits an SSE error payload and closes the stream.

### Model mapping

At session check the extension calls Gemini's `otAQ7b` (GetUserStatus) RPC and builds a live model registry for your account, including per-model thinking-level options from `body[24][1]`. Current browser accounts can report only `Auto` in that RPC even when the picker offers Helium; in that case the verified current fallback ids below are used, with a live Gemini-compatible request layout (99-slot payload, slot 49, `inner[79] = mode`, `inner[80] = thinking code`) rather than the retired 2.5/3.x layout.

| OpenAI model id | Family / default thinking | Fallback internal id | Mode | Thinking code (Low/Med/High) |
| --- | --- | --- | --- | --- |
| `gemini-helium` **(default)** | Helium / Medium | `56fdd199312815e2` | 1 | 1 / 4 / 2 |
| `gemini-auto` | Auto / Google decides | `cf41b0e0dd7d53e5` | 6 | 1 |
| `gemini-neon` | Neon / Medium (paid plans) | `e6fa609c3fa255c0` | 3 | 1 / 4 / 2 |
| `gemini-carbon` | Carbon / Medium (Ultra) | `95a4c0abcba24364` | 8 | 1 / 4 / 2 (extra Carbon slots) |
| `gemini-3.6-flash` | compat → live Helium / Medium | `gemini-2-5-flash` | 1 | 1 |
| `gemini-3.1-pro` | compat → live Neon or Helium / Medium | `9d8ca3786ebdfbea` | 3 | 1 |
| `gemini-pro-extended` | compat → live Neon or Helium / High | `9d8ca3786ebdfbea` | 3 | 2 |
| `gemini-2.5-pro` | compat → live Neon or Helium / Medium | `gemini-2-5-pro` | 3 | 1 |
| `gemini-2.5-flash` | compat → live Helium / Low | `gemini-2-5-flash` | 1 | 1 |

Gemini 4-class models (Helium, Auto, Neon, Carbon) get request slot `49 = 40`; Carbon additionally sets slots `6:[1]`, `30:[]`, `68:2`, `83:1`, `91:1`, `96:1`, `98:1`. The selected model and its resolved internal parameters are printed in the bridge log for every request, for example:

```
[chat] chatcmpl-… → gemini-helium-high (56fdd199312815e2, mode=1, think=2, slot49=yes) via … [fallback] discovered=1
```

Gemini changes its internal roster regularly. Live discovery always takes precedence when the account exposes models; the compatibility aliases route to live Helium/Neon rather than retiring to old numeric models.

**Request schema:** Gemini's current web client (captured December 2026) sends a 99-slot payload with a random 32-hex request id in `inner[4]`, extended capabilities in `inner[30]`/`inner[22]`, `inner[49] = 0`, and a selector header carrying language, extended capabilities, build label, timestamp/timezone and client-session UUID. This schema is required for education/Workspace accounts: sending `inner[49] = 40` makes those accounts answer error `1061`, while omitting the request id falls back to Auto. Gemini Relay uses the current web schema for every request.

**Multi-account profiles:** open the Gemini tab for the account you want and use it. The relay reads that tab's tokens and account prefix (`/u/1` for a secondary account, bare `/app` for the default account), so:
- open the school account tab → requests use the school account's quota/models (for example `gemini-neon`),
- open the personal tab (or close Gemini tabs) → requests use the default account,
- the popup's live-discovered model count confirms which account is active (three models on the school account vs one on the personal account in the reference setup).

On the school account tested, `gemini-neon` / `gemini-neon-high` handled tool-calling agent prompts correctly, while Helium refused some long agentic prompts in Thai; prefer `gemini-neon` for coding agents on accounts where it is offered.

### Tools and multi-turn agent loops

When `tools` are present (and `tool_choice` is not `"none"`), the extension appends a strict tool protocol to the prompt:

```
<tool_call>{"name": "get_weather", "arguments": {"city": "Paris"}}</tool_call>
```

While Gemini streams, a filter withholds a small rolling suffix so a partial `<tool_call>` tag is never emitted as content. Completed calls are parsed, validated as JSON objects, and returned in OpenAI format. Because Gemini often emits multi-line file contents in tool arguments, the parser leniently repairs literal newlines/tabs inside strings, unescaped double quotes, trailing commas, markdown fences, double-encoded `arguments` strings and concatenated call objects. If a tool call still cannot be parsed, the extension holds back reasoning and start-of-stream, appends a JSON-correction instruction, and retries before anything reaches the API client. Similarly, if a tools-enabled reply claims Gemini has no editing/shell tools (a failure mode that can spread through conversation history after one failed edit), the reply is withheld and retried with a tool-availability correction; the final tool reminder also tells the model to disregard earlier “I have no tools” claims and to re-read the file and retry failed edits. On the next request, include the assistant's `tool_calls` message and a `role: "tool"` message with `tool_call_id`; they are rendered into the transcript as `<tool_call>…</tool_call>` and `[TOOL RESULT …]` blocks so the model can continue the loop.

`tool_choice` values:

- `"auto"` (default) — the model decides whether to call tools.
- `"none"` — tools are not injected at all; the request behaves like a normal chat.
- `"required"` — the prompt insists on at least one tool call.
- `{"type":"function","function":{"name":"…"}}` or a legacy string name — insists on that tool.

### Images (vision)

Send OpenAI-style content parts:

```json
{
  "model": "gemini-helium",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "What is in this image?" },
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw0KGgo..." } }
      ]
    }
  ]
}
```

- Images are taken from the **latest user message** (up to 8 images, 5 MB each; HTTP request bodies are capped at 64 MB). Earlier-turn images are noted as omitted in the text transcript.
- Each image is uploaded to `https://content-push.googleapis.com/upload` from inside the extension and attached to the Gemini request. Data URIs are the recommended, reliable format. Remote `http(s)` URLs are attempted and work when the host allows the extension to fetch them; otherwise use a data URI.
- Supported MIME types include PNG, JPEG, WebP, GIF, HEIC/HEIF, AVIF, and BMP.

### Ephemeral chats

**Ephemeral chats** is enabled by default in the popup. It sets the temporary-chat flag in the Gemini request so the conversation is not stored in the Gemini sidebar history. Toggle it off if you want API calls saved in your Gemini account history. The relay always sends the full conversation as a self-contained text transcript, so API requests remain stateless either way.

### Multi-profile pooling

Open Chrome with another profile, load the same unpacked extension, and make sure it points at the same bridge. Each profile connects as a separate client. The bridge picks clients round-robin and:

- retries another profile when a request fails before any data is committed (auth expiry, temporary Gemini error, usage limit, disconnect),
- does not retry deterministic client errors (`400` model/request errors),
- emits an SSE error if a stream breaks after headers/chunks were already sent,
- cancels the extension job if the HTTP client disconnects or the bridge times out (10 minutes by default; configurable via `requestTimeoutMs` when embedding `createBridgeServer`).

The popup's **Requests** counter and **Active model** reflect the live state of that extension instance.

---

## `curl` demos

The same commands are in [`examples/curl-tests.sh`](examples/curl-tests.sh).

Set up:

```bash
KEY=$(cat bridge/.bridge-key)
BASE=http://localhost:8000/v1
```

### 1. Streaming + usage + reasoning

Use `gemini-helium-high` (or `gemini-helium` with `"reasoning_effort":"high"`) for High thinking; any model emits thinking blocks when Google exposes them:

```bash
curl -N "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium-high",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [
      { "role": "user", "content": "A bat and a ball cost $1.10 total. The bat costs $1.00 more than the ball. How much does the ball cost? Think it through, then answer." }
    ]
  }'
```

Look for chunks with `"reasoning_content":"…"` (Gemini Helium High streams a thinking summary there) before `"content":"…"`, then `finish_reason:"stop"`, a usage chunk, and `data: [DONE]`. A Medium/Low request is `"model":"gemini-helium"` (default Medium) or `"model":"gemini-helium-low"`.

### 2. Non-streaming

```bash
curl "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "stream": false,
    "messages": [{ "role": "user", "content": "Reply with exactly: relay ok" }]
  }'
```

### 3. Tool calling (streaming)

```bash
curl -N "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "stream": true,
    "messages": [
      { "role": "user", "content": "What is the weather in Paris right now? You must use the get_weather tool." }
    ],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "get_weather",
          "description": "Get the current weather for a city",
          "parameters": {
            "type": "object",
            "properties": {
              "city": { "type": "string", "description": "City name" }
            },
            "required": ["city"]
          }
        }
      }
    ],
    "tool_choice": "auto"
  }'
```

Expected tail:

```
data: {...,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_…","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"}}]},"finish_reason":null}]}

data: {...,"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

data: [DONE]
```

### 4. Tool result follow-up (multi-turn agent loop)

Continue the loop by sending the assistant tool call and the tool result back:

```bash
curl -N "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "stream": true,
    "messages": [
      { "role": "user", "content": "What is the weather in Paris right now?" },
      {
        "role": "assistant",
        "content": null,
        "tool_calls": [
          {
            "id": "call_123",
            "type": "function",
            "function": { "name": "get_weather", "arguments": "{\"city\":\"Paris\"}" }
          }
        ]
      },
      { "role": "tool", "tool_call_id": "call_123", "name": "get_weather", "content": "{\"temp_c\": 21, \"condition\": \"clear\"}" }
    ],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "get_weather",
          "parameters": {
            "type": "object",
            "properties": { "city": { "type": "string" } },
            "required": ["city"]
          }
        }
      }
    ]
  }'
```

### 5. Image input

```bash
curl -N "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "stream": true,
    "messages": [
      {
        "role": "user",
        "content": [
          { "type": "text", "text": "Describe this image in one sentence." },
          { "type": "image_url", "image_url": { "url": "data:image/png;base64,PLACEHOLDER_BASE64" } }
        ]
      }
    ]
  }'
```

---

## Testing

```bash
npm test
```

The suite (58 tests) covers protocol parsing, token extraction, account-prefix handling, delta/flicker handling, thinking-block array shapes, current 99-slot request building, canned-failure suppression, tool-call stream filtering and lenient JSON repair, no-tool hallucination detection, prompt/tool formatting, live model + thinking-level discovery, Helium/Neon/Carbon resolution, and the bridge over real HTTP + WebSocket connections (streaming, non-streaming, tool calls, auth, validation, round-robin, failover, disconnect recovery, timeouts, and cancellation). The Playwright E2E test additionally exercises Helium fallback + Medium thinking, canned-failure retry, malformed-tool-JSON retry with correction, no-tool-hallucination retry, and the popup/disable flow against mocked Gemini endpoints.

> The test suite uses Node's built-in `WebSocket` client, so run it on **Node.js 22+**. The bridge itself has no such requirement and runs on Node.js 18+.

### Optional end-to-end browser test

[`tests/e2e.mjs`](tests/e2e.mjs) loads the real unpacked extension into Chromium (using Playwright) and mocks Gemini's web endpoints to verify the complete pipeline: popup-to-bridge WebSocket pairing, token extraction (default `/app` session + page fallback), model discovery, non-streaming and SSE completions, Helium fallback + Medium thinking, reasoning, tool-call interception and follow-up, image upload, auth refresh, canned-failure retry, counters, copy, and the proxy toggle.

```bash
npm install --no-save playwright-core
npx playwright-core install chromium
npm run test:e2e
```

It was used during development to verify the pipeline end-to-end; it is not needed to run the extension.

---

## Security notes

- The bridge binds to **`127.0.0.1`** by default and requires a random local API key. Only use `--no-auth` or `--host 0.0.0.0` on networks you trust.
- The WebSocket endpoint accepts extension origins (`chrome-extension://…`) and loopback origins; ordinary web page origins are rejected during the upgrade. The API key is sent to the extension over this localhost WebSocket so setup is one click. Treat local processes on your machine as trusted: a local process could connect without an Origin header and read the key from the handshake.
- Google cookies and `SNlM0e`/`cfb2h`/`FdrFJe` tokens stay inside the extension. Rotate your Google session by signing out/in if you suspect compromise.
- Do not expose the bridge directly to the public internet. If you need remote access, put it behind an authenticated tunnel/reverse proxy and a strong `BRIDGE_API_KEY`.
- The extension needs host access to `gemini.google.com`, `*.google.com`, `content-push.googleapis.com`, and localhost. It does not request `<all_urls>`.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Popup: **Disconnected** | Start `npm start`, confirm the bridge URL/port matches the popup, click the reconnect icon. The bridge logs extension connections. |
| `503 no_extension_connected` | Load the extension in Chrome, keep Chrome open, check the popup says **Connected** and the proxy toggle is on. |
| `503 proxy_disabled` | Enable the toggle in the popup (or connect another enabled Chrome profile). |
| **Session expired** | Open <https://gemini.google.com/app>, sign in, send one normal message if prompted, then click the refresh icon in the popup. |
| `gemini_auth_expired` / HTTP 401 | Same as above. The extension already tried refreshing tokens from the live tab and `/app` once. |
| `model_unavailable` / `model_not_found` / `model_unsupported` | Your account may not have that model tier. Use `gemini-helium` (available on every plan; the picker may show it as “Helium medium”), or pick a model your Gemini picker actually offers. The popup shows the discovered-model count, and the bridge log prints the resolved internal model. |
| `429 gemini_usage_limit` | Gemini web quota for that account/model is exhausted. Wait for reset, switch models, or add another Chrome profile to the pool. |
| `tool_call_parse_error` | Gemini produced malformed tool-call JSON. Retry, or simplify the tool schema/prompt. |
| Port 8000 already in use | `node bridge/server.js --port 8123`, then set `ws://localhost:8123/ws/extension` in the popup. |
| Image upload fails | Use a base64 data URI under 5 MB; remote image hosts may block extension fetches. |
| Streaming stops / stream error | Google occasionally suspends web streams. Retry; check the bridge/extension logs. |
| Changed extension code | Go to `chrome://extensions` and click the reload icon on Gemini Relay, then reopen the popup. |

---

## Design notes & limitations

- **Single-turn transport:** Gemini's `StreamGenerate` takes one prompt, so multi-turn OpenAI conversations are flattened into a labeled transcript (`[SYSTEM INSTRUCTIONS]`, `[CONVERSATION]`, `[USER]`, `[ASSISTANT]`, `[TOOL RESULT]`). A plain single user message is sent verbatim.
- **Reasoning content:** Only models/accounts that expose Gemini thinking blocks produce `reasoning_content`. Helium with High thinking (and the compatibility `gemini-pro-extended` / `gemini-neon-high`) was observed returning a short thinking summary in `reasoning_content` while the detailed chain stays in `content`. Availability and depth depend on the Google account tier and the thinking level chosen.
- **Canned failure replies:** Gemini occasionally answers with HTTP 200 and a fixed failure sentence. The extension detects these, withholds them from the stream, and retries the generation up to three times before surfacing a `502 gemini_failed` error. A blank HTTP 200 or temporary error code `1013`/`1030` is retried the same way. Nothing is committed to the API client until the first visible token.
- **Token counts are estimates.** Gemini's web endpoint does not expose exact prompt/completion token usage.
- **No PDFs/audio/video:** This version accepts text and image inputs only.
- **No stop sequences / logprobs / n>1 / logit_bias:** Unsupported fields are ignored; `n` other than `1` returns `400`.
- **Internal API drift:** `StreamGenerate`, model discovery, and token names are reverse-engineered web endpoints. If Google changes them, update the protocol layer in `extension/lib/protocol.js` and `extension/lib/gemini.js`.

---

## License

Gemini Relay's code and documentation are licensed under the
[GNU General Public License v3.0](LICENSE) (GPL-3.0-only). In plain terms: use
it, change it, share it, even commercially. If you hand copies of it (or
something built from it) to other people, they get the same freedoms, which
means you pass along the source and keep the license and notices.

Running it yourself, on your own machine or your own server, doesn't oblige you
to do anything. The questions people ask most are answered in
[FAQ-LICENSING.md](FAQ-LICENSING.md).

Things that aren't covered by that license:

- **Gemini, Google, Chrome and Brave** are trademarks of their respective
  owners; this project is not affiliated with or endorsed by them.
- **Protocol references** (magpie-community/plugins, exelite-dev/Free-Gemini-pro-API,
  HanaokaYuzu/Gemini-API) keep their own licenses. No third-party runtime code is
  bundled. See [NOTICE](NOTICE) for attribution details.

Want to contribute? See [CONTRIBUTING.md](CONTRIBUTING.md). Need different
terms, for example to build this into a closed-source product? See
[ALTERNATIVE-LICENSING.md](ALTERNATIVE-LICENSING.md).
