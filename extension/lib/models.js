// Model catalogue resolution + live model/thinking discovery from Gemini's
// web RPC (`otAQ7b`). The live registry always takes precedence over fallback
// identifiers because Google rotates internal model ids frequently.

import {
  ACCOUNT_STATUS,
  DEFAULT_MODEL,
  GEMINI,
  GEMINI_ERROR_CODES,
  MODEL_CATALOG,
  catalogModel,
} from './constants.js';
import { GeminiRelayError, getNested } from './protocol.js';

export const EFFORT_TO_CODE = Object.freeze({
  minimal: 1,
  none: 1,
  low: 1,
  standard: 1,
  medium: 4,
  high: 2,
  xhigh: 2,
  max: 2,
  extended: 2,
});

const CODE_TO_EFFORT = Object.freeze({ 1: 'low', 4: 'medium', 2: 'high' });

export function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (!key) return null;
  if (['minimal', 'none', 'low', 'standard'].includes(key)) return 'low';
  if (key === 'medium' || key === 'mid') return 'medium';
  if (['high', 'xhigh', 'max', 'extended'].includes(key)) return 'high';
  return null;
}

export function normalizeModelId(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/^models\//, '');
}

function stripGeminiPrefix(value) {
  return normalizeModelId(value).replace(/^gemini-/, '');
}

function haystackFor(model) {
  return normalizeModelId(
    [model.modelId, model.modelName, model.displayName, ...(model.aliases || [])].join(' '),
  );
}

function hasVersion(hay, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^0-9])${escaped}(?:[^0-9]|$)`).test(hay);
}

function exactMatchAgainstKeys(discovered, keys) {
  const targets = new Set();
  for (const key of keys) {
    const normalized = normalizeModelId(key);
    if (!normalized) continue;
    targets.add(normalized);
    targets.add(stripGeminiPrefix(normalized));
  }
  if (targets.size === 0) return null;
  for (const model of discovered) {
    if (!model || model.isAvailable === false) continue;
    const modelKeys = [model.modelId, model.modelName, model.displayName, ...(model.aliases || [])];
    for (const key of modelKeys) {
      const normalized = normalizeModelId(key);
      if (!normalized) continue;
      if (targets.has(normalized) || targets.has(stripGeminiPrefix(normalized))) return model;
    }
  }
  return null;
}

function exactDiscoveredMatch(discovered, requested) {
  return exactMatchAgainstKeys(discovered, [requested]);
}

function scoreDiscovered(model, spec) {
  const hay = haystackFor(model);
  let score = 0;
  if (model.isAvailable === false) score -= 1000;

  switch (spec.family) {
    case 'helium':
      if (/helium/.test(hay)) score += 120;
      else if (/hydrogen/.test(hay)) score += 70;
      else score -= 30;
      if (/\bauto\b/.test(hay)) score -= 40;
      if (/neon|carbon/.test(hay)) score -= 80;
      break;
    case 'auto':
      if (/\bauto\b/.test(hay)) score += 120;
      else score -= 50;
      break;
    case 'neon':
      if (/neon/.test(hay)) score += 120;
      else if (/argon/.test(hay)) score += 80;
      else score -= 30;
      if (/carbon|helium|flash|lite/.test(hay)) score -= 60;
      break;
    case 'carbon':
      if (/carbon/.test(hay)) score += 120;
      else score -= 30;
      if (/neon|helium|flash|lite/.test(hay)) score -= 60;
      break;
    case 'flash':
      if (/flash/.test(hay)) score += 40;
      else score -= 40;
      if (/lite/.test(hay) && !spec.allowLite) score -= 80;
      if (/thinking/.test(hay) && !spec.extendedThinking) score -= 25;
      if (/\bpro\b/.test(hay)) score -= 35;
      if (spec.version) {
        if (hasVersion(hay, spec.version)) score += 100;
        else score -= 5;
      }
      break;
    case 'pro':
      if (/\bpro\b/.test(hay)) score += 40;
      else score -= 25;
      if (/flash/.test(hay) || /lite/.test(hay)) score -= 50;
      if (spec.extendedThinking && /(thinking|extended|reasoning)/.test(hay)) score += 30;
      if (!spec.extendedThinking && /thinking/.test(hay)) score -= 15;
      if (spec.version) {
        if (hasVersion(hay, spec.version)) score += 100;
        else score -= 5;
      }
      break;
    default:
      break;
  }
  return score;
}

function pickDiscoveredForSpec(discovered, spec) {
  let best = null;
  let bestScore = 0;
  for (const model of discovered) {
    if (!model || model.isAvailable === false) continue;
    const score = scoreDiscovered(model, spec);
    if (score > bestScore) {
      best = model;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Compatibility mapping for the older numeric model aliases. On a current
 * account these aliases route to the matching live model family instead of a
 * retired legacy identifier.
 */
function compatDiscoveredMatch(discovered, spec) {
  const heliumSpec = catalogModel('gemini-helium');
  const neonSpec = catalogModel('gemini-neon');
  if (spec.family === 'flash') {
    return (
      exactMatchAgainstKeys(discovered, ['gemini-helium', 'helium']) ||
      (heliumSpec ? pickDiscoveredForSpec(discovered, heliumSpec) : null)
    );
  }
  if (spec.family === 'pro') {
    return (
      exactMatchAgainstKeys(discovered, ['gemini-neon', 'neon', 'gemini-4-neon']) ||
      pickDiscoveredForSpec(discovered, neonSpec) ||
      exactMatchAgainstKeys(discovered, ['gemini-helium', 'helium']) ||
      (heliumSpec ? pickDiscoveredForSpec(discovered, heliumSpec) : null)
    );
  }
  return null;
}

function thinkCodeFor(levels, desired) {
  if (!levels || typeof levels !== 'object') return desired;
  const available = Object.keys(levels)
    .map((key) => Number(key))
    .filter((key) => Number.isInteger(key));
  if (available.length === 0) return desired;
  if (available.includes(desired)) return desired;
  if (available.includes(1)) return 1;
  return available[0];
}

function resolveEffort(spec, baseSpec, match, effortRaw) {
  const requestedEffort =
    spec.fixedEffort ||
    normalizeEffort(effortRaw) ||
    baseSpec.defaultEffort ||
    (baseSpec.extendedThinking ? 'high' : 'low');
  let code = EFFORT_TO_CODE[requestedEffort] ?? 1;

  if (match?.thinkingLevels && typeof match.thinkingLevels === 'object') {
    const available = Object.keys(match.thinkingLevels)
      .map((key) => Number(key))
      .filter((key) => Number.isInteger(key));
    if (available.length > 0) {
      if (available.includes(code)) {
        // requested level is offered by this model
      } else if (spec.fixedEffort) {
        code = available.includes(1) ? 1 : available.includes(4) ? 4 : available[0];
      } else if (normalizeEffort(effortRaw)) {
        // Gemini web falls back to Low when an explicitly requested level is unavailable.
        code = available.includes(1) ? 1 : available[0];
      } else {
        code = available.includes(4) ? 4 : available.includes(1) ? 1 : available[0];
      }
    }
  }
  return code;
}

function buildResolution({ spec, baseSpec, canonical, requestedRaw, match, source, compat, effortRaw }) {
  if (match) {
    const think = resolveEffort(spec, baseSpec, match, effortRaw);
    const mode = Number.isInteger(match.mode)
      ? match.mode
      : Number.isInteger(match.modelNumber)
        ? match.modelNumber
        : 1;
    const isCarbon = baseSpec.family === 'carbon' || match.modelId === '95a4c0abcba24364';
    return {
      id: canonical,
      requested: requestedRaw,
      label: spec.label,
      description: spec.description,
      source,
      mapped: Boolean(compat),
      displayName: match.displayName || match.modelName || match.modelId,
      discoveredModel: match,
      headerParams: {
        modelId: match.modelId,
        capacity: 1,
        capacityField: 12,
        mode,
        modelNumber: mode,
        think,
        thinking: CODE_TO_EFFORT[think] || 'low',
        extendedThinking: think > 1,
        carbon: isCarbon,
      },
    };
  }

  const legacy = baseSpec.legacy || spec.legacy || {};
  const think = EFFORT_TO_CODE[spec.fixedEffort || normalizeEffort(effortRaw) || baseSpec.defaultEffort || 'low'] ?? 1;
  const mode = Number.isInteger(legacy.mode) ? legacy.mode : Number.isInteger(legacy.modelNumber) ? legacy.modelNumber : 1;
  return {
    id: canonical,
    requested: requestedRaw,
    label: spec.label,
    description: spec.description,
    source: 'fallback',
    mapped: false,
    displayName: spec.label,
    discoveredModel: null,
    headerParams: {
      modelId: legacy.modelId,
      capacity: legacy.capacity ?? 1,
      capacityField: 12,
      mode,
      modelNumber: mode,
      think,
      thinking: CODE_TO_EFFORT[think] || 'low',
      extendedThinking: think > 1,
      carbon: legacy.carbon === true,
    },
  };
}

/**
 * Resolve an OpenAI model id to the internal request model parameters.
 * @param {string} requestedModel
 * @param {Array<any>} [discovered]
 * @param {{effort?: string}} [options]
 */
export function resolveModel(requestedModel, discovered = [], options = {}) {
  const requestedRaw = normalizeModelId(requestedModel) || DEFAULT_MODEL;
  const list = Array.isArray(discovered) ? discovered : [];
  const effortRaw =
    options.effort ??
    options.reasoning_effort ??
    options.thinking_level ??
    options.thinkingLevel ??
    null;
  const spec = catalogModel(requestedRaw);

  if (spec) {
    const baseSpec = spec.baseId ? catalogModel(spec.baseId) : spec;
    const canonical = spec.id;
    let match = null;
    let compat = false;

    if (baseSpec.family === 'flash' || baseSpec.family === 'pro') {
      // Prefer a matching old-style live model family/version; if the account
      // only exposes current models (Helium/Neon), route there instead of
      // falling back to a retired identifier.
      match =
        exactMatchAgainstKeys(list, [baseSpec.id, requestedRaw]) ||
        pickDiscoveredForSpec(list, baseSpec);
      if (!match) {
        const compatMatch = compatDiscoveredMatch(list, baseSpec);
        if (compatMatch) {
          match = compatMatch;
          compat = true;
        }
      }
    } else {
      const keys = [baseSpec.id, ...(baseSpec.aliases || []), canonical, ...(spec.aliases || [])];
      match = exactMatchAgainstKeys(list, keys) || pickDiscoveredForSpec(list, baseSpec);
    }

    return buildResolution({
      spec,
      baseSpec,
      canonical,
      requestedRaw,
      match,
      source: match ? (compat ? 'discovered-compat' : 'discovered') : 'fallback',
      compat,
      effortRaw,
    });
  }

  // Unknown OpenAI alias: accept it only if the live registry knows it directly.
  const exact = exactDiscoveredMatch(list, requestedRaw);
  if (exact) {
    const dynamicSpec = {
      id: requestedRaw,
      label: exact.displayName || exact.modelName || exact.modelId,
      description: exact.description || '',
      family: 'custom',
      extendedThinking: false,
      defaultEffort: 'medium',
    };
    return buildResolution({
      spec: dynamicSpec,
      baseSpec: dynamicSpec,
      canonical: requestedRaw,
      requestedRaw,
      match: exact,
      source: 'discovered',
      compat: false,
      effortRaw,
    });
  }

  const publicIds = MODEL_CATALOG.filter((m) => !m.baseId).map((m) => m.id);
  throw new GeminiRelayError(
    `Unknown model "${requestedRaw}". Available models: ${publicIds.join(', ')} (plus low/medium/high variants of Helium, Neon and Carbon).`,
    {
      status: 400,
      code: 'model_not_found',
      type: 'invalid_request_error',
    },
  );
}

/**
 * Build the model-selection headers used by StreamGenerate.
 * Layout: [1,null,null,null,modelId,null,null,0,[4,5,6,8],null,null,1,null,null,mode,think,clientSessionId]
 */
export function buildModelHeaders(params, sessionId, uuid, options = {}) {
  const capacity = params.capacity ?? 1;
  const capacityField = params.capacityField ?? 12;
  const tail = capacityField === 13 ? [null, capacity] : [capacity];
  const mode = params.mode ?? params.modelNumber ?? 1;
  const think = Number.isInteger(params.think)
    ? params.think
    : params.extendedThinking
      ? 2
      : 1;
  const language = options.language || 'en';
  const buildLabel = options.buildLabel || '';
  const timeZone =
    options.timeZone ||
    (typeof Intl !== 'undefined' && Intl.DateTimeFormat
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      : 'UTC');
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  const nanos = (now % 1000) * 1_000_000;
  const capabilities = params.capabilities || [
    4, 33, 22, 5, 6, 8, 16, 19, 20, 38, 41, 43, 52,
  ];

  // Current Gemini web client selector (2026): language, extended
  // capabilities, capacity slot 11 = 2, build label, request timestamp/timezone.
  const selector = [
    1,
    null,
    null,
    null,
    params.modelId,
    null,
    language,
    0,
    capabilities,
    null,
    null,
    2,
    null,
    null,
    mode,
    think,
    sessionId,
    [buildLabel, null, null, null, [3]],
    null,
    [[5, 951900000], [seconds, nanos], timeZone],
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    timeZone,
    [1, null, null, null, 1],
  ];
  // Keep the legacy capacity shape available for callers that explicitly use
  // capacityField 13; it only affects the fallback selector's extra slot.
  if (capacityField === 13) selector.splice(11, 0, null, capacity);

  return {
    'x-goog-ext-525001261-jspb': JSON.stringify(selector),
    'x-goog-ext-73010989-jspb': '[0]',
    'x-goog-ext-73010990-jspb': '[0,0,0]',
    'x-goog-ext-525005358-jspb': JSON.stringify([uuid, 1]),
  };
}

export function buildBatchModelHeader(sessionId) {
  return JSON.stringify([
    1,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    [4, 5, 6, 8],
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    sessionId,
  ]);
}

// ---------------------------------------------------------------------------
// Live discovery (GetUserStatus RPC `otAQ7b`)
// ---------------------------------------------------------------------------

export function computeCapacity(tierFlags, capabilityFlags) {
  const tiers = Array.isArray(tierFlags) ? tierFlags : [];
  const caps = Array.isArray(capabilityFlags) ? capabilityFlags : [];
  if (tiers.includes(21)) return { capacity: 1, capacityField: 13 };
  if (tiers.includes(22)) return { capacity: 2, capacityField: 13 };
  if (caps.includes(115)) return { capacity: 4, capacityField: 12 };
  if (tiers.includes(16) || caps.includes(106)) return { capacity: 3, capacityField: 12 };
  if (tiers.includes(8) || caps.includes(19)) return { capacity: 2, capacityField: 12 };
  return { capacity: 1, capacityField: 12 };
}

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function deriveNameAndAliases(modelId, categoryName, displayName) {
  const aliases = new Set();
  if (modelId) aliases.add(modelId.toLowerCase());
  const cat = String(categoryName || '').trim();
  const disp = String(displayName || '').trim();
  const versionMatch = /(\d+)(?:\.(\d+))?/.exec(disp || cat);
  const major = versionMatch ? versionMatch[1] : null;

  if (cat) {
    const catLower = cat.toLowerCase();
    const catSlug = slugify(cat);
    aliases.add(catLower);
    aliases.add(catSlug);
    aliases.add(`gemini-${catSlug}`);
    if (major) aliases.add(`gemini-${major}-${catSlug}`);
  }
  if (disp) {
    const dispLower = disp.toLowerCase();
    const dispSlug = slugify(disp);
    aliases.add(dispLower);
    aliases.add(dispSlug);
    aliases.add(`gemini-${dispSlug}`);
  }

  let primary;
  if (cat) primary = `gemini-${slugify(cat)}`;
  else if (disp) primary = `gemini-${slugify(disp)}`;
  else primary = `gemini-${modelId}`;
  aliases.add(primary);

  return { modelName: primary, aliases: [...aliases].filter(Boolean) };
}

function parseDiscoveredModel(modelData, capacity, capacityField, unavailable, thinkingLevels) {
  if (!Array.isArray(modelData) || !modelData.length) return null;
  const modelId = getNested(modelData, [0], '');
  if (!modelId || typeof modelId !== 'string') return null;

  const rawName = String(getNested(modelData, [1], '') || '');
  const categoryName = rawName || String(getNested(modelData, [10], '') || '');
  const displayName = String(
    getNested(modelData, [11], '') ||
      getNested(modelData, [19], '') ||
      getNested(modelData, [1], '') ||
      '',
  );
  const description = String(
    getNested(modelData, [12], '') || getNested(modelData, [2], '') || '',
  );
  const rawMode = getNested(modelData, [17], null);
  let mode = 1;
  if (typeof rawMode === 'number') mode = rawMode;
  else {
    const secondary = getNested(modelData, [9], null);
    if (typeof secondary === 'number') mode = secondary;
  }

  const { modelName, aliases } = deriveNameAndAliases(modelId, categoryName, displayName);
  return {
    modelId,
    modelName,
    displayName: displayName || categoryName || modelId,
    description,
    capacity,
    capacityField,
    mode,
    modelNumber: mode,
    isAvailable: !unavailable,
    aliases,
    thinkingLevels: thinkingLevels && Object.keys(thinkingLevels).length ? thinkingLevels : null,
  };
}

/** Parse per-model thinking options from otAQ7b body[24][1]. */
export function parseThinkingLevels(body) {
  const byName = new Map();
  const items = getNested(body, [24, 1], null);
  if (!Array.isArray(items)) return byName;
  for (const item of items) {
    if (!Array.isArray(item)) continue;
    const info = Array.isArray(item[0]) ? item[0] : null;
    const name = info ? info[4] : null;
    const options = Array.isArray(item[1]) ? item[1] : null;
    if (typeof name !== 'string' || !name || !options || options.length === 0) continue;
    const levels = {};
    for (const option of options) {
      if (!Array.isArray(option)) continue;
      const code = Number(option[0]);
      const label = typeof option[1] === 'string' ? option[1] : '';
      if (Number.isInteger(code) && label) levels[code] = label;
    }
    if (Object.keys(levels).length > 0) byName.set(name, levels);
  }
  return byName;
}

export function parseDiscoveryBody(body) {
  const statusCode = getNested(body, [14], null);
  const modelsRaw = getNested(body, [15], null);
  const tierFlags = getNested(body, [20], getNested(body, [16], []));
  const capabilityFlags = getNested(body, [21], getNested(body, [17], []));
  const { capacity, capacityField } = computeCapacity(tierFlags, capabilityFlags);
  const thinkingByName = parseThinkingLevels(body);
  const models = [];
  if (Array.isArray(modelsRaw)) {
    const unauthenticated = statusCode === 1016;
    let parsedAny = false;
    for (const item of modelsRaw) {
      const rawName = Array.isArray(item) ? String(getNested(item, [1], '') || '') : '';
      const model = parseDiscoveredModel(
        item,
        capacity,
        capacityField,
        unauthenticated && parsedAny,
        thinkingByName.get(rawName) || null,
      );
      if (model) {
        models.push(model);
        parsedAny = true;
      }
    }
  }
  return {
    statusCode: typeof statusCode === 'number' ? statusCode : null,
    models,
  };
}

/**
 * Parse batchexecute frames and extract the otAQ7b (GetUserStatus) result.
 * @returns {null | {unauthenticated: boolean, rejectCode: number|null, statusCode: number|null, models: any[], body: any}}
 */
export function parseDiscoveryFromFrames(frames, targetId = GEMINI.RPC_GET_USER_STATUS) {
  if (!Array.isArray(frames)) return null;
  for (const part of frames) {
    if (!Array.isArray(part) || part[1] !== targetId) continue;
    const rejectCode = getNested(part, [5, 0], null);
    if (rejectCode === 7) {
      return {
        unauthenticated: true,
        rejectCode: 7,
        statusCode: 1016,
        models: [],
        body: null,
      };
    }
    let body = getNested(part, [2], null);
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = null;
      }
    }
    if (!Array.isArray(body)) {
      return { unauthenticated: false, rejectCode, statusCode: null, models: [], body: null };
    }
    const parsed = parseDiscoveryBody(body);
    return {
      unauthenticated: parsed.statusCode === 1016,
      rejectCode,
      ...parsed,
      body,
    };
  }
  return null;
}

/** Convert Gemini account status codes into relay/session errors. */
export function accountStatusError(statusCode) {
  const info = ACCOUNT_STATUS[statusCode];
  if (!info) {
    return new GeminiRelayError(`Gemini account status is unavailable (${statusCode}).`, {
      status: 403,
      code: 'gemini_account_unavailable',
      type: 'permission_error',
      retryableAuth: statusCode === 1016,
    });
  }
  const isAuth = statusCode === 1016;
  return new GeminiRelayError(info.message, {
    status: isAuth ? 401 : 403,
    code: info.code,
    type: isAuth ? 'authentication_error' : 'permission_error',
    retryableAuth: isAuth,
  });
}

export { catalogModel, GEMINI_ERROR_CODES };
