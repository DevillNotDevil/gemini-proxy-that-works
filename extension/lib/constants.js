// Shared constants for the Gemini Relay extension. Keep this file free of
// browser-extension globals so it can also be imported by Node unit tests.

export const VERSION = '1.1.0';
export const CLIENT_NAME = 'Gemini Relay';

export const BRIDGE_DEFAULT_URL = 'ws://localhost:8000/ws/extension';
export const BRIDGE_WS_PATH = '/ws/extension';
export const DEFAULT_MODEL = 'gemini-helium';

/** Gemini web endpoints (internal, reverse-engineered web client API). */
export const GEMINI = Object.freeze({
  ORIGIN: 'https://gemini.google.com',
  APP: 'https://gemini.google.com/app',
  GENERATE:
    'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate',
  BATCH_EXEC: 'https://gemini.google.com/_/BardChatUi/data/batchexecute',
  UPLOAD: 'https://content-push.googleapis.com/upload',
  ROTATE_COOKIES: 'https://accounts.google.com/RotateCookies',
  DEFAULT_PUSH_ID: 'feeds/mcudyrk2a4khkz',
  DEFAULT_LANGUAGE: 'en',
  RPC_GET_USER_STATUS: 'otAQ7b',
});

export const DEFAULT_METADATA = Object.freeze([
  '',
  '',
  '',
  null,
  null,
  null,
  null,
  null,
  null,
  '',
]);

/**
 * OpenAI-facing model catalogue.
 *
 * The Gemini web picker currently uses element names: Auto, Helium, Neon and
 * Carbon (with Low/Medium/High thinking levels where supported). The older
 * numeric aliases (gemini-3.6-flash, gemini-3.1-pro, ...) are kept for
 * compatibility and map to a matching live model when possible.
 *
 * `legacy` holds the fallback internal selection used when the account's live
 * registry cannot be discovered. The live `otAQ7b` registry is always
 * preferred: aliases are matched against the real models offered to the
 * signed-in account, including per-model thinking levels.
 */
const BASE_MODELS = [
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    description: 'Current fast everyday Gemini web model. Defaults to Medium thinking.',
    family: 'helium',
    version: null,
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'medium',
    thinkingLevels: ['low', 'medium', 'high'],
    aliases: ['gemini-helium', 'helium', 'gemini-4-hydrogen', 'hydrogen'],
    legacy: { modelId: '56fdd199312815e2', mode: 1, think: 4, slot49: true },
  },
  {
    id: 'gemini-auto',
    label: 'Gemini Auto',
    description: 'Let Gemini automatically pick the model and thinking level for each prompt.',
    family: 'auto',
    version: null,
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'low',
    thinkingLevels: null,
    aliases: ['gemini-auto', 'auto'],
    legacy: { modelId: 'cf41b0e0dd7d53e5', mode: 6, think: 1, slot49: true },
  },
  {
    id: 'gemini-neon',
    label: 'Gemini Neon',
    description: 'Frontier-level Gemini model for deeper analysis and complex workflows (paid plans).',
    family: 'neon',
    version: null,
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'medium',
    thinkingLevels: ['low', 'medium', 'high'],
    aliases: ['gemini-neon', 'gemini-4-neon', 'neon'],
    legacy: { modelId: 'e6fa609c3fa255c0', mode: 3, think: 4, slot49: true },
  },
  {
    id: 'gemini-carbon',
    label: 'Gemini Carbon',
    description: 'Strongest Gemini model for advanced coding and hard problems (Google AI Ultra).',
    family: 'carbon',
    version: null,
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'medium',
    thinkingLevels: ['low', 'medium', 'high'],
    aliases: ['gemini-carbon', 'gemini-4-carbon', 'carbon'],
    legacy: { modelId: '95a4c0abcba24364', mode: 8, think: 4, slot49: true, carbon: true },
  },
  {
    id: 'gemini-3.6-flash',
    label: 'Gemini 3.6 Flash (compat)',
    description: 'Compatibility alias. Maps to the closest live fast model (Helium when available).',
    family: 'flash',
    version: '3.6',
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'medium',
    thinkingLevels: null,
    aliases: ['gemini-3.6-flash', 'gemini-3.6', '3.6-flash', '3.6', 'gemini-flash-latest'],
    legacy: { modelId: 'gemini-2-5-flash', capacity: 1, mode: 1, think: 1, slot49: false },
  },
  {
    id: 'gemini-3.1-pro',
    label: 'Gemini 3.1 Pro (compat)',
    description: 'Compatibility alias. Maps to the closest live pro model (Neon, then Helium).',
    family: 'pro',
    version: '3.1',
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'medium',
    thinkingLevels: null,
    aliases: ['gemini-3.1-pro', 'gemini-3.1', '3.1-pro', '3.1'],
    legacy: { modelId: '9d8ca3786ebdfbea', capacity: 1, mode: 3, think: 1, slot49: false },
  },
  {
    id: 'gemini-pro-extended',
    label: 'Gemini Pro Extended (compat)',
    description: 'Compatibility alias for deep reasoning. Maps to Neon/Helium with High thinking.',
    family: 'pro',
    version: null,
    allowLite: false,
    extendedThinking: true,
    defaultEffort: 'high',
    thinkingLevels: null,
    aliases: [
      'gemini-pro-extended',
      'pro-extended',
      'gemini-pro-thinking',
      'extended-thinking',
      'gemini-extended',
    ],
    legacy: { modelId: '9d8ca3786ebdfbea', capacity: 1, mode: 3, think: 2, slot49: false },
  },
  {
    id: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro (compat)',
    description: 'Compatibility alias for the stable Pro family.',
    family: 'pro',
    version: '2.5',
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'medium',
    thinkingLevels: null,
    aliases: ['gemini-2.5-pro', 'gemini-2-5-pro', '2.5-pro', '2.5'],
    legacy: { modelId: 'gemini-2-5-pro', capacity: 1, mode: 3, think: 1, slot49: false },
  },
  {
    id: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash (compat)',
    description: 'Compatibility alias for the stable fast family.',
    family: 'flash',
    version: '2.5',
    allowLite: false,
    extendedThinking: false,
    defaultEffort: 'low',
    thinkingLevels: null,
    aliases: ['gemini-2.5-flash', 'gemini-2-5-flash', '2.5-flash', 'gemini-flash'],
    legacy: { modelId: 'gemini-2-5-flash', capacity: 1, mode: 1, think: 1, slot49: false },
  },
];

const EFFORT_VARIANTS = [
  { suffix: 'low', effort: 'low', label: 'Low' },
  { suffix: 'medium', effort: 'medium', label: 'Medium' },
  { suffix: 'high', effort: 'high', label: 'High' },
];

function buildCatalog() {
  const all = BASE_MODELS.map((spec) => ({ ...spec }));
  for (const base of BASE_MODELS) {
    if (!base.thinkingLevels) continue;
    const shortName = base.id.replace(/^gemini-/, '');
    for (const variant of EFFORT_VARIANTS) {
      all.push({
        id: `${base.id}-${variant.suffix}`,
        label: `${base.label} (${variant.label})`,
        description: `${base.description} Thinking level fixed to ${variant.label}.`,
        family: base.family,
        version: base.version,
        allowLite: false,
        extendedThinking: variant.effort === 'high',
        defaultEffort: variant.effort,
        fixedEffort: variant.effort,
        thinkingLevels: base.thinkingLevels,
        baseId: base.id,
        aliases: [
          `${base.id}-${variant.suffix}`,
          `${shortName}-${variant.suffix}`,
          ...(base.id === 'gemini-neon' ? [`gemini-4-neon-${variant.suffix}`] : []),
          ...(base.id === 'gemini-carbon' ? [`gemini-4-carbon-${variant.suffix}`] : []),
        ],
        legacy: base.legacy,
      });
    }
  }
  return all;
}

export const MODEL_CATALOG = Object.freeze(buildCatalog());

/** Gemini account status codes returned by GetUserStatus. */
export const ACCOUNT_STATUS = Object.freeze({
  1000: { status: 'authenticated', code: 'available', message: 'Gemini session is active.' },
  1014: {
    status: 'expired',
    code: 'access_temporarily_unavailable',
    message: 'Gemini access is temporarily restricted for this account.',
  },
  1016: {
    status: 'expired',
    code: 'gemini_auth_expired',
    message: 'Gemini session expired. Open gemini.google.com and sign in again.',
  },
  1021: {
    status: 'expired',
    code: 'account_rejected',
    message: 'Gemini rejected this account. Check your Google Account settings.',
  },
  1033: {
    status: 'expired',
    code: 'account_untrusted',
    message: 'This account did not pass Gemini safety or trust checks.',
  },
  1040: {
    status: 'expired',
    code: 'tos_pending',
    message: 'Accept the latest Gemini Terms of Service in the web app to continue.',
  },
  1042: {
    status: 'expired',
    code: 'tos_out_of_date',
    message: 'Gemini Terms of Service are out of date. Open Gemini and accept them.',
  },
  1054: {
    status: 'expired',
    code: 'guardian_blocked',
    message: 'Gemini access is blocked by a parent or guardian on this account.',
  },
  1057: {
    status: 'expired',
    code: 'guardian_approval_required',
    message: 'Gemini requires parent or guardian approval for this account.',
  },
  1060: {
    status: 'expired',
    code: 'location_rejected',
    message: 'Gemini is not available in this account\'s region.',
  },
});

/** Error codes embedded in StreamGenerate envelopes. */
export const GEMINI_ERROR_CODES = Object.freeze({
  1013: {
    status: 503,
    code: 'gemini_temporary_error',
    type: 'server_error',
    message: 'Gemini returned a temporary error (1013). Retrying usually helps.',
    retryable: true,
  },
  1030: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini servers are busy (1030). Please retry shortly.',
    retryable: true,
  },
  1031: {
    status: 400,
    code: 'gemini_storage_full',
    type: 'invalid_request_error',
    message: 'This Google account\'s storage is full (1031). Free up Google storage and try again.',
    retryable: false,
  },
  1033: {
    status: 503,
    code: 'gemini_account_verification',
    type: 'permission_error',
    message: 'Google needs to verify this account or network (1033). Open gemini.google.com and complete the prompt.',
    retryable: false,
  },
  1037: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini usage limit reached for this account/model (1037). Wait for the limit to reset or switch models.',
    retryable: false,
  },
  1050: {
    status: 400,
    code: 'model_inconsistent',
    type: 'invalid_request_error',
    message: 'Gemini rejected the model selection for this conversation (1050).',
    retryable: false,
  },
  1052: {
    status: 400,
    code: 'model_unavailable',
    type: 'invalid_request_error',
    message: 'The selected Gemini model is unavailable for this account (1052). Try another model.',
    retryable: false,
  },
  1060: {
    status: 503,
    code: 'ip_temporarily_blocked',
    type: 'permission_error',
    message: 'Google temporarily flagged this network or IP address (1060). Try again later or use another network.',
    retryable: false,
  },
  1061: {
    status: 403,
    code: 'model_unsupported',
    type: 'permission_error',
    message: 'The selected Gemini model is not supported for this account (1061). Try another model.',
    retryable: false,
  },
  1095: {
    status: 429,
    code: 'gemini_too_many_requests',
    type: 'rate_limit_error',
    message: 'This account is sending requests too quickly (1095). Retry in a minute or two.',
    retryable: false,
  },
  1100: {
    status: 400,
    code: 'gemini_bad_attachment',
    type: 'invalid_request_error',
    message: 'Gemini could not read an attachment in the request (1100).',
    retryable: false,
  },
  1004: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1004). Please retry shortly.',
    retryable: true,
  },
  1036: {
    status: 429,
    code: 'gemini_file_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini file/attachment usage limit reached for this account (1036). Wait for the limit to reset.',
    retryable: false,
  },
  1068: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini dynamic-view usage limit reached (1068). Wait for the limit to reset.',
    retryable: false,
  },
  1075: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini usage limit reached (1075). Wait for the limit to reset.',
    retryable: false,
  },
  1087: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini usage limit reached (1087). Wait for the limit to reset.',
    retryable: false,
  },
  1088: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1088). Please retry shortly.',
    retryable: true,
  },
  1096: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'This Gemini conversation reached a usage limit or can no longer continue (1096). Retry with a fresh request or wait for the limit to reset.',
    retryable: false,
  },
  1097: {
    status: 401,
    code: 'gemini_auth_expired',
    type: 'authentication_error',
    message: 'Gemini session state was lost (1097). Open gemini.google.com and sign in again.',
    retryable: false,
    retryableAuth: true,
  },
  1099: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1099). Please retry shortly.',
    retryable: true,
  },
  1152: {
    status: 502,
    code: 'gemini_upstream_error',
    type: 'server_error',
    message: 'Gemini upstream failed to generate a response (1152). Retrying usually helps.',
    retryable: true,
  },
  1155: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1155). Please retry shortly.',
    retryable: true,
  },
  1156: {
    status: 401,
    code: 'gemini_auth_expired',
    type: 'authentication_error',
    message: 'Gemini session was lost (1156). Open gemini.google.com and sign in again.',
    retryable: false,
    retryableAuth: true,
  },
  1157: {
    status: 401,
    code: 'gemini_auth_expired',
    type: 'authentication_error',
    message: 'Gemini session was lost (1157). Open gemini.google.com and sign in again.',
    retryable: false,
    retryableAuth: true,
  },
  1159: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini usage limit reached (1159). Wait for the limit to reset or switch models.',
    retryable: false,
  },
  1173: {
    status: 429,
    code: 'gemini_usage_limit',
    type: 'rate_limit_error',
    message: 'Gemini rate/usage limit reached for this account (1173). Wait for your Gemini quota to reset, switch models, or add another Chrome profile to the pool.',
    retryable: false,
  },
  1185: {
    status: 502,
    code: 'gemini_upstream_error',
    type: 'server_error',
    message: 'Gemini upstream failed to generate a response (1185). Retrying usually helps.',
    retryable: true,
  },
  1186: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1186). Please retry shortly.',
    retryable: true,
  },
  1207: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1207). Please retry shortly.',
    retryable: true,
  },
  1208: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1208). Please retry shortly.',
    retryable: true,
  },
  1209: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1209). Please retry shortly.',
    retryable: true,
  },
  1211: {
    status: 503,
    code: 'gemini_overloaded',
    type: 'server_error',
    message: 'Gemini is temporarily overloaded (1211). Please retry shortly.',
    retryable: true,
  },
});

export const SSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
});

/**
 * Find a catalogue entry. Variant entries (for example gemini-helium-medium)
 * expose the merged base fields so callers can read family/legacy uniformly.
 */
export function catalogModel(modelId) {
  const requested = String(modelId || '').toLowerCase().replace(/^models\//, '');
  const direct = MODEL_CATALOG.find((m) => m.id === requested || m.aliases.includes(requested));
  if (!direct) return null;
  if (!direct.baseId) return direct;
  const base = MODEL_CATALOG.find((m) => m.id === direct.baseId);
  return base ? { ...base, ...direct, legacy: base.legacy, thinkingLevels: base.thinkingLevels } : direct;
}
