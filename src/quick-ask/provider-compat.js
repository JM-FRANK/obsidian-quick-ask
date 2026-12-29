// Endpoint policy is separate from model-family search routing. A relay can
// expose hosted tools without inheriting the official model's effort limits.
const BASE_URL_PRESETS = Object.freeze({
  OpenAI: 'https://api.openai.com/v1', DeepSeek: 'https://api.deepseek.com', Anthropic: 'https://api.anthropic.com/v1',
});

const webSearch = Object.freeze({ type: 'web_search' });
const providers = {
  openai: {
    urls: [BASE_URL_PRESETS.OpenAI],
    models: ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    effortUpdates: true,
    summaryOnly: true,
    searchModel: /^(?:openai\/)?(gpt-(4\.1|4o|5)(?:[.-]|$)|gpt-6(?:-astra|\.1-sol|\.2-(?:sol|astra)|\.3-astra)(?:$|-)|o[34](?:-|$))/,
    tool: webSearch,
  },
  anthropic: {
    urls: [BASE_URL_PRESETS.Anthropic],
    searchModel: /^(?:anthropic\/)?claude-/i,
    tool: Object.freeze({ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }),
  },
  deepseek: {
    urls: [BASE_URL_PRESETS.DeepSeek, BASE_URL_PRESETS.DeepSeek + '/v1'],
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    efforts: ['none', 'low', 'high', 'max'],
    summaryOnly: true,
    searchModel: /^(?:deepseek\/)?deepseek[-_]/i,
    searchApi: { kind: 'provider-api', queryLimit: 128 },
  },
  openrouter: {
    searchBase: 'https://openrouter.ai/api/v1',
    tool: Object.freeze({ type: 'openrouter:web_search' }),
  },
  xai: { searchModel: /^(?:x-ai\/)?grok-4(?:[.-]|$)/, tool: webSearch },
  bailian: {
    searchModel: /^(qwen3\.[578](?!.*omni)|qwen3\.6-(?:plus|flash|35b-a3b)(?:-|$)|qwen3-max(?:$|-2026-01-23$)|glm-5\.2$|kimi-k3$)/i,
    tool: webSearch,
  },
  google: {
    searchModel: /^(?:google\/)?gemini-/i,
    tool: webSearch,
    chatRoute(base) {
      if (/\/endpoints\/openapi$/.test(base)) return { native: false };
      if (/\/v1(?:beta|alpha)(?:\/openai)?$/.test(base)
        || /^https:\/\/generativelanguage\.googleapis\.com(?:\/|$)/.test(base)) return { native: true };
      // CPA/AGY and other standard Chat relays use the native-shaped tool.
      return { chatSearch: 'google-search' };
    },
    thinkingConfig,
  },
};

function officialProvider(config) {
  const url = config?.baseUrl?.trim().toLowerCase().replace(/\/+$/, '');
  return Object.values(providers).find(entry => entry.urls?.includes(url));
}

function isOfficialAnthropic(baseUrl) {
  return baseUrl?.trim().replace(/\/+$/, '') === BASE_URL_PRESETS.Anthropic;
}

// Relays get the same wire parameters, but only the official endpoint
// restricts the list in the effort picker.
function anthropicModel(model = '') {
  const id = String(model ?? '').replace(/^anthropic\//, '').replace(/-\d{8}$/, '');
  const legacy = /^claude-(opus|sonnet|haiku)-4-5/.test(id);
  const extended = /^claude-((fable|mythos)-5(-[12])?|opus-(5(-[56])?|4-[678])|sonnet-(5(-[56])?|4-6)|haiku-5-5)$/.test(id);
  const required = /^claude-((opus|sonnet)-5-[56]$|(fable|mythos)-)/.test(id);
  const noXhigh = /^claude-(opus|sonnet)-4-6$/.test(id);
  return { legacy, required, noXhigh, maxTokens: legacy ? 64000 : extended ? 128000 : 32000 };
}

function anthropicParameters(model, effort, cap) {
  const { maxTokens, legacy } = anthropicModel(model);
  // Messages counts thinking against max_tokens. Only a fixed budget
  // leaves a predictable amount of room for a capped answer.
  const room = Number.isInteger(cap) && cap > 0 ? Math.min(cap, maxTokens) : maxTokens;
  if (!effort) return { max_tokens: legacy ? room : maxTokens };
  // The chosen level is sent as it is. A model that rejects it reports that,
  // because replacing it would silently change the user's choice.
  if (effort === 'none') return { max_tokens: room, thinking: { type: 'disabled' } };
  if (legacy) {
    const budget_tokens = { low: 1024, medium: 4096, high: 8192, xhigh: 16384, max: 32768 }[effort];
    return { max_tokens: Math.min(maxTokens, budget_tokens + room), thinking: { type: 'enabled', budget_tokens } };
  }
  return { max_tokens: maxTokens, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort } };
}

function modelId(model) {
  return model?.replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

function shrinksImages(model) {
  return modelId(model) === 'deepseek-flash';
}

// A dated snapshot inherits its base model's input modalities. Relays use
// both dots and hyphens between version digits, and often drop "-preview".
const IMAGE_MODELS = [
  /^gpt-6-(astra|sol|luna|cyber|1-(sol|terra)|2-(sol|astra)|3-astra)$/,
  /^gpt-5(-(mini|nano|pro|codex|chat-latest))?$/,
  /^gpt-5-1(-(codex(-max|-mini)?|chat-latest))?$/,
  /^gpt-5-2(-(pro|codex|chat-latest))?$/,
  /^gpt-5-3-(codex|chat-latest)$/,
  /^gpt-5-4(-(pro|mini|nano))?$/,
  /^gpt-5-5(-pro)?$/,
  /^gpt-5-6-(sol|terra|luna|cyber)$/,
  /^gpt-(4-1(-(mini|nano))?|4o(-mini)?|4-turbo)$/,
  /^o([13](-pro)?|4-mini)$/,
  /^claude-((fable|mythos)-5(-[12])?|mythos-preview|opus-(5(-[56])?|4-[5-8])|sonnet-(5(-[56])?|4-6)|haiku-(5-5|4-5))$/,
  /^gemini-(2-0-flash(-lite)?|2-5-(pro|flash(-lite)?)|3-(flash|pro)(-preview)?|3-1-(pro(-preview)?|flash-lite)|3-5-flash(-lite)?|3-[68]-flash|4-(carbon|neon)|helium)$/,
  /^deepseek-(flash|v4-flash(-vision-exp)?)$/,
];

function supportsImages(model, choice) {
  if (typeof choice === 'boolean') return choice;
  const id = (model ?? '').toLowerCase().replace(/^[^/]+\//, '').replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
    .replace(/(\d)\.(?=\d)/g, '$1-');
  return IMAGE_MODELS.some(pattern => pattern.test(id));
}

function knownModel(config) {
  if (config?.protocol === 'anthropic-messages' && isOfficialAnthropic(config.baseUrl)) {
    const { required, noXhigh } = anthropicModel(config.model);
    return { efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'].filter(level =>
      !(required && level === 'none' || noXhigh && level === 'xhigh')) };
  }
  const provider = officialProvider(config);
  const model = modelId(config?.model);
  return provider?.models?.includes(model) ? provider : null;
}

function isOfficialOpenAI(baseUrl) {
  return officialProvider({ baseUrl }) === providers.openai;
}

// OpenAI accepts a 12-hour prompt cache on the Responses API from GPT-5.6 on.
// Later versions count as supported, so new models need no change here.
function supportsExtendedCache({ protocol = 'responses', baseUrl, model } = {}) {
  if (protocol !== 'responses' || !isOfficialOpenAI(baseUrl)) return false;
  const [, major, minor = 0] = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(model ?? '') ?? [];
  return Number(major) > 5 || (Number(major) === 5 && Number(minor) >= 6);
}

function generationBody({ body, baseUrl, providerProfileId, protocol, extendedCache }) {
  if (protocol?.id === 'anthropic-messages' || !isOfficialOpenAI(baseUrl)) return body;
  const result = { ...body };
  if (typeof providerProfileId === 'string' && providerProfileId.trim()) {
    result.prompt_cache_key = Array.from(providerProfileId).slice(0, 64).join('');
  }
  if (extendedCache === true && supportsExtendedCache({ protocol: protocol?.id, baseUrl, model: body.model })) {
    result.prompt_cache_options = { ttl: '12h' };
  }
  return result;
}

function supportsEffortUpdates(config) {
  return (config?.protocol ?? 'responses') === 'responses' && knownModel(config)?.effortUpdates === true;
}

function usesOfficialCompaction(config) {
  // OpenAI keeps file-bearing user messages verbatim. DeepSeek has no compact endpoint.
  return !officialProvider(config)?.summaryOnly;
}

function serverSearch(config = {}) {
  const base = String(config.baseUrl ?? '').replace(/\/+$/, '');
  const model = String(config.model ?? '');
  const protocol = config.protocol ?? 'responses';
  if (protocol === 'anthropic-messages') {
    return providers.anthropic.searchModel.test(model)
      ? { provider: 'anthropic', independent: true, tool: providers.anthropic.tool } : null;
  }
  if (!['responses', 'chat-completions'].includes(protocol)) return null;
  // This exact base takes precedence even for third-party models. Unlike
  // official capability checks, search historically preserves URL case.
  if (protocol === 'responses' && base === providers.openrouter.searchBase)
    return { provider: 'openrouter', tool: providers.openrouter.tool };
  for (const [provider, entry] of Object.entries(providers)) {
    if (entry === providers.anthropic || !entry.searchModel?.test(model)) continue;
    if (entry.searchApi) return { ...entry.searchApi, provider, secretId: config.secretId ?? '', baseUrl: base };
    if (protocol === 'responses') return { provider, tool: entry.tool };
    if (entry.chatRoute) return { provider, ...entry.chatRoute(base) };
  }
  return null;
}

// All current connections use these wire defaults. Keep them independent of
// model discovery and do not infer additional fields from provider names.
const chatCompat = Object.freeze({
  developerRole: false, store: false, maxTokensField: 'max_completion_tokens',
  thinkingField: 'reasoning_effort', reasoningAliases: Object.freeze(['reasoning_content', 'reasoning']),
});
const responsesCompat = Object.freeze({
  developerRole: false, store: true, maxTokensField: 'max_output_tokens', thinkingField: 'reasoning',
});

function chatSearchFields(server, tools) {
  if (server?.chatSearch === 'google-search') return { tools: [...tools, { google_search: {} }] };
  if (server?.provider === 'google') return { web_search_options: {} };
}

function chatHistoryItem(item) {
  if (item?.type || !item?.extra_content?.google?.nativeContent) return item;
  // Keep unrelated extensions when switching from native search to plain Chat.
  const { extra_content, ...message } = item;
  const { nativeContent, groundingMetadata, finishReason, safetyRatings, finishMessage, ...google } = extra_content.google;
  const remaining = { ...extra_content };
  if (Object.keys(google).length) remaining.google = google;
  else delete remaining.google;
  if (Object.keys(remaining).length) message.extra_content = remaining;
  return message;
}

function thinkingConfig(model, effort) {
  if (effort === undefined) return undefined;
  // Off must never silently become Low. Models that cannot disable thoughts
  // must reject the explicit zero budget rather than change the user's choice.
  if (effort === 'none' && /^gemini-(?:2\.5|[34])(?:[.-]|$)/.test(model)) return { thinkingBudget: 0 };
  if (/^gemini-2\.5(?:-|$)/.test(model)) {
    // Native 2.5 uses a budget, and newer models use levels. XHigh/Max have no
    // native counterpart: both use the same documented High boundary here.
    return { thinkingBudget: effort === 'low' || effort === 'minimal' ? 1024 : effort === 'medium' ? 8192 : 24576 };
  }
  if (/^gemini-[34](?:[.-]|$)/.test(model)) return { thinkingLevel: effort === 'medium' ? 'MEDIUM'
    : ['high', 'xhigh', 'max'].includes(effort) ? 'HIGH' : 'LOW' };
  return undefined;
}

// Read samples by shape, independent of the current connection. Never replace
// a stored sample, subtract a cache hit, or infer a total from missing fields.
const count = value => Number.isFinite(value) && value >= 0 ? value : null;

function inputUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  // Compatible APIs normally expose totals. Cache details are subsets, except
  // native Anthropic's explicitly disjoint input/cache-read/cache-write fields.
  if (count(usage.prompt_tokens) !== null) return usage.prompt_tokens;
  if (count(usage.input_tokens) !== null) return usage.input_tokens
    + (count(usage.cache_read_input_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0);
  return count(usage.promptTokenCount);
}

const cacheWriteUsage = usage => usage.cache_creation_input_tokens;

function cachedInputTokens(usage) {
  return usage?.prompt_tokens_details?.cached_tokens
    ?? usage?.input_tokens_details?.cached_tokens
    ?? usage?.prompt_cache_hit_tokens
    ?? usage?.cached_tokens
    ?? usage?.cachedContentTokenCount
    ?? usage?.cache_read_input_tokens;
}

// Native Gemini reports candidate and thought tokens separately.
function geminiOutput(usage) {
  const candidates = usage.candidatesTokenCount, thoughts = usage.thoughtsTokenCount;
  if (!Number.isFinite(candidates) && !Number.isFinite(thoughts)) return undefined;
  return (Number.isFinite(candidates) ? candidates : 0) + (Number.isFinite(thoughts) ? thoughts : 0);
}

function outputUsage(usage) {
  return usage.completion_tokens ?? usage.output_tokens ?? geminiOutput(usage);
}

function reasoningUsage(usage) {
  return usage.completion_tokens_details?.reasoning_tokens
    ?? usage.output_tokens_details?.reasoning_tokens
    ?? usage.output_tokens_details?.thinking_tokens
    ?? usage.reasoning_tokens
    ?? usage.thoughtsTokenCount;
}

const totalUsage = usage => usage.total_tokens ?? usage.totalTokenCount;

// Preserve the existing native bridge's Chat sample contract, including its
// omission of modality data. Both shapes are readable in compatible relays.
function geminiChatUsage(usage) {
  const output = geminiOutput(usage);
  return { ...(Number.isFinite(usage.promptTokenCount) ? { prompt_tokens: usage.promptTokenCount } : {}),
    ...(output !== undefined ? { completion_tokens: output } : {}),
    ...(Number.isFinite(usage.totalTokenCount) ? { total_tokens: usage.totalTokenCount } : {}),
    ...(Number.isFinite(usage.cachedContentTokenCount) ? { prompt_tokens_details: { cached_tokens: usage.cachedContentTokenCount } } : {}),
    ...(Number.isFinite(usage.thoughtsTokenCount) ? { completion_tokens_details: { reasoning_tokens: usage.thoughtsTokenCount } } : {}) };
}

module.exports = {
  BASE_URL_PRESETS, anthropicParameters, isOfficialAnthropic, knownModel, isOfficialOpenAI, supportsExtendedCache, generationBody, supportsEffortUpdates, usesOfficialCompaction, serverSearch, cachedInputTokens, cacheWriteUsage,
  inputUsage, outputUsage, reasoningUsage, totalUsage, geminiChatUsage, shrinksImages, supportsImages,
  chatCompat, responsesCompat, chatHistoryItem, chatSearchFields, geminiThinkingConfig: providers.google.thinkingConfig,
};
