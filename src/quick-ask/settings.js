const { DEFAULT_TOOL_CONCURRENCY, normalizeToolConcurrency } = require('./tool-scheduler');
const { normalizeProfiles, applyProfileAction, activeProfile } = require("./profiles");
const { normalizeSearchSettings } = require("./web-search");
const { DEFAULT_LANGUAGE, LANGUAGES, t } = require("./i18n");
const { DEFAULT_CONTEXT_WINDOW_TOKENS, CONNECTION_FIELDS, normalizeProviderProfiles, providerValues, providerPatch, activeProvider, selectedModel, providerForConnection } = require('./provider-profiles');
const { REASONING_LEVELS } = require("./reasoning");
const { supportsImages } = require('./provider-compat');
const DISPLAY_FIELDS = {
  fontSize: { default: 14, min: 12, max: 24, step: 1 },
  lineHeight: { default: 1.5, min: 1.2, max: 2, step: 0.1 },
  paragraphSpacing: { default: 0.65, min: 0, max: 2, step: 0.05 },
  mathSpacing: { default: 0.25, min: 0, max: 2, step: 0.05 },
  messageSpacing: { default: 12, min: 4, max: 32, step: 1 },
};
// Selection explorations follow the sidebar's text settings until they get
// their own. `null` means no own value was chosen yet.
const EXPLORATION_FIELDS = { fontSize: "explorationFontSize", lineHeight: "explorationLineHeight",
  paragraphSpacing: "explorationParagraphSpacing", mathSpacing: "explorationMathSpacing" };
const BUBBLE_COLOR_DEFAULTS = { userBubbleColor: "#086ddd", assistantBubbleColor: "#39c5bb" };

function normalizeBubbleColor(value, fallback) {
  if (typeof value !== "string") return fallback;
  const hex = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(hex)) return hex;
  if (/^#[0-9a-f]{3}$/.test(hex)) return "#" + [...hex.slice(1)].map(char => char + char).join("");
  return fallback;
}

function normalizeDisplaySettings(saved = {}) {
  const result = {};
  const number = (key, rule, fallback) => {
    const value = saved?.[key];
    return typeof value === "number" && Number.isFinite(value) && value >= rule.min && value <= rule.max ? value : fallback;
  };
  for (const [key, rule] of Object.entries(DISPLAY_FIELDS)) result[key] = number(key, rule, rule.default);
  result.explorationSeparate = saved?.explorationSeparate === true;
  for (const [key, own] of Object.entries(EXPLORATION_FIELDS)) result[own] = number(own, DISPLAY_FIELDS[key], null);
  for (const key of ["showReasoning", "showUsage"]) result[key] = typeof saved?.[key] === "boolean" ? saved[key] : true;
  result.customBubbleColors = saved?.customBubbleColors === true;
  for (const [key, fallback] of Object.entries(BUBBLE_COLOR_DEFAULTS)) result[key] = normalizeBubbleColor(saved?.[key], fallback);
  return result;
}

// The display settings as a selection exploration uses them.
function explorationDisplay(display) {
  if (!display.explorationSeparate) return display;
  const own = Object.entries(EXPLORATION_FIELDS).map(([key, field]) => [key, display[field] ?? display[key]]);
  return { ...display, ...Object.fromEntries(own) };
}

// The CSS variables that carry these settings to the sidebar or a popup.
function conversationStyles({ fontSize, lineHeight, paragraphSpacing, mathSpacing, messageSpacing }) {
  // A paragraph's own margin collapses with a formula's, so where they meet
  // only a negative margin can go below it.
  const beside = mathSpacing < paragraphSpacing ? mathSpacing - paragraphSpacing : mathSpacing;
  return {
    "--scholar-chat-font-size": `${fontSize}px`,
    "--scholar-chat-line-height": String(lineHeight),
    "--scholar-chat-paragraph-spacing": `${paragraphSpacing}em`,
    "--scholar-chat-message-spacing": `${messageSpacing}px`,
    "--scholar-chat-math-spacing": `${mathSpacing}em`,
    "--scholar-chat-math-paragraph-margin": `${Number(beside.toFixed(4))}em`,
  };
}

function quickAskDisplayPage(settings) {
  const current = () => {
    const values = typeof settings?.values === "function" ? settings.values() : settings;
    return normalizeDisplaySettings(values?.quickAsk?.display);
  };
  const number = (key, field = key) => {
    const rule = DISPLAY_FIELDS[key];
    return { name: t(settings, `display.${key}`),
      control: { type: "number", key: `quickAsk.display.${field}`, min: rule.min, max: rule.max, step: rule.step,
        validate: value => Number.isFinite(value) && value >= rule.min && value <= rule.max ? undefined : t(settings, "display.range", rule) } };
  };
  const toggle = key => ({ name: t(settings, `display.${key}`), control: { type: "toggle", key: `quickAsk.display.${key}` } });
  const group = (key, items) => ({ type: "group", heading: t(settings, `display.group.${key}`), items });
  return {
    type: "page", name: t(settings, "display.title"), desc: t(settings, "display.description"),
    items: [
      group("sidebar", Object.keys(DISPLAY_FIELDS).map(key => number(key))),
      group("exploration", [
        { ...toggle("explorationSeparate"), desc: t(settings, "display.explorationSeparateDescription") },
        ...Object.entries(EXPLORATION_FIELDS).map(([key, field]) => ({ ...number(key, field), visible: () => current().explorationSeparate })),
      ]),
      group("content", ["showReasoning", "showUsage"].map(toggle)),
      group("colors", [
        { ...toggle("customBubbleColors"), desc: t(settings, "display.customBubbleColorsDescription") },
        ...Object.keys(BUBBLE_COLOR_DEFAULTS).map(key => ({
          name: t(settings, `display.${key}`), desc: t(settings, "display.bubbleColorDescription"),
          control: { type: "color", key: `quickAsk.display.${key}`, disabled: () => !current().customBubbleColors },
        })),
      ]),
    ],
  };
}

// Quick Ask owns its settings shape, defaults, and validation. The Scholar
// Workbench host stores these values in its own data.json through the shared
// serialized writer; nothing here reaches for the Obsidian API.

// The fixed answer reserve, in tokens. It follows pi-agent's reserveTokens
// default and is deliberately not a setting.
const ANSWER_RESERVE_TOKENS = 16384;
const DEFAULT_PRESERVED_COPY_DIRECTORY = "quick-ask-preserved";

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 1 && value[end - 1] === "/") end--;
  return end === value.length ? value : value.slice(0, end);
}

function defaultQuickAskSettings() {
  return {
    enable: true,
    selectionAskButton: false,
    selectionCloseReturnsToNote: false,
    selectionExportOrder: "chronological",
    effortUpdates: false,
    display: normalizeDisplaySettings(),
    webSearch: normalizeSearchSettings(),
    protocol: "responses",
    baseUrl: "",
    secretId: "",
    model: "",
    systemPrompt: "",
    ...normalizeProfiles(),
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    toolConcurrency: DEFAULT_TOOL_CONCURRENCY,
    preservedCopy: { enabled: false, directory: DEFAULT_PRESERVED_COPY_DIRECTORY },
    ...providerValues(normalizeProviderProfiles()),
  };
}



function normalizeContextWindowTokens(value) {
  if (value === null || value === "" || value === undefined) return null;
  const tokens = typeof value === "number" ? value : Number(value);
  return Number.isInteger(tokens) && tokens > 0 ? tokens : null;
}

function normalizeBaseUrl(value) {
  return typeof value === "string" ? stripTrailingSlashes(value.trim()) : "";
}

// Keep unrecognized data only on disk, never in runtime values, request
// snapshots or exports. Compare normalized values so an unrelated save cannot
// replace an unsupported value with the fallback this reader displayed.
function settingsForSave(saved, before, next, key) {
  if (saved === undefined || before === undefined) return next;
  if (Array.isArray(next) && Array.isArray(saved)) {
    if (key === "hiddenReasoningEfforts") {
      return [...next, ...saved.filter(value => !before.includes(value) && !next.includes(value))];
    }
    // Profiles and their models can be added or removed. Match by identity,
    // never attach an older row's private fields to its new neighbour.
    const id = row => key === "models" && typeof row?.id === "string" ? row.id.trim() : row?.id;
    const old = new Map(before.map(row => [row.id, row]));
    const raw = new Map(saved.map(row => [id(row), row]));
    const rows = next.map(row => settingsForSave(raw.get(row.id), old.get(row.id), row));
    return rows.concat(saved.filter(row => !old.has(id(row))));
  }
  if (next && typeof next === "object" && !Array.isArray(next) &&
      saved && typeof saved === "object" && !Array.isArray(saved)) {
    const result = { ...saved };
    for (const field of Object.keys(before)) {
      if (!Object.hasOwn(next, field)) delete result[field];
    }
    for (const [field, value] of Object.entries(next)) {
      result[field] = settingsForSave(saved[field], before[field], value, field);
    }
    return result;
  }
  return JSON.stringify(before) === JSON.stringify(next) ? saved : next;
}

// Runtime normalization accepts partial user input: a cleared field must
// stay cleared rather than being rewritten to a valid-looking default.
function normalizeQuickAskSettings(saved) {
  const defaults = defaultQuickAskSettings();
  if (saved == null || typeof saved !== "object") return defaults;
  const values = {
    enable: typeof saved.enable === "boolean" ? saved.enable : defaults.enable,
    selectionAskButton: saved.selectionAskButton === true,
    selectionCloseReturnsToNote: saved.selectionCloseReturnsToNote === true,
    selectionExportOrder: saved.selectionExportOrder === "depth-first" ? "depth-first" : defaults.selectionExportOrder,
    effortUpdates: saved.effortUpdates === true,
    display: normalizeDisplaySettings(saved.display),
    webSearch: normalizeSearchSettings(saved.webSearch),
    protocol: typeof saved.protocol === "string" ? saved.protocol : defaults.protocol,
    baseUrl: normalizeBaseUrl(saved.baseUrl),
    secretId: typeof saved.secretId === "string" ? saved.secretId : defaults.secretId,
    model: typeof saved.model === "string" ? saved.model.trim() : defaults.model,
    systemPrompt: typeof saved.systemPrompt === "string" ? saved.systemPrompt : defaults.systemPrompt,
    ...normalizeProfiles(saved),
    contextWindowTokens: Object.hasOwn(saved, "contextWindowTokens")
      ? normalizeContextWindowTokens(saved.contextWindowTokens)
      : defaults.contextWindowTokens,
    toolConcurrency: normalizeToolConcurrency(saved.toolConcurrency),
    preservedCopy: {
      enabled: typeof saved.preservedCopy?.enabled === "boolean" ? saved.preservedCopy.enabled : defaults.preservedCopy.enabled,
      directory: typeof saved.preservedCopy?.directory === "string"
        ? stripTrailingSlashes(saved.preservedCopy.directory.trim())
        : defaults.preservedCopy.directory,
    },
  };
  const catalog = normalizeProviderProfiles(saved, values);
  // Preserve explicit legacy-field edits from older clients/imports. Catalog
  // actions always publish these compatibility fields atomically.
  const legacyPatch = Object.fromEntries(CONNECTION_FIELDS.filter(key => Object.hasOwn(saved, key)).map(key => [key, values[key]]));
  // Reading the compatibility mirror must not turn a discovered or default window into a user edit.
  const current = selectedModel(catalog.providerProfiles.find(profile => profile.id === catalog.activeProviderProfileId));
  if ((legacyPatch.model ?? current.id) === current.id && legacyPatch.contextWindowTokens === current.contextWindowTokens) {
    delete legacyPatch.contextWindowTokens;
  }
  return { ...values, ...providerPatch({ ...values, ...catalog }, legacyPatch) };
}

// Deliberately dependency-free: the plugin bundle runs in a host context that
// does not guarantee a URL constructor, and this only needs to reject a wrong
// scheme and protocol endpoint suffixes.
const ABSOLUTE_URL = /^(https?):\/\/([^\s/?#]+)([^\s?#]*)$/i;

function baseUrlError(baseUrl) {
  if (baseUrl.length === 0) return "baseUrlMissing";
  const match = ABSOLUTE_URL.exec(baseUrl);
  if (!match) return "baseUrlScheme";
  const scheme = match[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") return "baseUrlScheme";
  const path = match[3] ?? "";
  if (/\/(?:responses|chat\/completions|messages)\/?$/i.test(path)) return "baseUrlResponses";
  return null;
}

// Declarative validation runs before a request is built. It never probes the
// endpoint and never spends a billed request: a missing item is reported
// inline, and the first real question is the actual connection check.
function validateQuickAskSettings(settings) {
  const values = normalizeQuickAskSettings(settings);
  const errors = {};
  if (!["responses", "chat-completions", "anthropic-messages"].includes(values.protocol)) errors.protocol = "protocol";
  const urlError = baseUrlError(values.baseUrl);
  if (urlError) errors.baseUrl = urlError;
  if (values.model.length === 0) errors.model = "model";
  if (values.secretId.length === 0) errors.secretId = "secret";
  if (values.contextWindowTokens != null && values.contextWindowTokens <= ANSWER_RESERVE_TOKENS) {
    errors.contextWindowTokens = "contextWindowReserve";
  }
  return { valid: Object.keys(errors).length === 0, errors, values };
}

// Only a listed model on the session's own connection can replace its snapshot.
// A cleared window is a value, including when falling back to an older snapshot.
function sessionContextWindow(config, quickAsk) {
  if (quickAsk?.providerProfiles?.length) {
    const model = providerForConnection(config, quickAsk)?.models.find(item => item.id === config.model);
    if (model) return model.contextWindowTokens;
  }
  if (config && Object.hasOwn(config, "contextWindowTokens")) return config.contextWindowTokens;
  return normalizeQuickAskSettings(quickAsk).contextWindowTokens;
}

// Image support is never part of the session snapshot. A missing or ambiguous
// connection leaves only the name-based default.
function sessionSupportsImages(config, quickAsk) {
  const model = providerForConnection(config, quickAsk)?.models.find(item => item.id === config.model);
  return supportsImages(config?.model, model?.supportsImages);
}

function sessionConfigSnapshot(settings, { createdAt } = {}) {
  const values = normalizeQuickAskSettings(settings);
  const provider = activeProvider(values);
  return {
    systemProfileId: activeProfile(values).id,
    systemProfileName: activeProfile(values).name,
    providerProfileId: provider.id,
    providerSearchMode: provider.searchMode,
    protocol: values.protocol,
    baseUrl: values.baseUrl,
    model: values.model,
    secretId: values.secretId,
    systemPrompt: values.systemPrompt,
    contextWindowTokens: values.contextWindowTokens,
    language: LANGUAGES.includes(settings?.language) ? settings.language : DEFAULT_LANGUAGE,
    createdAt: createdAt ?? null,
  };
}

// Settings that leave this machine never carry a secret value: only the
// SecretStorage reference name is stored. The redaction is an allowlist, so a
// future field cannot leak into an export by default.
function redactQuickAskSettings(settings) {
  const values = normalizeQuickAskSettings(settings);
  return {
    ...(typeof settings?.providerProfileId === 'string' ? {
      providerProfileId: settings.providerProfileId,
      providerSearchMode: settings.providerSearchMode === 'independent' ? 'independent' : 'mixed',
    } : {}),
    ...(Object.hasOwn(REASONING_LEVELS, settings?.reasoningEffort)
      ? { reasoningEffort: settings.reasoningEffort } : {}),
    ...(Number.isInteger(settings?.configurationVersion) ? { configurationVersion: settings.configurationVersion } : {}),
    ...(typeof settings?.systemProfileId === "string" ? { systemProfileId: settings.systemProfileId, systemProfileName: settings.systemProfileName ?? null } : {}),
    ...(Object.hasOwn(settings ?? {}, "providerProfileName") ? { providerProfileName: settings.providerProfileName } : {}),
    enable: values.enable,
    selectionAskButton: values.selectionAskButton,
    selectionCloseReturnsToNote: values.selectionCloseReturnsToNote,
    ...(Object.hasOwn(settings ?? {}, "selectionExportOrder") ? { selectionExportOrder: values.selectionExportOrder } : {}),
    display: { ...values.display },
    webSearch: { ...values.webSearch },
    protocol: values.protocol,
    baseUrl: values.baseUrl,
    model: values.model,
    systemPrompt: values.systemPrompt,
    ...normalizeProfiles(values),
    contextWindowTokens: values.contextWindowTokens,
    toolConcurrency: values.toolConcurrency,
    preservedCopy: { ...values.preservedCopy },
    // The SecretStorage reference name is deliberately kept: the copy must stay
    // usable after an import, and a reference is not a credential. The value it
    // names is what never leaves SecretStorage.
    secretId: values.secretId,
    ...normalizeProviderProfiles(values),
  };
}

module.exports = {
  BUBBLE_COLOR_DEFAULTS,
  normalizeBubbleColor,
  DISPLAY_FIELDS,
  EXPLORATION_FIELDS,
  normalizeDisplaySettings,
  conversationStyles,
  explorationDisplay,
  quickAskDisplayPage,
  ANSWER_RESERVE_TOKENS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_PRESERVED_COPY_DIRECTORY,
  defaultQuickAskSettings,
  settingsForSave,
  normalizeQuickAskSettings,
  normalizeToolConcurrency,
  normalizeContextWindowTokens,
  normalizeBaseUrl,
  baseUrlError,
  validateQuickAskSettings,
  sessionConfigSnapshot,
  sessionContextWindow,
  sessionSupportsImages,
  redactQuickAskSettings,
};

function applyQuickAskPatch(target, patch) {
  if (!patch || typeof patch !== "object") return 0;
  const search = { ...target.webSearch, ...patch.webSearch, secretIds: { ...target.webSearch?.secretIds, ...patch.webSearch?.secretIds } };
  if (Object.hasOwn(patch.webSearch ?? {}, "secretId")) search.secretIds[search.provider] = patch.webSearch.secretId;
  if (Object.hasOwn(patch.webSearch ?? {}, "provider") && patch.webSearch.provider !== target.webSearch?.provider) search.secretId = search.secretIds[patch.webSearch.provider] ?? "";
  const normalized = normalizeQuickAskSettings({ ...target, ...patch, providerProfiles: undefined, activeProviderProfileId: undefined,
    webSearch: search, display: { ...target.display, ...patch.display }, preservedCopy: { ...target.preservedCopy, ...(patch.preservedCopy ?? {}) } });
  let applied = 0;
  if (patch.profileAction) {
    Object.assign(target, applyProfileAction(target, patch.profileAction, { language: patch.profileAction.language }));
    applied++;
  } else if (Object.hasOwn(patch, 'systemPrompt') || Object.hasOwn(patch, 'systemProfiles') || Object.hasOwn(patch, 'activeSystemProfileId') || Object.hasOwn(patch, 'initialProfilesVersion')) {
    const incoming = { ...target, ...patch };
    if (Object.hasOwn(patch, 'systemProfiles') && !Object.hasOwn(patch, 'initialProfilesVersion')) delete incoming.initialProfilesVersion;
    // Catalog-only updates choose their own active prompt. Legacy-only edits
    // remain authoritative; mixed action patches use the action exclusively.
    if (!Object.hasOwn(patch, 'systemPrompt')) delete incoming.systemPrompt;
    const catalog = normalizeProfiles(incoming);
    const current = catalog.systemProfiles.find(profile => profile.id === catalog.activeSystemProfileId);
    if (Object.hasOwn(patch, 'systemPrompt')) {
      current.prompt = normalized.systemPrompt;
      if (!Object.hasOwn(patch, 'systemProfiles')) current.showDefaultRole = false;
    }
    Object.assign(target, catalog, { systemPrompt: current.prompt });
    applied++;
  }
  for (const field of ["enable", "selectionAskButton", "selectionCloseReturnsToNote", "selectionExportOrder", "protocol", "baseUrl", "secretId", "model", "contextWindowTokens", "toolConcurrency"]) {
    if (Object.hasOwn(patch, field) && target[field] !== normalized[field]) {
      target[field] = normalized[field];
      applied += 1;
    }
  }
  // One-way (ADR 0028): once accepted, keeping the cached prefix on GPT-6 effort
  // changes stays on, so sessions never mix the two ways of changing effort.
  if (patch.effortUpdates === true && target.effortUpdates !== true) {
    target.effortUpdates = true;
    applied += 1;
  }
  if (patch.preservedCopy && typeof patch.preservedCopy === "object") {
    for (const field of ["enabled", "directory"]) {
      if (Object.hasOwn(patch.preservedCopy, field) && target.preservedCopy[field] !== normalized.preservedCopy[field]) {
        target.preservedCopy[field] = normalized.preservedCopy[field];
        applied += 1;
      }
    }
  }
  if (patch.webSearch && typeof patch.webSearch === "object" && JSON.stringify(target.webSearch) !== JSON.stringify(normalized.webSearch)) {
    target.webSearch = normalized.webSearch; applied++;
  }
  if (patch.display && typeof patch.display === "object") {
    const changed = new Set(Object.keys(patch.display));
    // Own exploration settings start from what the exploration looks like now.
    if (normalized.display.explorationSeparate && !target.display.explorationSeparate) {
      for (const [key, own] of Object.entries(EXPLORATION_FIELDS)) if (normalized.display[own] === null) {
        normalized.display[own] = normalized.display[key];
        changed.add(own);
      }
    }
    for (const field of Object.keys(normalized.display)) {
      if (changed.has(field) && target.display[field] !== normalized.display[field]) {
        target.display[field] = normalized.display[field];
        applied += 1;
      }
    }
  }
  const providers = providerPatch(target, patch);
  if (JSON.stringify(target.providerProfiles) !== JSON.stringify(providers.providerProfiles) || target.activeProviderProfileId !== providers.activeProviderProfileId || patch.providerAction || Object.hasOwn(patch, 'providerProfiles')) applied++;
  Object.assign(target, providers);
  return applied;
}


module.exports.applyQuickAskPatch = applyQuickAskPatch;
