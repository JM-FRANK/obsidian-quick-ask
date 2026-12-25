const { BASE_URL_PRESETS, providerForConnection } = require("./provider-profiles");
const { DEFAULT_REASONING_EFFORT, visibleReasoningEfforts } = require("./reasoning");
const { responsesServerSearchTool } = require("./transport");

// Keep known model capabilities here. Compatible endpoints keep the default
// choices until we have evidence about the capabilities they expose.
const OPENAI_URLS = new Set([BASE_URL_PRESETS.OpenAI]);
const DEEPSEEK_URLS = new Set([BASE_URL_PRESETS.DeepSeek, `${BASE_URL_PRESETS.DeepSeek}/v1`]);
const OPENAI_GPT6_MODELS = new Set(["gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]);
const KNOWN_REASONING_EFFORTS = [
  // Official reasoning models that reject `none`.
  { urls: OPENAI_URLS, models: OPENAI_GPT6_MODELS,
    efforts: new Set(["low", "medium", "high", "xhigh", "max"]) },
  // DeepSeek runs low, high and max; it maps medium and xhigh to high.
  { urls: DEEPSEEK_URLS, models: new Set(["deepseek-flash", "deepseek-v4-pro"]),
    efforts: new Set(["none", "low", "high", "max"]) },
];

const officialUrl = config => config?.baseUrl?.trim().toLowerCase().replace(/\/+$/, "");
const officialModel = config => config?.model?.replace(/-\d{4}-\d{2}-\d{2}$/, "");

function providerReasoningEfforts(config, settings) {
  const profile = providerForConnection(config, settings);
  const visible = visibleReasoningEfforts(profile?.hiddenReasoningEfforts);
  const baseUrl = officialUrl(config);
  const model = officialModel(config);
  const known = KNOWN_REASONING_EFFORTS.find(entry => entry.urls.has(baseUrl) && entry.models.has(model));
  if (!known) return visible;

  const supported = visible.filter(effort => known.efforts.has(effort));
  return supported.length ? supported : [DEFAULT_REASONING_EFFORT];
}

// Official GPT-6 Responses models switch effort with an appended
// configuration_update item, keeping the request-level effort and the cached
// prefix unchanged. Other providers change the request-level value.
function supportsEffortUpdates(config) {
  return (config?.protocol ?? "responses") === "responses"
    && OPENAI_URLS.has(officialUrl(config)) && OPENAI_GPT6_MODELS.has(officialModel(config));
}

// The one-way effort-update setting is offered on official OpenAI connections.
function isOfficialOpenAI(baseUrl) {
  return OPENAI_URLS.has(officialUrl({ baseUrl }));
}

// Official endpoints that use the summary fallback directly (user decision,
// 2026-12-09). OpenAI's /responses/compact keeps user messages verbatim, and
// Quick Ask carries file bodies in user messages, so its checkpoint barely
// shrinks the history. DeepSeek does not offer /responses/compact. Other
// Responses endpoints still try the official endpoint first.
function usesOfficialCompaction(config) {
  const baseUrl = officialUrl(config);
  return !OPENAI_URLS.has(baseUrl) && !DEEPSEEK_URLS.has(baseUrl);
}

// Read the original usage shape so older sessions and compatible relays can
// report a DeepSeek cache hit even after the session has changed connections.
function cachedInputTokens(usage) {
  return usage?.prompt_tokens_details?.cached_tokens
    ?? usage?.input_tokens_details?.cached_tokens
    ?? usage?.prompt_cache_hit_tokens;
}

// Provider-executed search by wire protocol and model family, including relay
// URLs. No paid capability probe or silent service fallback is performed.
function serverSearch(config = {}) {
  const base = String(config.baseUrl ?? '').replace(/\/+$/, '');
  const model = String(config.model ?? '');
  const protocol = config.protocol ?? 'responses';
  if (!['responses', 'chat-completions'].includes(protocol)) return null;
  if (protocol === 'responses' && base === 'https://openrouter.ai/api/v1')
    return { provider: 'openrouter', tool: responsesServerSearchTool('openrouter') };
  if (protocol === 'responses' && /^(?:google\/)?gemini-/i.test(model)) {
    // CPA/AGY exposes Google Search through the selected Responses protocol.
    // Search adds a hosted tool; local read tools retain their path permissions.
    return { provider: 'google', tool: responsesServerSearchTool('openai') };
  }
  if (/^(?:deepseek\/)?deepseek[-_]/i.test(model)) {
    return { kind: 'provider-api', provider: 'deepseek', secretId: config.secretId ?? '', baseUrl: base, queryLimit: 128 };
  }
  if (protocol === 'chat-completions' && /^(?:google\/)?gemini-/i.test(model)) {
    if (/\/endpoints\/openapi$/.test(base)) return { provider: 'google', native: false };
    // Explicit Gemini API paths retain the native API-key adapter. Standard
    // OpenAI-compatible bases (including CPA /v1) stay on Chat Completions.
    const native = /\/v1(?:beta|alpha)(?:\/openai)?$/.test(base)
      || /^https:\/\/generativelanguage\.googleapis\.com(?:\/|$)/.test(base);
    return native ? { provider: 'google', native: true }
      : { provider: 'google', chatSearch: 'google-search' };
  }
  if (protocol !== 'responses') return null;
  if (/^(?:openai\/)?(gpt-(4\.1|4o|5)(?:[.-]|$)|gpt-6(?:-astra|\.1-sol|\.2-(?:sol|astra)|\.3-astra)(?:$|-)|o[34](?:-|$))/.test(model))
    return { provider: 'openai', tool: responsesServerSearchTool('openai') };
  if (/^(?:x-ai\/)?grok-4(?:[.-]|$)/.test(model))
    return { provider: 'xai', tool: responsesServerSearchTool('xai') };
  if (/^(qwen3\.[578](?!.*omni)|qwen3\.6-(?:plus|flash|35b-a3b)(?:-|$)|qwen3-max(?:$|-2026-01-23$)|glm-5\.2$|kimi-k3$)/i.test(model))
    return { provider: 'bailian', tool: responsesServerSearchTool('bailian') };
  return null;
}

module.exports = { providerReasoningEfforts, supportsEffortUpdates, isOfficialOpenAI, usesOfficialCompaction, cachedInputTokens, serverSearch };
