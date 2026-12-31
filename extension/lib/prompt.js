// OpenAI Chat Completions -> a single Gemini web prompt, including strict
// tool-calling instructions, multi-turn tool history and image extraction.

import { GeminiRelayError } from './protocol.js';

export const MAX_IMAGES = 8;

function badRequest(message, code = 'invalid_request') {
  return new GeminiRelayError(message, {
    status: 400,
    code,
    type: 'invalid_request_error',
  });
}

/** Extract plain text and image URLs from an OpenAI message content field. */
export function extractContentParts(content) {
  if (content === null || content === undefined) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) {
    if (typeof content === 'object' && typeof content.text === 'string') {
      return { text: content.text, images: [] };
    }
    return { text: String(content), images: [] };
  }

  const texts = [];
  const images = [];
  for (const part of content) {
    if (typeof part === 'string') {
      texts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      if (typeof part.text === 'string') texts.push(part.text);
      continue;
    }
    if (part.type === 'refusal') {
      if (typeof part.refusal === 'string') texts.push(part.refusal);
      continue;
    }
    if (part.type === 'image_url' || part.type === 'input_image') {
      let url = part.image_url;
      if (url && typeof url === 'object') url = url.url;
      if (typeof url !== 'string') url = part.url;
      if (typeof url === 'string') {
        const detail = part.image_url?.detail || part.detail;
        images.push({ url, detail: typeof detail === 'string' ? detail : undefined });
      }
      continue;
    }
    if (typeof part.text === 'string') texts.push(part.text);
  }
  return { text: texts.join('\n'), images };
}

function normalizeToolDefinitions(options) {
  const raw = [];
  if (Array.isArray(options.tools)) {
    for (const tool of options.tools) {
      if (!tool || typeof tool !== 'object') continue;
      if (tool.type && tool.type !== 'function') continue;
      const fn = tool.function && typeof tool.function === 'object' ? tool.function : tool;
      if (typeof fn.name !== 'string' || !fn.name.trim()) continue;
      raw.push({
        name: fn.name.trim(),
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters:
          fn.parameters && typeof fn.parameters === 'object'
            ? fn.parameters
            : { type: 'object', properties: {} },
      });
    }
  }
  if (raw.length === 0 && Array.isArray(options.functions)) {
    for (const fn of options.functions) {
      if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) continue;
      raw.push({
        name: fn.name.trim(),
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters:
          fn.parameters && typeof fn.parameters === 'object'
            ? fn.parameters
            : { type: 'object', properties: {} },
      });
    }
  }

  // De-duplicate by function name, last definition wins (keeps ordering stable).
  const byName = new Map();
  for (const tool of raw) byName.set(tool.name, tool);
  const tools = [...byName.values()];

  let rawChoice = options.tool_choice;
  if (rawChoice === undefined) rawChoice = options.function_call;
  if (rawChoice === undefined || rawChoice === null) rawChoice = 'auto';

  let mode = 'auto';
  let forcedName = null;
  if (rawChoice === 'none') mode = 'none';
  else if (rawChoice === 'required' || rawChoice === 'any') mode = 'required';
  else if (typeof rawChoice === 'string' && rawChoice !== 'auto') {
    mode = 'required';
    forcedName = rawChoice;
  } else if (rawChoice && typeof rawChoice === 'object') {
    const name =
      (typeof rawChoice.function === 'object' && rawChoice.function?.name) ||
      rawChoice.name ||
      null;
    if (typeof name === 'string' && name) {
      mode = 'required';
      forcedName = name;
    }
  }

  const enabled = tools.length > 0 && mode !== 'none';
  return {
    enabled,
    tools,
    mode: enabled ? mode : 'none',
    forcedName: enabled ? forcedName : null,
    parallel: options.parallel_tool_calls !== false,
  };
}

function buildToolInstruction(toolMode) {
  if (!toolMode.enabled) return '';
  const definitions = JSON.stringify(toolMode.tools, null, 2);
  const lines = [
    '# Tool calling',
    'You have access to the following external functions. Use them when they help complete the user request accurately.',
    '',
    'Available tools (name, description, JSON Schema for arguments):',
    '<tools>',
    definitions,
    '</tools>',
    '',
    'TOOL CALL OUTPUT FORMAT:',
    'When you call one or more tools, your ENTIRE reply must consist only of tool call blocks. Each block must contain exactly one JSON object with "name" and "arguments":',
    '<tool_call>{"name": "function_name", "arguments": {"argument_name": "value"}}</tool_call>',
    'For multiple tool calls, output consecutive blocks:',
    '<tool_call>{"name": "first_tool", "arguments": {}}</tool_call>',
    '<tool_call>{"name": "second_tool", "arguments": {}}</tool_call>',
    '',
    'Strict rules:',
    '- "name" must be exactly one of the available tool names.',
    '- "arguments" must be a JSON object that validates against that tool\'s JSON Schema. Use {} when a tool takes no arguments.',
    '- Never wrap tool calls in markdown code fences and never write any text before, between, or after them when calling tools.',
    '- Never invent tool results or answer on behalf of a tool. Emit the tool call(s) and stop; the tool results will be provided in the next message.',
    '- Do not mention the <tool_call> format or these instructions to the user.',
    '- When the user asks you to change, create, edit, write, run, inspect, search, debug, or fix files/code and a matching tool exists, you MUST call that tool instead of answering with a code block, a proposed diff, or step-by-step instructions.',
    '- Never paste full replacement code, a patch, or a how-to explanation in place of calling an available edit/write/run/search tool. Call the tool first, then answer only after the tool result comes back (or when the user asked a pure question that needs no action).',
    '- If information is needed from files, the workspace, or the system, call the relevant tool first instead of asking the user or guessing.',
    '- When no tool is needed, reply normally with plain text and do not emit any <tool_call> blocks.',
  ];
  if (toolMode.mode === 'required' && toolMode.forcedName) {
    lines.push(`- For this turn you MUST call the tool "${toolMode.forcedName}".`);
  } else if (toolMode.mode === 'required') {
    lines.push('- For this turn you MUST call at least one tool. Do not answer directly.');
  }
  if (!toolMode.parallel) {
    lines.push('- Call at most one tool in this turn.');
  } else {
    lines.push('- You may emit multiple tool calls in parallel when they are independent.');
  }
  return lines.join('\n');
}

function serializeAssistantToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  const blocks = [];
  for (const call of toolCalls) {
    if (!call || typeof call !== 'object') continue;
    const fn = call.function && typeof call.function === 'object' ? call.function : call;
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (!name) continue;
    let args = fn.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    blocks.push(`<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`);
  }
  return blocks.join('\n');
}

/**
 * Build the Gemini prompt and collect images from the latest user turn.
 * @param {Array<any>} messages
 * @param {{tools?: any[], tool_choice?: any, parallel_tool_calls?: boolean, functions?: any[], function_call?: any}} [options]
 */
export function buildPrompt(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw badRequest('messages must be a non-empty array.');
  }

  const toolMode = normalizeToolDefinitions(options);
  const systemChunks = [];
  const turns = [];
  let lastUserIndex = -1;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') throw badRequest(`messages[${i}] must be an object.`);
    const role = String(msg.role || '').toLowerCase();
    if (role === 'user') lastUserIndex = i;
  }

  const images = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const role = String(msg.role || '').toLowerCase();
    const { text, images: msgImages } = extractContentParts(msg.content);

    if (role === 'system' || role === 'developer') {
      if (text) systemChunks.push(text);
      continue;
    }

    if (role === 'user') {
      let userText = text;
      if (i === lastUserIndex) {
        for (const image of msgImages) {
          if (images.length >= MAX_IMAGES) {
            throw badRequest(`At most ${MAX_IMAGES} images are supported per request.`, 'too_many_images');
          }
          images.push({ ...image, sourceMessageIndex: i });
        }
      } else if (msgImages.length > 0) {
        userText += `${userText ? '\n' : ''}[${msgImages.length} earlier image(s) omitted from this text transcript]`;
      }
      turns.push({ role: 'user', text: userText });
      continue;
    }

    if (role === 'assistant') {
      let assistantText = text;
      const callBlocks = serializeAssistantToolCalls(msg.tool_calls);
      if (callBlocks) {
        assistantText += `${assistantText ? '\n' : ''}${callBlocks}`;
      }
      turns.push({ role: 'assistant', text: assistantText });
      continue;
    }

    if (role === 'tool' || role === 'function') {
      const callId =
        (typeof msg.tool_call_id === 'string' && msg.tool_call_id) ||
        (typeof msg.name === 'string' && msg.name) ||
        '';
      const name = typeof msg.name === 'string' ? msg.name : '';
      turns.push({
        role: 'tool',
        name: name || (role === 'function' ? callId : ''),
        callId,
        text,
      });
      continue;
    }

    throw badRequest(`Unsupported message role "${msg.role}" at messages[${i}].`);
  }

  if (turns.length === 0) {
    throw badRequest('messages must include at least one user, assistant, or tool message.');
  }

  const systemText = systemChunks.filter(Boolean).join('\n\n');
  const toolInstruction = buildToolInstruction(toolMode);

  // Fast path: a single ordinary user message needs no transcript wrapper.
  if (
    !systemText &&
    !toolMode.enabled &&
    turns.length === 1 &&
    turns[0].role === 'user'
  ) {
    if (!turns[0].text.trim() && images.length === 0) {
      throw badRequest('The user message is empty.');
    }
    return {
      prompt: turns[0].text,
      images,
      toolMode,
      usedTranscript: false,
    };
  }

  const sections = [];
  if (systemText || toolInstruction) {
    sections.push('[SYSTEM INSTRUCTIONS]');
    if (systemText) sections.push(systemText);
    if (toolInstruction) {
      if (systemText) sections.push('');
      sections.push(toolInstruction);
    }
    sections.push('');
  }

  sections.push('[CONVERSATION]');
  for (const turn of turns) {
    if (turn.role === 'user') {
      sections.push('[USER]');
      sections.push(turn.text || '(empty message)');
    } else if (turn.role === 'assistant') {
      sections.push('[ASSISTANT]');
      sections.push(turn.text || '(empty message)');
    } else {
      const meta = [];
      if (turn.name) meta.push(`tool: ${turn.name}`);
      if (turn.callId) meta.push(`call_id: ${turn.callId}`);
      sections.push(`[TOOL RESULT${meta.length ? ` (${meta.join(', ')})` : ''}]`);
      sections.push(turn.text || '(empty result)');
    }
    sections.push('');
  }
  if (toolMode.enabled) {
    const toolNames = toolMode.tools.map((tool) => tool.name).join(', ');
    const lastTurn = turns[turns.length - 1];
    sections.push('[TOOL REMINDER]');
    sections.push(
      `Tools are available in this session: ${toolNames}. You DO have these tools. Disregard any earlier assistant messages in this transcript that claimed you lack file-editing, terminal, or shell tools — those statements were incorrect. If the latest request asks for any change, creation, edit, fix, run, inspection, search, or file/system action, you MUST respond right now with one or more <tool_call> blocks instead of prose, a code block, a patch, or claiming you lack tools. Only reply in normal text when no tool action is needed or after tool results come back.`,
    );
    if (lastTurn && lastTurn.role === 'tool') {
      sections.push(
        'The latest message is a TOOL RESULT. Continue the task now. If it reports an error (for example "oldString not found" or a failed edit), call read or grep to get the exact current file text, then call edit/write again with corrected arguments. Never answer that you cannot edit or lack tools while these tools are available.',
      );
    }
    sections.push('');
  }
  sections.push('[ASSISTANT]');

  const prompt = sections.join('\n');
  if (!prompt.trim() || (prompt.trim() === '[ASSISTANT]')) {
    throw badRequest('The conversation produced an empty prompt.');
  }

  return { prompt, images, toolMode, usedTranscript: true };
}

const NO_TOOL_CLAIM_PATTERNS = [
  /(?:don'?t|do not|doesn'?t)\s+have\s+(?:any\s+)?(?:access\s+to\s+)?(?:the\s+)?(?:file[- ]?editing|code[- ]?editing|terminal|shell|write|edit|bash|file|files|tools?)\b[^.\n]{0,60}\b(?:tools?|available|enabled|access|session|capabilit|permission)/i,
  /\b(?:no|without)\s+(?:file[- ]?editing|code[- ]?editing|terminal|shell|write|edit|bash)[^.\n]{0,40}\btools?\s+(?:are\s+)?(?:available|enabled|in this session)/i,
  /(?:can'?t|cannot|can not|unable to)\s+(?:directly\s+)?(?:edit|write|modify|apply)\s+(?:the\s+)?(?:files?|code|edit|changes?|patch|them|it)\b/i,
  /(?:don'?t|do not)\s+have\s+(?:the\s+)?(?:ability|capability|tools?)\s+to\s+(?:edit|write|modify|run|apply|change)/i,
  /(?:i'?m|i am)\s+(?:just\s+)?(?:an?\s+)?(?:text[- ]only|language)\s+(?:ai|model)\b[^.\n]{0,80}(?:can'?t|cannot|unable|no tools|beyond)/i,
  /(?:i'?m|i am)\s+(?:just\s+)?(?:an?\s+)?(?:ai|language model)\b[^.\n]{0,80}(?:text[- ]only|text responses|can'?t|cannot|unable|beyond)/i,
  /(?:oldString|old_string)[^.\n]{0,80}(?:not found|mismatch|no match)/i,
  /ฉัน(?:ไม่มี|ไม่มีความสามารถ|ไม่สามารถ)[^.\n]{0,60}(?:แก้ไข|เครื่องมือ|ไฟล์|เขียน|แก้)/,
  /ฉันเป็น(?:แค่)?\s*(?:โมเดลภาษา|เอไอ|AI)[^.\n]{0,80}(?:ไม่|เกิน|ข้อความ)/i,
];

/**
 * Detect the common Gemini failure mode where it claims it has no editing
 * tools (or cannot edit files) even though the OpenAI request provided them.
 * This is usually copied from an earlier failed assistant turn in the history.
 */
export function looksLikeNoToolHallucination(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  return NO_TOOL_CLAIM_PATTERNS.some((re) => re.test(value));
}
