#!/usr/bin/env bash
# Gemini Relay curl demos: models, streaming + reasoning + usage, and tool calling.
# Usage: ./examples/curl-tests.sh [base-url] [api-key]
# By default the key is read from bridge/.bridge-key (or $GEMINI_RELAY_KEY).
set -u

BASE="${1:-http://localhost:8000/v1}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY="${2:-${GEMINI_RELAY_KEY:-}}"
if [ -z "$KEY" ] && [ -f "$ROOT/bridge/.bridge-key" ]; then
  KEY="$(tr -d '\n' < "$ROOT/bridge/.bridge-key")"
fi
if [ -z "$KEY" ]; then
  echo "No API key found. Start the bridge once or pass it as the second argument." >&2
  exit 1
fi

hr() { printf '\n\033[36m── %s ─────────────────────────────────────\033[0m\n' "$1"; }

hr "1. List models"
curl -sS "$BASE/models" -H "Authorization: Bearer $KEY"
printf '\n'

hr "2. Streaming + reasoning + usage (gemini-helium-high)"
# Look for delta.reasoning_content chunks, then delta.content chunks,
# a usage-only chunk (include_usage), and the final data: [DONE].
curl -sS -N "$BASE/chat/completions" \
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
printf '\n'

hr "3. Non-streaming completion (gemini-helium)"
curl -sS "$BASE/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "stream": false,
    "messages": [{ "role": "user", "content": "Reply with exactly: relay ok" }]
  }'
printf '\n'

hr "4. Tool calling, streaming (get_weather)"
# Look for delta.tool_calls with function.name "get_weather", then
# finish_reason "tool_calls" and data: [DONE]. Raw <tool_call> tags never appear.
curl -sS -N "$BASE/chat/completions" \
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
printf '\n'

hr "5. Tool result follow-up (multi-turn agent loop)"
curl -sS -N "$BASE/chat/completions" \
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
      {
        "role": "tool",
        "tool_call_id": "call_123",
        "name": "get_weather",
        "content": "{\"temp_c\": 21, \"condition\": \"clear\"}"
      }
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
printf '\n'
