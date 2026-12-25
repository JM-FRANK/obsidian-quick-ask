const { effectiveRecords, latestTurn, recoverableDraft, changedConnection, connectionKey, portableItems, compactionUsage } = require("./session-editing");
const { providerSearchMode } = require("./provider-profiles");
const { providerReasoningEfforts, supportsEffortUpdates, usesOfficialCompaction } = require("./provider-adapter");
const { runProviderSearch, mixedSearchErrorHint } = require("./provider-search");
const { PROCESS_VERSION, createTurnProcess } = require("./turn-process");
const { geminiSearchWire, buildGeminiSearchBody } = require("./gemini-search");
const { imagePaths: normalizeImagePaths } = require("./images");
const { normalizeReasoningEffort } = require("./reasoning");
const { protocolFor, isMessage, messageText, isToolOutput, toolOutputId, callsFromItem, responsesCallId } = require("./protocol");
const { createImageTurn } = require('./image-selection');
const { createImageHistory } = require('./image-tool-results');
const { calibratedOccupancy } = require('./occupancy');
const { toolSummary, parameters: toolParameters, updateToolGroups, sourceSummary } = require('./tool-history');
const { WEB_SEARCH_TOOL, normalizeSearchSettings, searchRoute, responseSources, responseSuggestions, normalizeSources, citedAnswer } = require("./web-search");
const { createSearchClient } = require("./search-client");
const { createStore } = require("zustand/vanilla");
const { missingToolResults, replayHistory, applyRecord, rememberImages, appendCanonicalItem, applyCompactedSurface, recordUsage, effortAnchorFor } = require("./history-replay");
const { canonicalItem, checkConversion, declaresNeutral, imageRef, origin, sourceConfig } = require("./session-format");
const { createProjectionPublisher } = require("./stream-presentation");
const { deriveTitle, isSupportedSession, hasUnknownSchema, unknownFeatures, replayRecords } = require("./sessions");
const {
  streamAttempt, createRetryPolicy, normalizeError,
  isResponsesFunctionCall,
  isResponsesWebSearchCall,
  parseToolArguments, isResponsesStateUnsupported,
} = require("./transport");
const { renderTurn, renderContextEnvelope, renderSearchState, RENDERER_VERSION, buildInstructions, getFullFileTool } = require("./prompt-renderer");
const { createContextProjection } = require('./context-projection');
const { withSelectionUnits } = require('./selection-position');
const { acceptedExplorations } = require('./selection-transfer');
const { validateQuickAskSettings, normalizeQuickAskSettings, ANSWER_RESERVE_TOKENS, sessionContextWindow } = require("./settings");
const { createToolLoop, TOOL_NAMES } = require("./tool-loop");
const { createToolExecutor, GET_IMAGE_TOOL } = require("./tool");
const { createAbortController } = require("./transport");
const {
  priceProspectiveRequest, capacityBudget, contextOccupancy, shouldCompact,
  createTurnUsage, createSessionUsage,
} = require("./tokens");
const {
  CompactionTransaction, chooseRetainedTail, selectCompactionRange, compactionCoordinates,
  buildSummaryInstruction, frameSummary, requestOfficialCompaction,
  requestInputTokens, measureItems, measureText, replayCompactionSurface,
} = require("./compaction");
const { ANSWER_RESERVE_TOKENS: RESERVE } = require("./settings");

// The Quick Ask conversation runtime: one turn at a time per session, at most
// three turns in flight across sessions, durable state before every request,
// and a complete local canonical item history that stays authoritative even
// when the endpoint supports server-side state.

const MAX_CONCURRENT_TURNS = 3;
const SESSION_RELOAD = Object.freeze({ code: "SESSION_RELOAD", message: "Reload this conversation before sending." });
const STREAM_EVENT_KINDS = Object.freeze([
  "created", "text-delta", "reasoning-summary-delta", "reasoning-text-delta",
  "function-call-delta", "function-call", "usage", "diagnostic", "terminal",
]);

function createConversation(options) {
  const {
    sessionStore,
    tracker,
    trackerFor = () => tracker,
    isEnabled = () => true,
    environment,
    getSettings,
    onSessionChange = () => {},
    policy = createRetryPolicy(),
    idleTimeoutMs,
    // The read-only tool surface. A caller without a vault still gets a valid
    // executor that answers every call with the normalized missing-file text.
    toolExecutor = createToolExecutor({ vault: options.environment?.vault ?? { readText: async () => null }, images: options.environment?.images,
      getMaxConcurrent: () => normalizeQuickAskSettings(getSettings()?.quickAsk).toolConcurrency }),
    getContextBudget = () => null,
  } = options;

  const searchClient = createSearchClient(environment);
  // Plugin-executed search keeps one fixed declaration whether search is on or
  // off, so the switch never changes the tool prefix; <web_search enabled>
  // messages carry the state. Provider-executed search can only be withheld.
  function toolsFor(state, rendererVersion = RENDERER_VERSION, searchRoute = state.requestSearch) {
    const route = searchRoute?.kind && searchRoute.kind !== "off" ? searchRoute : null;
    const protocol = protocolFor(state.config);
    const tools = [protocol.functionTool(getFullFileTool(rendererVersion)), protocol.functionTool(GET_IMAGE_TOOL)];
    if (route?.kind === "server") {
      if (route.tool) tools.push(route.tool);
    } else if (route || configuredSearchRoute(state).kind !== "server") {
      tools.push(protocol.functionTool(WEB_SEARCH_TOOL));
    }
    return tools;
  }

  // The search mode is a live preference of the matching connection, also after
  // session edits. The saved mode applies only without a unique match.
  function searchConfig(state) {
    return { ...state.config, providerSearchMode: providerSearchMode(state.config, getSettings()?.quickAsk) };
  }
  // Freeze the window from the first staging read through retries and tool calls.
  // Only undefined means idle. A null window disables proactive compaction.
  function requestCapacity(state) {
    if (state.staging) return state.staging.capacity;
    if (state.requestCapacity !== undefined) return state.requestCapacity;
    return sessionContextWindow(state.config, getSettings()?.quickAsk);
  }

  // The route search would take if enabled, which decides the tool surface.
  function configuredSearchRoute(state) {
    return searchRoute(true, normalizeSearchSettings(getSettings()?.quickAsk?.webSearch), searchConfig(state));
  }

  // A state message is added only when the latest one in the history about to
  // be sent differs, or there is none (a new session or after compaction).
  // State messages are recognized by the mark the plugin gave them, never by
  // text, so a question with the same text is still a question.
  function searchStateItems(state, staged) {
    const enabled = typeof staged.searchEnabled === "boolean" ? staged.searchEnabled : searchEnabled(state.sessionId);
    const previous = currentSurface(state).findLast(item => state.searchStates.has(item));
    if (previous && state.searchStates.get(previous) === enabled) return [];
    const message = protocolFor(state.config).userMessage(renderSearchState(enabled));
    state.searchStates.set(message, enabled);
    return [message];
  }

  // Where the endpoint supports it, an effort change is appended as a
  // configuration_update before the next user message while the request-level
  // effort stays at the anchor sent when the current prefix began.
  function effortPlan(state, desired) {
    if (!supportsEffortUpdates(state.config)) return { topLevel: desired, update: null };
    // Updates from another connection are dropped when sent, so only this
    // connection's own updates decide the effort it will apply.
    const latest = currentSurface(state).findLast(item => item?.type === "configuration_update" && item.reasoning?.effort && ownItem(state, item));
    // Off by default, because Quick Ask 1.1.0 cannot switch models in a
    // session holding updates (ADR 0028). A request that still carries one keeps
    // using updates, so a stale update never overrides the chosen effort.
    if (!latest && normalizeQuickAskSettings(getSettings()?.quickAsk).effortUpdates !== true) return { topLevel: desired, update: null };
    const topLevel = anchoredEffort(state) ?? desired;
    const effective = latest?.reasoning.effort ?? topLevel;
    return { topLevel, update: effective === desired ? null : { type: "configuration_update", reasoning: { effort: desired } } };
  }

  // The request-level effort this connection last sent, if still available.
  function anchoredEffort(state) {
    const anchor = state.effortAnchor;
    return anchor && anchor.connection === connectionKey(state.config)
      && availableReasoningEfforts(state.sessionId).includes(anchor.effort) ? anchor.effort : null;
  }

  // Items that precede the turn's Context and question.
  function turnLeadItems(state, staged) {
    const { update } = effortPlan(state, staged.reasoningEffort ?? state.requestEffort ?? reasoningEffort(state.sessionId));
    return [...(update ? [update] : []), ...searchStateItems(state, staged)];
  }

  function searchEnabled(sessionId) {
    const state = stateFor(sessionId);
    return typeof state.searchEnabled === "boolean" ? state.searchEnabled : normalizeSearchSettings(getSettings()?.quickAsk?.webSearch).defaultEnabled;
  }
  // Draft controls stay in memory. Their request/post-send state is committed
  // once in turn/started, after validation, rather than on every click.
  async function setSearchEnabled(sessionId, enabled) {
    const state = stateFor(sessionId);
    if (state.readOnly) return searchEnabled(sessionId);
    state.searchRevision = (state.searchRevision ?? 0) + 1;
    state.searchEnabled = enabled === true;
    state.searchDirty = true;
    pushProjection(state, { kind: "search-state", enabled: state.searchEnabled });
    return state.searchEnabled;
  }
  function availableReasoningEfforts(sessionId) {
    return providerReasoningEfforts(stateFor(sessionId).config, getSettings()?.quickAsk);
  }
  function reasoningEffort(sessionId) {
    const state = stateFor(sessionId);
    return normalizeReasoningEffort(state.reasoningEffort ?? state.config?.reasoningEffort, availableReasoningEfforts(sessionId));
  }
  function setReasoningEffort(sessionId, value) {
    const state = stateFor(sessionId);
    if (state.readOnly) return reasoningEffort(sessionId);
    state.reasoningEffort = normalizeReasoningEffort(value, availableReasoningEfforts(sessionId));
    state.reasoningDirty = true;
    pushProjection(state, { kind: "reasoning-effort", value: state.reasoningEffort });
    return state.reasoningEffort;
  }
  function nextSearchRoute(sessionId) {
    const state = stateFor(sessionId);
    return searchRoute(searchEnabled(sessionId), normalizeSearchSettings(getSettings()?.quickAsk?.webSearch), searchConfig(state));
  }
  function validateSearchForSend(sessionId, enabled = searchEnabled(sessionId)) {
    const state = stateFor(sessionId);
    const settings = normalizeSearchSettings(getSettings()?.quickAsk?.webSearch);
    const route = searchRoute(enabled, settings, searchConfig(state));
    const errors = {};
    if (route.kind === "invalid") errors[route.error] = true;
    if (["independent", "provider-api"].includes(route.kind) && !environment.secrets.resolve(route.secretId)?.trim()) errors.searchSecret = true;
    return { valid: Object.keys(errors).length === 0, errors, route };
  }
  // Per-session live state. Everything durable also lands in the JSONL log.
  const sessionStores = new Map();
  const publishers = new Map();

  function stateFor(sessionId) {
    let state = sessionStores.get(sessionId)?.getState().state;
    if (!state) {
      state = {
        sessionId,
        usage: createTurnUsage(),
        sessionUsage: createSessionUsage(),
        occupancyAnchor: null,
        compactedSurface: null,
        config: null,
        contextProjection: createContextProjection(),
        items: [],
        itemOrigins: new WeakMap(),
        searchStates: new WeakMap(),
        authorizedImagePaths: new Set(),
        imageHistory: createImageHistory(),
        toolGroups: [],
        lastResponseId: null,
        storedState: false,
        nonStreaming: false,
        turn: null,
      };
      const store = createStore(() => ({ state, projection: null }));
      store.subscribe(value => { if (value.projection) onSessionChange(sessionId, value.projection); });
      sessionStores.set(sessionId, store);
      publishers.set(sessionId, createProjectionPublisher(environment.scheduler, projection => store.setState({ state, projection })));
    }
    return state;
  }

  function runningTurns() {
    let count = 0;
    for (const store of sessionStores.values()) if (store.getState().state.preparing || store.getState().state.turn?.status === "running") count += 1;
    return count;
  }

  // Rebuild in-memory state by replaying the durable log.
  async function load(sessionId, { onParsed = null, editing = false } = {}) {
    const raw = await sessionStore.readLog(sessionId);
    const state = stateFor(sessionId);
    let records;
    try {
      records = replayRecords(raw);
    } catch (error) {
      // Do not keep a previously loaded request surface writable after a
      // newly synchronized log fails envelope or coordinate validation.
      state.readOnly = true;
      state.reloadRequired = true;
      throw error;
    }
    const parsed = { ...raw, records: effectiveRecords(records),
      unknownFeatures: raw.unknownFeatures ?? unknownFeatures(raw.records) };
    if (state.editing && !editing) throw new Error("Session is being edited");
    if (parsed.missing) throw new Error(`Quick Ask session ${sessionId} does not exist`);
    if (hasUnknownSchema(parsed)) {
      state.reloadRequired = true;
      throw Object.assign(new Error("Unsupported session schema. Update Quick Ask."), { code: "UNKNOWN_SCHEMA", version: parsed.version ?? parsed.header.schemaVersion });
    }
    state.readOnly = parsed.unknownFeatures.length > 0;
    // A live send, staged or running, owns the state and its tracker.
    if (state.activeController || state.turn?.controller || state.staging) {
      if (onParsed) await onParsed(parsed);
      return { state, parsed };
    }
    if (!parsed.header || !isSupportedSession(parsed)) throw new Error("Quick Ask session is unavailable");
    // Let the view paint a recent-history window before full model replay,
    // pricing and tracked-file reconciliation. This never truncates context.
    if (onParsed) await onParsed(parsed);
    // A background run may have started while the preview yielded to paint.
    if (state.activeController || state.turn?.controller || state.staging) return { state, parsed };
    // The old-reader projection of a future log is for preview only. It
    // cannot grant file or image access, even on a read-only tracker.
    const history = state.readOnly ? parsed.records.filter(r =>
      !["item/input", "item/output"].includes(r.kind) && !r.kind.startsWith("compaction/")) : parsed.records;
    replayHistory(state, {
      header: parsed.header,
      records: history,
      rawRecords: records,
      quickAskSettings: getSettings()?.quickAsk,
    });
    trackerFor(sessionId).restore?.(history, { readOnly: state.readOnly });
    // A future feature may change tool pairing. Never build a request even
    // for a local estimate, or treat an unfinished historical turn as live.
    if (state.readOnly) {
      if (state.turn?.status === "running") state.turn.status = "interrupted";
      return { state, parsed };
    }
    // A replay can happen after a configuration edit, without view activation.
    // Reconcile on the next send even if a modify event preceded that replay.
    for (const file of trackerFor(sessionId).trackedFiles?.() ?? []) trackerFor(sessionId).modifiedFile?.(file.path);
    // Replay must never contact a provider, even near capacity. Price only the
    // restored active generation after the tracked files have been restored.
    // A cross-connection price needs a balanced portable history. Recovery
    // must be able to open the log before those missing results exist.
    state.toolRepair = missingToolResults(history, state.config)[0];
    if (!state.toolRepair) committedPrice(state);
    state.upgradeGuard = await sessionStore.guardUpgrade?.(sessionId, raw);
    state.reloadRequired = false;
    return { state, parsed, ...(editing && { raw }) };
  }

  function renderTurnInput(state, staged) {
    const { userMessage } = protocolFor(state.config);
    const items = [...turnLeadItems(state, staged), ...renderTurn({
      mutations: staged.additions, question: staged.question, userMessage,
      rendererVersion: staged.rendererVersion ?? RENDERER_VERSION,
    })];
    const question = items.pop();
    const explorations = (staged.explorations ?? []).map(({ path, turns, text }) => {
      const index = items.length;
      items.push(userMessage(text));
      return { index, path, turns };
    });
    items.push(question);
    return { items, explorations };
  }

  function requestInput(state, staged) {
    const turn = staged.continuation
      ? staged.continuation
      : (staged.question || staged.imagePaths?.length || staged.images?.length ? renderTurnInput(state, staged).items : []);
    if (!staged.continuation && !staged.accepted && staged.images?.length) {
      state.imageHistory.stage(turn.at(-1), staged.images);
    }
    if (state.storedState && state.lastResponseId && !staged.localReplay) {
      // Server state is preferred: send only the new input.
      return { input: Array.isArray(turn) ? turn : staged.toolContinuation ?? [], previousResponseId: state.lastResponseId };
    }
    // Local replay rebuilds the whole request from canonical items. A
    // compaction is an explicit prefix discontinuity: the compacted surface
    // replaces the shadowed items, and every still-tracked Context File is
    // reintroduced as a path reference.
    const surface = currentSurface(state);
    // Tool continuation items have already been appended to the canonical
    // surface by runToolContinuation. Replaying them again duplicates calls.
    return { input: modelItems(state, staged.continuation ? [...surface] : [...surface, ...turn]), previousResponseId: null };
  }

  function ownItem(state, item, key = connectionKey(state.config)) {
    const origin = state.itemOrigins.get(item);
    return origin === undefined || origin.connection === key;
  }
  // Items from another connection lose their provider-specific parts; items
  // this connection produced are sent exactly as recorded.
  function modelItems(state, items, target = state.config, legacy = false) {
    const projected = state.contextProjection.items(items);
    const key = connectionKey(target);
    const origin = index => state.itemOrigins.get(items[index]);
    const own = (_, index) => ownItem(state, items[index], key);
    if (!legacy && items.every(own)) return projected;
    return portableItems(projected, target.protocol,
      (_from, to, index) => state.imageHistory.copy(items[index], to), own, origin, legacy);
  }

  // Messages groups and rewraps items on the wire. Mixed sessions measure that
  // form. Other sessions keep the estimates their logs already hold.
  function wireItems(state, items) {
    const { historyMessages } = protocolFor(state.config);
    return state.mixedProtocols && historyMessages ? historyMessages(items) : items;
  }

  function usableCompaction(state) {
    const checkpoint = state.compactedSurface;
    if (!checkpoint) return false;
    return !checkpoint.providerOutput?.length || state.compactedConnection === connectionKey(state.config);
  }
  function currentSurface(state) {
    return usableCompaction(state) ? activeSurface(state) : state.items;
  }

  // The compacted surface, in the confirmed order: references to still-tracked
  // Context Files in first-added order, then the
  // compacted checkpoint output, then the retained recent tail. Each part
  // appears exactly once.
  function activeSurface(state) {
    return [...trackedFileReferences(state), ...compactionHistory(state)];
  }

  // Active checkpoint and recent items only. Tracked file references are inserted
  // separately and shadowed raw history must not return on a second compaction.
  function compactionHistory(state) {
    if (!usableCompaction(state)) return state.items;
    const checkpoint = state.compactedSurface;
    const framed = checkpoint.checkpoint?.framed ?? checkpoint.framed;
    return [
      ...(checkpoint.providerOutput ?? []),
      ...(framed ? [protocolFor(state.config).userMessage(framed)] : []),
      ...(state.compactedItems ?? []),
    ];
  }

  function trackedPaths(state) {
    const tracked = typeof trackerFor(state.sessionId).trackedFiles === "function" ? trackerFor(state.sessionId).trackedFiles() : [];
    return tracked.filter((file) => typeof file.observedRawText === "string" && file.status !== "staged").map(file => file.path);
  }

  // Compaction preserves tracked paths without injecting their bodies again.
  // The retained tail stays verbatim; get-full-file can retrieve current text.
  // The list is fixed when the checkpoint is made, so files added later stay
  // in their own turns instead of moving in front of the checkpoint. Older
  // checkpoints without a list follow the live tracker.
  function trackedFileReferences(state) {
    const paths = Array.isArray(state.compactedSurface?.references) ? state.compactedSurface.references : trackedPaths(state);
    return paths.map(path => protocolFor(state.config).userMessage(renderContextEnvelope([
      { kind: "reference", path },
    ], { rendererVersion: RENDERER_VERSION })));
  }

  function buildBody(state, staged, projectedRequest = null, { maxOutputTokens, searchRoute = state.requestSearch, effort = null } = {}) {
    staged = { ...staged, rendererVersion: RENDERER_VERSION };
    const config = state.config ?? {};
    const settings = normalizeQuickAskSettings(getSettings()?.quickAsk ?? config);
    const { input, previousResponseId } = projectedRequest ?? requestInput(state, staged);
    const body = protocolFor(state.config).buildRequestBody({
      reasoningEffort: effort ?? effortPlan(state, state.requestEffort ?? reasoningEffort(state.sessionId)).topLevel,
      instructions: buildInstructions({ rendererVersion: staged.rendererVersion ?? RENDERER_VERSION, customSystemPrompt: config.systemPrompt ?? settings.systemPrompt }),
      input,
      tools: toolsFor(state, staged.rendererVersion ?? RENDERER_VERSION, searchRoute),
      toolChoice: searchRoute?.kind === "server" ? (searchRoute.toolChoice ?? "auto") : "auto",
      parallelToolCalls: true,
      serverSearch: searchRoute?.kind === "server" ? searchRoute : undefined,
      previousResponseId,
      store: state.storedState,
      model: config.model ?? settings.model,
      maxOutputTokens,
    });
    return searchRoute?.native ? buildGeminiSearchBody(body) : body;
  }

  async function materializeImages(state, items, { active = items, pendingImages = [], signal = state.activeController?.signal } = {}) {
    return state.imageHistory.materialize(items, {
      source: environment.images, turn: state.imageTurn, active,
      allowlist: state.authorizedImagePaths, protocol: protocolFor(state.config), pendingImages, signal,
      async commit(changes) {
        try {
          await sessionStore.append(state.sessionId, "session/images", { changes }, { upgradeGuard: state.upgradeGuard });
        } catch {
          // The log may already be durable even if its index update failed.
          state.reloadRequired = true;
          throw SESSION_RELOAD;
        }
        state.committedPriceCache = null;
        pushProjection(state, { kind: "images", changes });
      },
    });
  }

  // A rejected signature is a durable change to replay, shared by questions,
  // tool continuations and summaries. Never retry the replacement request.
  async function streamHistory(state, options) {
    const result = await streamAttempt(options);
    if (result.accepted || result.ok || options.signal?.aborted) return result;
    const body = options.protocol.retryWithoutThinking?.(result.error, options.body);
    if (!body) return result;
    const kind = "session/thinking-discarded";
    const payload = { origin: origin(state.config) };
    try {
      await sessionStore.append(state.sessionId, kind, payload, { upgradeGuard: state.upgradeGuard });
    } catch {
      state.reloadRequired = true;
      return { ...result, error: SESSION_RELOAD };
    }
    applyRecord(state, { kind, payload });
    if (!options.summary) state.turn.requestMeasurement = priceLocalRequest(state, state.turn).measurement;
    return streamAttempt({ ...options, body, nonStreaming: result.nonStreaming, policy: { decide: () => ({ retry: false }) } });
  }

  async function buildModelBody(state, staged, signal = null) {
    const request = requestInput(state, staged);
    const input = await materializeImages(state, request.input, { signal });
    const { measurement } = priceLocalRequest(state, { ...staged, inputItems: request.input });
    return { body: buildBody(state, staged, { ...request, input }), measurement };
  }

  function resolveApiKey(state) {
    const secretId = state.config?.secretId ?? "";
    return secretId ? environment.secrets.resolve(secretId) : null;
  }

  // Validate declaratively before building a request. The first real question
  // is the connection check, so nothing here probes the endpoint.
  function validateForSend(state) {
    const config = state.config ?? {};
    const merged = normalizeQuickAskSettings({
      ...normalizeQuickAskSettings(getSettings()?.quickAsk),
      ...config,
      contextWindowTokens: requestCapacity(state),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.model ? { model: config.model } : {}),
      ...(config.secretId ? { secretId: config.secretId } : {}),
    });
    const result = validateQuickAskSettings(merged);
    if (!result.valid) return { valid: false, errors: result.errors, settings: merged };
    if (!resolveApiKey(state)) {
      return { valid: false, errors: { secretId: "secret" }, settings: merged };
    }
    return { valid: true, errors: {}, settings: merged };
  }

  // Price the complete prospective request against the configured capacity and
  // report which pending Context Files occupy the most estimated tokens.
  function priceLocalRequest(state, { question = "", additions = [], rendererVersion = RENDERER_VERSION, inputItems = null, ...staged }) {
    rendererVersion = RENDERER_VERSION;
    const budget = capacityBudget(requestCapacity(state), { reserveTokens: RESERVE });
    const items = inputItems ?? requestInput(state, { question, additions, rendererVersion, ...staged, localReplay: true }).input;
    const imageKeys = state.imageHistory.keys(items);
    const protocol = protocolFor(state.config);
    const history = state.imageHistory.estimateItems(state.contextProjection.items(items), protocol);
    const route = state.mixedProtocols && !state.activeController ? nextSearchRoute(state.sessionId) : state.requestSearch;
    const price = priceProspectiveRequest({
      instructions: buildInstructions({ rendererVersion, customSystemPrompt: state.config?.systemPrompt ?? "" }),
      tools: toolsFor(state, rendererVersion, route),
      items: wireItems(state, history),
      reserveTokens: budget.configured ? RESERVE : 0,
    });
    const estimatedInput = price.total - price.components.reserve;
    const occupancy = calibratedOccupancy(state.occupancyAnchor, estimatedInput, imageKeys);
    return { budget, price, occupancy, estimatedInput,
      measurement: { localTokens: estimatedInput, imageKeys } };
  }

  function committedPrice(state) {
    if (state.readOnly || state.toolRepair) return { price: null, occupancy: null };
    const references = state.compactedSurface ? JSON.stringify(trackedFileReferences(state)) : null;
    const key = [state.items.length, state.compactedSurface, state.config, state.requestSearch, references, state.searchRevision, requestCapacity(state)];
    if (!state.committedPriceCache || key.some((value, index) => value !== state.committedPriceCache.key[index])) {
      state.committedPriceCache = { key, value: priceLocalRequest(state, {}) };
    }
    const local = state.committedPriceCache.value;
    state.lastPrice = local.price;
    // Anchors can change without canonical items changing.
    return { ...local, occupancy: calibratedOccupancy(state.occupancyAnchor, local.estimatedInput, local.measurement.imageKeys) };
  }

  async function pricePendingRequest(state, { question, additions, rendererVersion = RENDERER_VERSION, allowCompaction = true, images = [], explorations = [] }) {
    if (state.readOnly) return { blocked: true };
    const local = priceLocalRequest(state, { question, additions, rendererVersion, images, explorations });
    const { budget, price } = local;
    let { occupancy } = local;
    if (!budget.configured) return { blocked: false, needsCompaction: false, price, occupancy };

    const nearLimit = Math.max(price.total, occupancy.tokens) > budget.inputBudget * 0.8;
    let exactInput = null;
    if (nearLimit && protocolFor(state.config).inputTokens && !state.inputTokensUnsupported) {
      const exact = await requestInputTokens({
        network: environment.network,
        baseUrl: state.config?.baseUrl ?? normalizeQuickAskSettings(getSettings()?.quickAsk).baseUrl,
        apiKey: resolveApiKey(state),
        body: (await buildModelBody(state, { question, additions, rendererVersion, images, explorations }, state.activeController?.signal)).body,
        signal: state.activeController?.signal,
      });
      if (exact.supported === true) {
        exactInput = exact.inputTokens;
        state.exactInputTokens = exactInput;
        occupancy = contextOccupancy({ anchor: { inputTokens: exactInput } });
      } else if (exact.supported === false) {
        state.inputTokensUnsupported = true;
      }
    }
    const exceedsCapacity = (exactInput ?? occupancy.tokens) + RESERVE > budget.capacity;
    const pressure = exceedsCapacity || shouldCompact({ occupancyTokens: occupancy.tokens, capacityTokens: budget.capacity });
    // Give a replaceable history prefix a chance to shrink before rejecting
    // the pending question. A first oversized file has no such prefix.
    const history = compactionHistory(state);
    const range = selectCompactionRange({ items: history,
      retained: chooseRetainedTail({ items: history, capacityTokens: budget.capacity }).items });
    const needsCompaction = allowCompaction && pressure && range.balanced && range.items.length > 0;
    if (exceedsCapacity && !needsCompaction) {
      return {
        status: "capacity", blocked: true, exact: exactInput !== null,
        error: { code: "CAPACITY", message: "Context cannot fit with the answer reserve. Remove context files or increase the context window in settings." },
        price, occupancy, budget, contributors: largestContributors(additions, price),
      };
    }
    return { blocked: false, needsCompaction, price, occupancy, budget };
  }

  function largestContributors(additions, price) {
    return additions
      .map((mutation) => ({
        path: mutation.path,
        kind: mutation.kind,
        tokens: measureItems([mutation]),
      }))
      .sort((left, right) => right.tokens - left.tokens)
      .slice(0, 3)
      .map((entry) => ({ ...entry, estimated: true, total: price.total }));
  }

  // Compaction at a request boundary: select the older prefix, keep the recent
  // tail, prefer the official capability, and fall back to a structured
  // summary. Both paths share one durable bracket.
  // A manual request reserves the same session slot as sending, without
  // creating a user turn or reading/clearing the Composer's pending draft.
  async function compactNow(sessionId) {
    if (!isEnabled()) return { status: "disabled" };
    const state = stateFor(sessionId);
    if (state.reloadRequired) return { status: "failed", error: SESSION_RELOAD };
    if (state.readOnly) return { status: "read-only" };
    if (state.editing || state.preparing || state.staging || state.turn?.status === "running" || runningTurns() >= MAX_CONCURRENT_TURNS) return { status: "busy" };
    const validation = validateForSend(state);
    if (!validation.valid) return { status: "invalid", errors: validation.errors };
    const controller = createAbortController(environment.network);
    state.requestCapacity = validation.settings.contextWindowTokens;
    state.preparing = true;
    state.manualCompacting = true;
    state.imageTurn = createImageTurn();
    state.requestEffort = reasoningEffort(sessionId);
    state.activeController = controller;
    state.task = (async () => {
      const result = await compactSession(state, { reason: "manual" });
      if (result.status === "committed") {
        await pricePendingRequest(state, { question: "", additions: [], allowCompaction: false });
      }
      return result;
    })();
    try { return await state.task; }
    finally {
      state.imageTurn = undefined;
      state.requestCapacity = undefined;
      state.preparing = false;
      state.manualCompacting = false;
      state.activeController = null;
      pushProjection(state, { kind: "compaction-idle" });
    }
  }

  async function compactSession(state, { reason = "pressure", fallbackOnly = false } = {}) {
    if (state.readOnly) return { status: "read-only" };
    if (!isEnabled() || state.activeController?.signal.aborted) return { status: "aborted" };
    const budget = capacityBudget(requestCapacity(state), { reserveTokens: RESERVE });
    const capacity = budget.configured ? budget.capacity : 0;
    // Tracked file references are reintroduced in stable first-added order
    // and are deliberately outside the retained-tail budget.
    const history = compactionHistory(state);
    const retained = chooseRetainedTail({ items: history, capacityTokens: capacity });
    const range = selectCompactionRange({ items: history, retained: retained.items });
    // Replay leaves state.turn at the last effective start. Proactive
    // compaction runs after the new turn has been started and persisted.
    const turnId = state.turn?.turnId;
    if (!turnId || !range.balanced || range.items.length === 0) {
      return { status: "skipped", reason: "range" };
    }
    // Both tails are suffixes of the full array. A later switch can change
    // the coordinates of a usable checkpoint, so recover its full boundary
    // from its tail before converting the combined prefix just once.
    const previousTo = usableCompaction(state) ? state.items.length - state.compactedItems.length - 1 : -1;
    const selectedTo = state.items.length - (history.length - range.retainedFrom) - 1;
    const coordinates = compactionCoordinates(state.items, state.portablePrefixLength);
    range.to = coordinates.toStored(Math.max(previousTo, selectedTo));
    const count = range.to - range.from + 1;
    const transaction = new CompactionTransaction({ sessionStore, sessionId: state.sessionId, config: state.config });
    const projected = modelItems(state, range.items);
    const estimatedBefore = measureItems(wireItems(state, projected));
    // A provider checkpoint can echo user messages. Summarize image-bearing
    // prefixes directly, including inline parts in imported history.
    const hasImages = state.imageHistory.keys(range.items).length || projected.some(item =>
      [item.content, item.output].some(parts => Array.isArray(parts) && parts.some(part => part?.type === "input_image")));
    const mode = !fallbackOnly && !hasImages && officialSupported(state) ? "official" : "fallback";
    let input;
    try {
      const prefix = mode === "official"
        ? projected.filter(item => item?.type !== "configuration_update")
        : modelItems(state, [...(usableCompaction(state) ? trackedFileReferences(state) : []), ...range.items]);
      input = await materializeImages(state, prefix, {
        active: currentSurface(state), pendingImages: state.turn?.status === "running" ? state.turn.images : [],
      });
    } catch (error) {
      return { status: "failed", error: imageFailure(error) };
    }
    await transaction.start({
      turnId,
      range,
      mode,
      trigger: reason,
      shadowedIds: Array.from({ length: count }, (_, index) => `item-${range.from + index}`),
      estimatedBefore,
      provider: state.config?.baseUrl ?? null,
      model: state.config?.model ?? null,
    });
    pushProjection(state, { kind: "compaction", status: "running", reason });

    if (mode === "official") {
      const result = await requestOfficialCompaction({
        network: environment.network,
        baseUrl: state.config?.baseUrl,
        apiKey: resolveApiKey(state),
        // The standalone endpoint rejects configuration updates. The next
        // request appends the latest effort again when it differs.
        body: { model: state.config?.model, input },
        signal: state.activeController?.signal ?? state.turn?.controller?.signal,
      });
      if (result.supported === false) {
        state.officialUnsupported = true;
        await transaction.fail({ code: "UNSUPPORTED", message: "the endpoint does not support /responses/compact" });
        return await compactSession(state, { reason });
      }
      if (result.supported !== true) {
        await transaction.fail(result.error ?? { code: "SERVER", message: "compaction request failed" });
        pushProjection(state, { kind: "compaction", status: "failed", reason });
        return { status: "failed", reason: "provider" };
      }
      // Opaque output items are preserved exactly as transport state.
      const checkpoint = { providerOutput: result.output };
      const estimatedAfter = measureItems(result.output ?? []);
      const committed = await transaction.commit({ checkpoint, estimatedAfter, usage: result.usage, providerOutput: result.output, references: trackedPaths(state) });
      // A checkpoint that does not shrink the history is replaced by a summary
      // for this compaction; the endpoint stays eligible for later ones.
      if (result.usage) state.sessionUsage.addTurn(compactionUsage(result.usage));
      if (committed.status === "skipped") return committed;
      if (committed.status !== "committed") return await compactSession(state, { reason, fallbackOnly: true });
      applyCompactedSurface(state, committed.checkpoint, committed.source, committed.historyEnd);
      pushProjection(state, {
        kind: "compaction", status: "committed", reason, usage: result.usage,
        items: count, before: committed.checkpoint.estimatedBefore, after: committed.checkpoint.estimatedAfter,
      });
      return committed;
    }

    const summary = await requestFallbackSummary(state, range, input);
    // A completed summary request is billed whether or not it is used.
    if (summary.usage) state.sessionUsage.addTurn(compactionUsage(summary.usage));
    if (!summary.ok) {
      await transaction.fail(summary.error ?? { code: "SERVER", message: "summarization failed" }, { usage: summary.usage ?? null });
      pushProjection(state, { kind: "compaction", status: "failed", reason, error: summary.error });
      return { status: "failed", reason: "summary", error: summary.error };
    }
    const committed = await transaction.commit({
      checkpoint: { framed: summary.framed },
      // Count the target's summary message in mixed sessions. Single-protocol
      // logs keep their existing text-only estimate.
      estimatedAfter: state.mixedProtocols
        ? measureItems(wireItems(state, [protocolFor(state.config).userMessage(summary.framed)])) : measureText(summary.framed),
      usage: summary.usage ?? null,
      references: trackedPaths(state),
    });
    if (committed.status === "skipped") return committed;
    if (committed.status !== "committed") {
      pushProjection(state, { kind: "compaction", status: "failed", reason: "no-shrink" });
      return committed;
    }
    applyCompactedSurface(state, committed.checkpoint, committed.source, committed.historyEnd);
    pushProjection(state, {
      kind: "compaction", status: "committed", reason,
      items: count, before: committed.checkpoint.estimatedBefore, after: committed.checkpoint.estimatedAfter,
    });
    return committed;
  }

  function officialSupported(state) {
    if (!protocolFor(state.config).remoteCompaction || state.officialUnsupported || !usesOfficialCompaction(state.config)) return false;
    const cached = state.officialCapability;
    const key = connectionKey(state.config);
    if (cached && cached.key === key) return cached.supported;
    return true;
  }

  // The fallback summary request reproduces the session's byte-stable
  // instructions, tool definition, and leading items, then appends the
  // instruction as the final user item.
  async function requestFallbackSummary(state, range, prefix) {
    const allowlist = typeof trackerFor(state.sessionId).allowlist === "function" ? trackerFor(state.sessionId).allowlist() : [];
    // An earlier fallback checkpoint in the selected range is consolidated.
    const hasEarlierCheckpoint = range.items.some((item) => isMessage(item) && messageText(item).includes("<compacted-summary>"));
    const instruction = buildSummaryInstruction({ hasEarlierCheckpoint });
    // The summary request repeats the main request's instructions, tools,
    // settings and leading items unchanged, so it reads the cached prefix.
    const input = [...prefix, protocolFor(state.config).userMessage(instruction)];
    const result = await streamHistory(state, {
      protocol: protocolFor(state.config),
      network: environment.network,
      scheduler: environment.scheduler,
      baseUrl: state.config?.baseUrl ?? normalizeQuickAskSettings(getSettings()?.quickAsk).baseUrl,
      providerProfileId: state.config?.providerProfileId,
      // The fallback summary output cap is fixed and never a setting. Search
      // permission never carries into a summary: provider-executed search is
      // withheld, and the plugin executes no tool call here.
      // The summary keeps the effort this connection last sent, so a newly
      // selected effort does not cost the cached prefix before the next turn.
      body: buildBody(state, {}, { input, previousResponseId: null }, { maxOutputTokens: 8192, searchRoute: { kind: "off", provider: "off" }, effort: anchoredEffort(state) }),
      apiKey: resolveApiKey(state),
      signal: state.activeController?.signal ?? state.turn?.controller?.signal,
      policy,
      nonStreaming: state.nonStreaming,
      summary: true,
      onEvent: () => {},
    });
    if (result.status !== "completed") return { ok: false, error: result.error };
    // Chat accumulates content separately from refusals in its assistant message.
    const answer = result.output?.findLast(isMessage);
    // Text beside a tool call is a preamble, unless the provider marked it as the final answer.
    if (answer?.phase !== "final_answer" && (result.functionCalls?.length || result.output?.some(item => callsFromItem(item).length)))
      return { ok: false, usage: result.usage, error: { code: "PROTOCOL", message: "the summarizer requested a tool" } };
    const text = (answer?.refusal ? answer.content ?? "" : result.text).trim();
    const usage = result.usage ?? null;
    if (text.length === 0) return { ok: false, usage, error: { code: "EMPTY_RESPONSE", message: "the summarizer returned no text" } };
    // The summary output cap is fixed and never exposed as a setting.
    const framed = frameSummary(text, { allowlist });
    if (measureText(framed) > 8192) return { ok: false, usage, error: { code: "PROTOCOL", message: "the summary exceeded its output cap" } };
    return { ok: true, framed, usage };
  }

  function pushProjection(state, projection) {
    publishers.get(state.sessionId)?.push(projection);
  }

  // One user turn: durable pending state, then the streamed attempt.
  async function send(sessionId, question, { signal = null, reservation = null, additions = null, webSearch = undefined, webSearchRevision = undefined, reasoning = undefined, rendererVersion = RENDERER_VERSION, images = [], editDraft = null, explorations = [] } = {}) {
    const state = stateFor(sessionId);
    if (state.readOnly) return { status: "read-only", accepted: false };
    if (reservation && state.staging === reservation) reservation.consumed = true;
    if (reservation?.controller.signal.aborted) return { status: "stopped", accepted: false };
    // Unaccepted transfers are draft-only. The accepted canonical input holds
    // everything needed to restore them if the user later withdraws this turn.
    if (editDraft?.pending?.explorations) {
      const { explorations: _pendingExplorations, ...pending } = editDraft.pending;
      editDraft = { ...editDraft, pending };
    }
    // All asynchronous phases resolve only their owning session's tracker.
    if (!isEnabled()) return { status: "disabled" };
    if (state.reloadRequired) return { status: "failed", accepted: false, error: SESSION_RELOAD };
    if (state.editing || state.preparing || (state.turn && state.turn.status === "running") || (state.staging && state.staging !== reservation)) {
      return { status: "busy", error: normalizeError({ kind: "protocol", message: "This session already has a running turn" }) };
    }
    if (runningTurns() >= MAX_CONCURRENT_TURNS) {
      return { status: "busy", error: normalizeError({ kind: "protocol", message: "Three Quick Ask turns are already running" }) };
    }
    // Known historical versions remain readable; actual sends (including
    // retries) use the current renderer as explicitly requested by the user.
    if (!Number.isInteger(rendererVersion) || rendererVersion < 1 || rendererVersion > RENDERER_VERSION) return { status: "failed", accepted: false,
      error: { code: "RENDERER", message: `Unsupported Quick Ask renderer version: ${rendererVersion}. Update the plugin or submit a new question.` } };
    // Explicit user decision: retries also adopt current rules/position units.
    rendererVersion = RENDERER_VERSION;
    const validation = validateForSend(state);
    if (!validation.valid) return { status: "invalid", errors: validation.errors };

    const effort = reasoning == null ? reasoningEffort(sessionId) : normalizeReasoningEffort(reasoning, availableReasoningEfforts(sessionId));
    state.requestEffort = effort;
    const searchRevision = webSearchRevision ?? state.searchRevision ?? 0;
    const searchSettings = normalizeSearchSettings(getSettings()?.quickAsk?.webSearch);
    const enabled = typeof webSearch === "boolean" ? webSearch : searchEnabled(sessionId);
    const searchValidation = validateSearchForSend(sessionId, enabled);
    if (!searchValidation.valid) return { status: "invalid", errors: searchValidation.errors };
    const selectedSearch = searchValidation.route;
    state.requestSearch = selectedSearch;
    pushProjection(state, { kind: "search-route", route: selectedSearch.kind, provider: selectedSearch.provider });

    // Reserve the session before the first read or preflight await. Every
    // network phase shares the same abort lifetime, including compaction.
    // A reservation's controller already carries a Stop pressed while staging.
    if (reservation) signal = reservation.controller;
    const controller = signal?.abort ? signal : createAbortController(environment.network);
    const externalSignal = signal?.abort ? null : signal;
    const abort = () => controller.abort();
    externalSignal?.addEventListener?.("abort", abort, { once: true });
    if (externalSignal?.aborted) abort();
    state.requestCapacity = validation.settings.contextWindowTokens;
    state.preparing = true;
    state.activeController = controller;
    const prepareAndRun = async () => {
      if (controller.signal.aborted) return { status: "stopped", accepted: false };
      const turnId = `turn-${environment.scheduler.now?.() ?? Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let paths, preparedImages;
      try {
        paths = normalizeImagePaths(images);
        preparedImages = paths.length ? await environment.images.readForSend(paths) : [];
        state.imageTurn = createImageTurn(turnId, preparedImages);
      } catch (error) {
        if (controller.signal.aborted) return { status: "stopped", accepted: false };
        return { status: "failed", accepted: false, error: { code: error.code ?? "IMAGE_MISSING", path: error.path, message: error.message } };
      }
      const capturedAdditions = additions ?? (typeof trackerFor(sessionId).mutationsForSend === "function"
        ? await trackerFor(sessionId).mutationsForSend() : []);
      const selectionSources = new Map();
      for (const mutation of capturedAdditions) {
        if (mutation.kind !== 'selection' || Number.isInteger(mutation.startUnit) || selectionSources.has(mutation.path)) continue;
        try { selectionSources.set(mutation.path, await environment.vault?.readText?.(mutation.path)); }
        catch { selectionSources.set(mutation.path, null); }
      }
      const stagedAdditions = withSelectionUnits(capturedAdditions, path => selectionSources.get(path));
      if (controller.signal.aborted) return { status: "stopped", accepted: false };
      if (!isEnabled()) return { status: "disabled" };
      const preflight = await pricePendingRequest(state, { question, additions: stagedAdditions, rendererVersion, images: preparedImages, explorations });
      if (controller.signal.aborted) return { status: "stopped", accepted: false };
      if (!isEnabled()) return { status: "disabled" };
      if (preflight.blocked) return preflight;
      const turn = { turnId, config: { ...state.config, contextWindowTokens: state.requestCapacity }, editDraft, processVersion: PROCESS_VERSION, process: createTurnProcess(), question, imagePaths: paths, images: preparedImages, additions: stagedAdditions, explorations, status: "running", text: "", reasoning: "", responseId: null, controller, searchSources: [], searchStatuses: [], searchSettings, searchEnabled: enabled, reasoningEffort: effort, reasoningAnchor: effortPlan(state, effort).topLevel, rendererVersion };
      state.editableTurn = await sessionStore.append(sessionId, "turn/started", { turnId, config: turn.config, ...(recoverableDraft(editDraft) ? { editDraft } : {}), processVersion: PROCESS_VERSION, question, ...(paths.length ? { images: paths } : {}), additions: stagedAdditions, webSearch: enabled, searchExecution: selectedSearch.kind === 'provider-search' ? 'independent' : 'mixed', nextSearchEnabled: searchSettings.defaultEnabled ? enabled : false, reasoningEffort: effort, reasoningAnchor: turn.reasoningAnchor, rendererVersion }, { upgradeGuard: state.upgradeGuard });
      state.usage = createTurnUsage();
      state.usageSamples = [];
      state.pendingMutations = stagedAdditions;
      state.upgradeGuard = null;
      state.turn = turn;
      state.contextProjection.beginTurn(stagedAdditions, rendererVersion);
      turn.startedAt = state.editableTurn?.at;
      // Read the current toggle here so a manual change made during preflight
      // cannot be overwritten by consuming this question's one-shot permission.
      if ((state.searchRevision ?? 0) === searchRevision) {
        if (!searchSettings.defaultEnabled && enabled) await setSearchEnabled(sessionId, false);
        state.searchDirty = false;
      }
      if (reasoningEffort(sessionId) === effort) state.reasoningDirty = false;
      pushProjection(state, { kind: "turn", status: "running", turnId });
      const parsed = await sessionStore.readLog(sessionId);
      if (!parsed.title && sessionStore.rename) {
        const title = deriveTitle(question);
        await sessionStore.rename(sessionId, title);
        pushProjection(state, { kind: "title", title });
      }
      if (preflight.needsCompaction) {
        const compaction = await compactSession(state, { reason: "pressure" });
        if (controller.signal.aborted) return await finishTurn(state, turn, "stopped");
        if (compaction.status !== "committed") {
          return await finishTurn(state, turn, "failed", { error: compaction.error ?? {
            code: "COMPACTION",
            message: "Context compaction did not complete. Retry this question.",
          } });
        }
        // Include the checkpoint, file references AND the pending question
        // and additions. Never send an oversized request after shrinking history.
        const after = await pricePendingRequest(state, { question, additions: stagedAdditions, rendererVersion, allowCompaction: false, images: preparedImages, explorations });
        if (controller.signal.aborted || !isEnabled()) return await finishTurn(state, turn, "stopped");
        if (after.blocked) return await finishTurn(state, turn, "failed", { error: after.error });
      }
      return await runAttempt(state, turn, controller.signal);
    };
    state.task = prepareAndRun();
    try {
      return await state.task;
    } catch (error) {
      if (error.code?.startsWith("IMAGE_")) {
        if (state.turn?.controller === controller) return await finishTurn(state, state.turn, "failed", { error: imageFailure(error) });
        return { status: "failed", accepted: false, error: imageFailure(error) };
      }
      if (error.code === "SESSION_RELOAD") {
        state.reloadRequired = true;
        return { status: "failed", accepted: false, error: SESSION_RELOAD };
      }
      if (controller.signal.aborted && state.turn?.controller !== controller) return { status: "stopped", accepted: false };
      throw error;
    } finally {
      state.task = null;
      if (state.turn?.toolQuestion) delete state.turn.toolQuestion.state.imageTurn;
      state.imageTurn = undefined;
      state.requestCapacity = undefined;
      state.preparing = false;
      state.activeController = null;
      externalSignal?.removeEventListener?.("abort", abort);
      if (state.turn?.controller === controller) {
        state.turn.controller = null;
        state.turn.images = [];
        if (state.turn.status === "running") state.turn.status = "interrupted";
      }
      if (state.turn?.status === 'interrupted') await settleToolActivities(state, state.turn, 'interrupted');
    }
  }

  function imageFailure(error) {
    if (error.code === "SESSION_RELOAD") return SESSION_RELOAD;
    return error.code?.startsWith("IMAGE_") ? { code: error.code, path: error.path, message: error.message } : normalizeError(error);
  }

  async function runAttempt(state, turn, signal) {
    if (!isEnabled() || signal?.aborted) return await finishTurn(state, turn, "stopped", { text: turn.text });
    let body;
    try {
      const projected = await buildModelBody(state, turn, signal);
      body = projected.body;
      turn.requestMeasurement = projected.measurement;
    }
    catch (error) { return await finishTurn(state, turn, signal?.aborted ? "stopped" : "failed", { error: imageFailure(error) }); }
    if (signal?.aborted || !isEnabled()) return await finishTurn(state, turn, 'stopped', { text: turn.text });
    // Capture before acceptance/output changes canonical history. A sample
    // from this attempt can only calibrate this exact request surface.
    const start = turn.process?.steps.length;
    const previousText = turn.text, previousReasoning = turn.reasoning;
    let recovery;
    const result = await streamHistory(state, {
      protocol: state.requestSearch?.native ? geminiSearchWire : protocolFor(state.config),
      network: environment.network,
      scheduler: environment.scheduler,
      baseUrl: (state.config?.baseUrl ?? normalizeQuickAskSettings(getSettings()?.quickAsk).baseUrl),
      providerProfileId: state.config?.providerProfileId,
      body,
      apiKey: resolveApiKey(state),
      signal,
      idleTimeoutMs,
      policy,
      nonStreaming: state.requestSearch?.native || state.nonStreaming,
      onEvent(event) {
        if (event.type === "terminal") {
          turn.incompleteReason = event.incompleteReason;
          turn.refusalExplanation = event.refusalExplanation;
        }
        if (event.recovery) recovery = event.recovery;
        else handleStreamEvent(state, turn, event);
      },
    });
    if (result.functionCalls?.length) result.functionCalls = result.functionCalls.filter(call => call.complete !== false);

    if (recovery) {
      turn.process?.recover(start, recovery);
      turn.text = previousText + result.text;
      turn.reasoning = previousReasoning + result.reasoning;
      turn.attemptHadText = turn.attemptHadReasoning = true;
    }
    // Some non-streaming adapters expose readable content only on completion.
    if (turn.process && !turn.attemptHadReasoning && result.reasoning) {
      turn.process.append("reasoning", result.reasoning); turn.reasoning += result.reasoning;
    }
    if (turn.process && !turn.attemptHadText && result.text) {
      turn.process.append("text", result.text); turn.text += result.text;
    }
    turn.process?.boundary();
    saveProcess(state, turn, true);
    turn.attemptHadReasoning = false; turn.attemptHadText = false;

    if (result.output) {
      turn.searchSources = normalizeSources([...turn.searchSources, ...responseSources(result.output)]);
      turn.searchSuggestions = [...new Set([...(turn.searchSuggestions ?? []), ...responseSuggestions(result.output)])];
      const queries = result.output.filter(isResponsesWebSearchCall).flatMap(item => item.action?.queries ?? (item.action?.query ? [item.action.query] : []));
      turn.serverSearchQueries = [...new Set([...(turn.serverSearchQueries ?? []), ...queries].filter(query => typeof query === 'string'))];
    }

    // Keep using buffered SSE after a fetch failure on this connection.
    if (result.nonStreaming && !state.requestSearch?.native) {
      state.nonStreaming = true;
    }
    if ((turn.explorations?.length || turn.imagePaths?.length) && turn.accepted) {
      await acceptQueue;
      if (turn.transferCommitError) {
        turn.accepted = false;
        return await finishTurn(state, turn, "failed", { reasoning: "", error: turn.transferCommitError, usage: result.usageSamples });
      }
    }
    if (result.status === "aborted") {
      return await finishTurn(state, turn, "stopped", { text: result.text || turn.text, error: result.error, usage: result.usageSamples, reasoning: turn.reasoning || result.reasoning || "", output: result.output, functionCalls: result.functionCalls });
    }
    if (result.status === "completed" || result.status === "incomplete") {
      if (result.status === "completed" && Array.isArray(result.functionCalls) && result.functionCalls.length > 0) {
        const continued = await runToolContinuation(state, turn, result, signal);
        if (continued) return continued;
      }
      return await finishTurn(state, turn, result.status === "completed" ? "complete" : "incomplete", {
        text: result.text ?? turn.text,
        reasoning: turn.reasoning || result.reasoning || "",
        output: result.output,
        functionCalls: result.functionCalls,
        usage: result.usageSamples,
      });
    }

    const error = result.error ?? normalizeError({ kind: "transport", message: "attempt failed" });
    // An explicit protocol result is the only capability evidence: the
    // endpoint rejected the stored Response or refused to honor server-side
    // state. The session durably switches to local replay and continues
    // without a new session; auth, limits, timeouts, and network failures are
    // never capability evidence.
    if (state.storedState && !result.accepted && !state.storedStateSwitched && isResponsesStateUnsupported(error)) {
      state.storedStateSwitched = true;
      applyStateFallback(state.sessionId);
      pushProjection(state, { kind: "state-mode", mode: "local-replay" });
      return await runAttempt(state, turn, signal);
    }
    if (!result.accepted) {
      // Never accepted by the endpoint: the prior observed/transmitted state
      // stands and the turn stays explicitly retryable.
      return await finishTurn(state, turn, "failed", { text: turn.text, error, retryable: true });
    }
    // An accepted attempt that did not finish keeps its partial output and
    // never resubmits, so Context is not accepted twice.
    return await finishTurn(state, turn, "failed", { text: result.text || turn.text, error, retryable: true, usage: result.usageSamples, reasoning: turn.reasoning || result.reasoning || "", output: result.output, functionCalls: result.functionCalls });
  }

  // A sparse or lost terminal frame can omit confirmed Responses calls.
  // Preserve them before selecting which tools Quick Ask can execute.
  function mergeConfirmedCalls(protocol, output, functionCalls) {
    if (protocol.answersEveryToolCall || !functionCalls.length) return output;
    const present = new Set(output.filter(isResponsesFunctionCall).map(responsesCallId));
    const calls = functionCalls.filter(call => call.callId && call.name && !present.has(call.callId));
    return [...output, ...protocol.toolContinuationItems({ calls }).filter(isResponsesFunctionCall)];
  }

  // Execute the requested read-only calls, append their canonical items, and
  // continue the same turn. Tool calls, outputs, and the refreshed baselines
  // are append-only additions; nothing earlier is rewritten.
  async function runToolContinuation(state, turn, result, signal) {
    if ((!turn.question && !turn.imagePaths?.length) || !isEnabled()) return null;
    await acceptQueue;
    const tracker = trackerFor(state.sessionId);
    const ownToolLoop = createToolLoop({ executor: toolExecutor, tracker, config: { ...state.config, rendererVersion: turn.rendererVersion ?? RENDERER_VERSION } });
    const question = turn.toolQuestion ?? (turn.toolQuestion = ownToolLoop.beginQuestion({
      allowlist: tracker.allowlist?.() ?? [],
      documentAllowlist: tracker.contentAllowlist?.(),
      imageAllowlist: [...state.authorizedImagePaths],
    }));
    question.state.imageTurn = state.imageTurn;
    // The transport reports completed calls on the attempt result; each one
    // carries its raw argument JSON so the canonical item stays byte-faithful.
    const protocol = protocolFor(state.config);
    const providerOutput = mergeConfirmedCalls(protocol, result.output ?? [], result.functionCalls);
    const calls = result.functionCalls
      .filter((call) => protocol.answersEveryToolCall || TOOL_NAMES.includes(call?.name))
      .map((call) => ({
        id: call.id ?? null,
        callId: call.callId ?? null,
        name: call.name,
        arguments: parseToolArguments(call.arguments),
        rawArguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {}),
      }));
    if (calls.length === 0) return null;
    const batchId = `local-${turn.toolRounds ?? 0}`;
    const activity = (call, index) => ({ turnId: turn.turnId, batchId,
      callId: call.callId ?? `${batchId}-${index}`, name: call.name, arguments: toolParameters(call.arguments),
      ...(call.name === 'web_search' ? { provider: state.requestSearch?.provider } : {}) });
    const { items } = await ownToolLoop.runBatch(calls, question, {
      onCallQueued: (call, index) => TOOL_NAMES.includes(call.name) ? recordToolActivity(state, { ...activity(call, index), status: 'queued' }) : undefined,
      onCallStart: (call, index) => TOOL_NAMES.includes(call.name) ? recordToolActivity(state, { ...activity(call, index), status: 'running' }) : undefined,
      onCallEnd: (call, index, value) => TOOL_NAMES.includes(call.name) ? recordToolActivity(state, { ...activity(call, index),
        status: value.ok ? 'complete' : signal?.aborted ? 'cancelled' : 'failed', summary: toolSummary(call.name, value) }) : undefined,
      normalizePath: (path) => environment.vault.normalizePath(path),
      fitsInContext: (path) => getContextBudget(path, state.sessionId, requestCapacity(state)) !== false,
      signal,
      search: turn.searchEnabled && state.requestSearch?.kind !== "off" ? async query => {
        let route = state.requestSearch;
        pushProjection(state, { kind: "search-status", status: "running", provider: route.provider });
        let result;
        if (route.kind === 'provider-search') {
          const child = await runProviderSearch(query, { environment, config: state.config, route, apiKey: resolveApiKey(state),
            signal, policy, idleTimeoutMs });
          const { usageSamples = [], ...evidence } = child;
          result = evidence;
          const attemptId = `attempt-${state.usage.attempts() + 1}`;
          const samples = usageSamples.map(sample => ({ ...sample, attemptId: sample.attemptId ?? attemptId, scope: 'search' }));
          recordUsage(state, samples);
          for (const sample of samples) await sessionStore.append(state.sessionId, 'turn/usage', sample);
        } else result = await searchClient.search(query, route, { signal, config: state.config });
        turn.searchSources = normalizeSources([...turn.searchSources, ...(result.sources ?? [])]);
        const status = { status: result.ok ? "complete" : "failed", provider: route.provider, code: result.code ?? null };
        turn.searchStatuses.push(status);
        await sessionStore.append(state.sessionId, "search/result", { turnId: turn.turnId, query, ...status, sources: result.sources ?? [] });
        pushProjection(state, { kind: "search-status", ...status });
        return result;
      } : null,
    });
    const images = calls.map(call => state.imageTurn.bindResult(call));
    const canonical = [...providerOutput, ...items.filter(isToolOutput)];
    const batchStart = state.items.length;
    await persistGeneration(state, turn, canonical, true, images);
    recordUsage(state, result.usageSamples);
    for (const status of question.statuses) {
      pushProjection(state, { kind: "tool-status", turnId: turn.turnId, status });
    }
    if (signal?.aborted) return await finishTurn(state, turn, "stopped", { text: turn.text });
    // The continuation request carries only the new tool items while server
    // state is supported, and the rebuilt history otherwise.
    turn.toolContinuation = state.items.slice(batchStart).filter(item => isResponsesFunctionCall(item) || isToolOutput(item));
    turn.toolRounds = (turn.toolRounds ?? 0) + 1;
    turn.continuation = true;
    return await runAttempt(state, turn, signal);
  }

  function saveProcess(state, turn, final = false) {
    const steps = turn.process?.drain(final) ?? [];
    if (!steps.length) return;
    state.toolDisplayQueue = (state.toolDisplayQueue ?? Promise.resolve()).then(async () => {
      await acceptQueue;
      await sessionStore.append(state.sessionId, 'turn/process', { turnId: turn.turnId, version: PROCESS_VERSION, steps },
        { upgradeGuard: state.upgradeGuard });
    }).catch(() => { console.warn('Quick Ask could not save process presentation metadata.'); });
  }

  function processProjection(turn) {
    return turn.process ? { process: turn.process.steps, processVersion: PROCESS_VERSION } : {};
  }

  // Display metadata cannot change tool output, permission or model replay.
  function recordToolActivity(state, activity) {
    const turn = state.turn;
    if (turn?.process && activity.turnId === turn.turnId) {
      turn.process.tool(`${activity.turnId}:${activity.batchId}`, activity.callId);
      saveProcess(state, turn);
    }
    const updated = updateToolGroups(state.toolGroups ?? [], activity);
    state.toolGroups = updated.groups;
    pushProjection(state, { kind: 'tool-activity', group: updated.group, turnId: turn?.turnId, ...processProjection(turn ?? {}) });
    state.toolDisplayQueue = (state.toolDisplayQueue ?? Promise.resolve()).then(async () => {
      await acceptQueue;
      await sessionStore.append(state.sessionId, ['queued', 'running'].includes(activity.status) ? 'turn/tool-started' : 'turn/tool-finished', activity,
        { upgradeGuard: state.upgradeGuard });
    }).catch(() => { console.warn('Quick Ask could not save tool presentation metadata.'); });
    return state.toolDisplayQueue;
  }

  async function settleToolActivities(state, turn, status) {
    for (const group of state.toolGroups ?? []) {
      if (group.turnId !== turn.turnId) continue;
      for (const call of group.calls) if (['queued', 'running'].includes(call.status)) {
        await recordToolActivity(state, { ...call, turnId: turn.turnId,
          batchId: group.id.slice(`${turn.turnId}:`.length), status });
      }
    }
  }

  function handleStreamEvent(state, turn, event) {
    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "search-progress":
        if (!turn.serverSearchStarted) {
          turn.serverSearchStarted = true;
          void recordToolActivity(state, { turnId: turn.turnId, batchId: 'server', callId: 'server-search',
            name: 'web_search', server: true, provider: state.requestSearch?.provider, arguments: {}, status: 'running' });
        }
        pushProjection(state, { kind: "search-status", status: "running", provider: state.requestSearch?.provider });
        break;
      case "created":
        turn.responseId = event.responseId ?? turn.responseId;
        // `response.created` is the acceptance checkpoint: it is what moves
        // staged Context into canonical Context and starts tracking.
        void acceptAccepted(state, turn);
        break;
      case "text-delta":
        turn.attemptHadText = true;
        if (turn.process?.append("text", event.delta ?? "")) saveProcess(state, turn);
        turn.text += event.delta ?? "";
        pushProjection(state, { kind: "text", turnId: turn.turnId, text: turn.text, ...processProjection(turn) });
        break;
      case "reasoning-summary-delta":
      case "reasoning-text-delta":
        turn.attemptHadReasoning = true;
        if (turn.process?.append("reasoning", event.delta ?? "")) saveProcess(state, turn);
        turn.reasoning += event.delta ?? "";
        pushProjection(state, { kind: "reasoning", turnId: turn.turnId, text: turn.reasoning, ...processProjection(turn) });
        break;
      default:
        pushProjection(state, { kind: "stream", turnId: turn.turnId, event });
        break;
    }
  }

  let acceptQueue = Promise.resolve();
  function acceptAccepted(state, turn) {
    if (turn.accepted) return acceptQueue;
    turn.accepted = true;
    // The response id is the durable transport handle the next request chains
    // from while the endpoint supports server-side state.
    if (turn.responseId) state.lastResponseId = turn.responseId;
    // Render before any output of this turn joins the history, so the search
    // state message matches the request that was sent.
    const { items, explorations } = renderTurnInput(state, turn);
    const rendered = items.map(item => {
      const normalized = canonicalItem(item, turn.config);
      if (state.searchStates.has(item)) state.searchStates.set(normalized, state.searchStates.get(item));
      return normalized;
    });
    state.effortAnchor = effortAnchorFor(turn);
    acceptQueue = acceptQueue.then(async () => {
      await sessionStore.append(state.sessionId, "turn/response-created", {
        turnId: turn.turnId, responseId: turn.responseId ?? null, stored: state.storedState,
      });
      // The endpoint accepted this turn, so the exact mutations it carried
      // become canonical Context and tracking begins.
      trackerFor(state.sessionId).acceptTurn(state.pendingMutations ?? undefined);
      await sessionStore.append(state.sessionId, "turn/accepted", { turnId: turn.turnId });
      const refs = (turn.images ?? []).map(imageRef);
      const waitForCommit = explorations.length || refs.length;
      const appendInput = () => {
        for (const item of rendered) {
          const isQuestion = item === rendered[rendered.length - 1];
          if (isQuestion && refs.length) state.imageHistory.remember(item, turn.imagePaths, turn.turnId, refs);
          appendCanonicalItem(state, item);
        }
      };
      // Accepted input precedes every assistant output, including after a
      // restart. An ordinary turn keeps its input in memory even if the write
      // below fails, so its answer never appears without the question. A
      // transfer or attachment waits for durable input. A failed write fails the
      // turn and keeps the pending label, so the transfer must not also stay
      // in memory, and its note is authorized only after the write.
      if (!waitForCommit) appendInput();
      const searchIndex = rendered.findIndex(item => state.searchStates.has(item));
      await sessionStore.append(state.sessionId, "item/input", { items: rendered,
        ...(searchIndex >= 0 ? { searchState: { index: searchIndex, enabled: state.searchStates.get(rendered[searchIndex]) } } : {}),
        ...(explorations.length ? { explorations } : {}),
        ...(refs.length ? { images: turn.imagePaths, retainedImages: refs } : {}) }, { expectedConfig: turn.config });
      if (waitForCommit) appendInput();
      for (const transfer of explorations) trackerFor(state.sessionId).authorizeExploration?.(transfer.path);
      rememberImages(state, turn.imagePaths);
      pushProjection(state, { kind: "accepted", turnId: turn.turnId,
        ...(explorations.length ? { explorations: turn.explorations, question: turn.question, images: turn.imagePaths } : {}),
        ...(refs.length ? { retainedImages: refs } : {}) });
    }).catch(error => {
      if (explorations.length || turn.imagePaths?.length) turn.transferCommitError = normalizeError(error);
    });
    return acceptQueue;
  }

  // Commit the assembled answer before its separate tool results. Retain
  // native object identity across the image, origin and context projections.
  async function persistGeneration(state, turn, output, tool = false, toolImages = []) {
    const config = turn.config ?? state.config;
    const start = state.items.length;
    const answer = output.filter(item => !isToolOutput(item));
    const results = output.filter(isToolOutput);
    const commit = async (items, image, intermediate = tool) => {
      const images = image && [image.path];
      const refs = image && [imageRef(image)];
      const payload = { ...(items.length === 1 ? { item: items[0] } : { items }),
        ...(intermediate && { tool: true }), ...(image && { imagePaths: images, retainedImages: refs }) };
      const saved = await sessionStore.append(state.sessionId, "item/output", payload,
        { expectedConfig: config, project: true, upgradeGuard: state.upgradeGuard });
      const projected = Array.isArray(saved) ? saved.map(r => r.payload.item) : items.map(item => canonicalItem(item, config));
      for (const item of projected) {
        if (image) {
          state.imageHistory.remember(item, images, turn.turnId, refs);
          rememberImages(state, images);
        }
        appendCanonicalItem(state, item, false, config);
        pushProjection(state, { kind: intermediate ? "tool" : "output", item, turnId: turn.turnId });
      }
    };
    // Retrieval can finish a turn before the first upgrade. Legacy readers
    // consume one output item per physical record.
    if (state.upgradeGuard) {
      for (const item of answer) await commit([item]);
    } else if (answer.length) await commit(answer);
    for (const [index, result] of results.entries()) await commit([result], toolImages[index]);
    // A Responses generation can end with filtered or unexecuted calls,
    // including alongside an executed batch. Pair them before continuing.
    if (!protocolFor(config).answersEveryToolCall && answer.some(isResponsesFunctionCall)) {
      const records = state.items.slice(start).map(item => ({ kind: "item/output", payload: { item } }));
      for (const missing of missingToolResults(records, config)) {
        await commit([missing.item], null, true);
        const callId = toolOutputId(missing.item);
        const call = answer.find(item => isResponsesFunctionCall(item) && responsesCallId(item) === callId);
        if (TOOL_NAMES.includes(call?.name)) {
          // Replay groups calls without a start activity under legacy-local.
          await recordToolActivity(state, { turnId: turn.turnId, batchId: 'legacy-local', callId,
            name: call.name, arguments: toolParameters(call.arguments), status: 'interrupted' });
        }
      }
    }
  }

  async function finishTurn(state, turn, status, { text = "", reasoning = turn.reasoning ?? "", error = null, output = null, functionCalls = [], usage = null } = {}) {
    await acceptQueue;
    const hint = mixedSearchErrorHint(error, state.requestSearch);
    if (hint) error = { ...error, hint };
    if (turn.serverSearchStarted || output?.some(isResponsesWebSearchCall)) {
      const searchStatus = { status: status === "complete" ? "complete" : "failed", provider: state.requestSearch?.provider, code: status === "complete" ? null : status };
      turn.searchStatuses ??= []; turn.searchStatuses.push(searchStatus);
      pushProjection(state, { kind: "search-status", ...searchStatus });
      const queries = turn.serverSearchQueries ?? [];
      const nativeCalls = (output ?? []).filter(isResponsesWebSearchCall);
      const searchState = nativeCalls.some(call => call.status === 'failed') ? 'failed'
        : ((nativeCalls.length && nativeCalls.every(call => call.status === 'completed')) || status === 'complete') ? 'complete'
          : status === 'stopped' ? 'cancelled' : 'interrupted';
      await recordToolActivity(state, { turnId: turn.turnId, batchId: 'server', callId: 'server-search',
        name: 'web_search', server: true, provider: state.requestSearch?.provider,
        arguments: queries.length ? { query: queries.join('\n') } : {},
        status: searchState,
        summary: { sources: sourceSummary(turn.searchSources ?? []) } });
    }
    await settleToolActivities(state, turn, status === 'stopped' ? 'cancelled' : 'interrupted');
    saveProcess(state, turn, true);
    await state.toolDisplayQueue;
    const protocol = protocolFor(turn.config);
    const canonical = Array.isArray(output) && output.length ? output : [];
    // Display text can include an earlier tool round already in the log.
    if (!canonical.length && !protocol.replayStreamOutputOnly && (text || reasoning)) {
      canonical.push(protocol.assistantMessage(text));
    }
    if (protocol.answersEveryToolCall) {
      // Keep every native call in the log, with an explicit non-execution result
      // if the model did not finish a usable tool batch. This also keeps the
      // next local replay valid after a length/content-filter termination.
      const unfinishedCalls = canonical.flatMap(callsFromItem);
      canonical.push(...protocol.toolContinuationItems({
        calls: unfinishedCalls,
        outputs: unfinishedCalls.map(() => "Tool call not executed because the response did not complete a tool request."),
      }));
    }
    await persistGeneration(state, turn, mergeConfirmedCalls(protocol, canonical, functionCalls));
    if (Array.isArray(usage)) {
      recordUsage(state, usage);
    }
    const turnTotals = state.usage.totals();
    state.sessionUsage.addTurn(turnTotals);
    pushProjection(state, { kind: "usage", turnId: turn.turnId, turn: turnTotals, session: state.sessionUsage.total() });
    if (!turn.accepted) trackerFor(state.sessionId).rejectTurn();
    const refusal = status === "incomplete" && turn.incompleteReason === "refusal"
      ? { incompleteReason: "refusal", refusalExplanation: turn.refusalExplanation } : {};
    const finished = await sessionStore.append(state.sessionId, "turn/finished", {
      turnId: turn.turnId,
      config: turn.config ?? state.config,
      state: status,
      ...refusal,
      usageSamples: state.usageSamples ?? [],
      occupancyAnchor: state.occupancyAnchor,
      text,
      reasoning,
      error: error ? { code: error.code, message: error.message, status: error.status ?? null, ...(error.hint ? { hint: error.hint } : {}) } : null,
      sources: turn.searchSources ?? [], searchSuggestions: turn.searchSuggestions ?? [], searchStatuses: turn.searchStatuses ?? [], displayText: citedAnswer(text, output ?? []),
    });
    turn.status = status;
    turn.text = text;
    turn.reasoning = reasoning;
    turn.error = error;
    turn.controller = null;
    turn.images = [];
    const final = { status, turnId: turn.turnId, error, ...refusal, ...processProjection(turn) };
    if (refusal.incompleteReason) final.baseUrl = turn.config.baseUrl;
    pushProjection(state, { kind: "turn", answerText: text, ...final });
    return { ...final, text, reasoning, startedAt: turn.startedAt, finishedAt: finished?.at, sources: turn.searchSources ?? [], searchSuggestions: turn.searchSuggestions ?? [], searchStatuses: turn.searchStatuses ?? [], displayText: citedAnswer(text, output ?? []), accepted: turn.accepted === true, responseId: turn.responseId, retryable: Boolean(error) };
  }

  // Stop aborts only the owning session's current turn and commits whatever
  // partial answer arrived as a stopped response.
  async function stop(sessionId) {
    const state = sessionStores.get(sessionId)?.getState().state;
    if (!state?.activeController && !state?.staging && state?.turn?.status !== "running") return false;
    state.staging?.controller.abort();
    state.activeController?.abort?.();
    state.turn?.controller?.abort?.();
    return true;
  }

  // Restart recovery. A pending turn with a recoverable stored Response is
  // retrieved; everything else becomes interrupted and requires explicit retry.
  async function recover(sessionId, { retrieve = null } = {}) {
    let state, parsed;
    // Recheck ownership and pairing after every repair, including after a
    // partial recovery. Compare the exact physical snapshot at the barrier.
    let previousRepair;
    for (;;) {
      ({ state, parsed } = await load(sessionId));
      if (state.readOnly) return { status: "read-only" };
      if (state.activeController || state.turn?.controller || state.staging) return { status: "running" };
      const repair = state.toolRepair;
      if (!repair) break;
      const key = JSON.stringify([repair.turnId, toolOutputId(repair.item)]);
      if (previousRepair === key) throw new Error("Quick Ask tool result recovery failed");
      previousRepair = key;
      await sessionStore.append(sessionId, "item/output", repair, { expectedText: parsed.validText });
    }
    // A compaction bracket that never closed means the transaction died. Its
    // replacement body is discarded, the bracket is closed with an interrupted
    // marker, and the interrupted compaction is never re-run automatically.
    const compacted = await closeInterruptedCompaction(sessionId, parsed.records ?? []);
    const pending = parsed.records?.findLast?.((record) => record.kind === "turn/started");
    const finished = (parsed.records ?? []).some((record) =>
      record.kind === "turn/finished" && record.payload?.turnId === pending?.payload?.turnId);
    if (!pending || finished) {
      if (!compacted.interrupted) return { status: "clean" };
      // The pending turn survived a crash during compaction. Its question and
      // Context additions are still staged and explicitly retryable, and the
      // compaction is never re-run automatically.
      trackerFor(state.sessionId).rejectTurn();
      pushProjection(state, { kind: "compaction", status: "interrupted", reason: "replay" });
      return { status: "interrupted", compactionInterrupted: true, retryable: true };
    }
    const responseRecord = (parsed.records ?? []).find((record) =>
      record.kind === "turn/response-created" && record.payload?.turnId === pending.payload.turnId)?.payload;
    const responseId = responseRecord?.responseId ?? null;
    // Older releases stored Responses remotely. Recovery of those historical
    // runs remains possible, independently of how new requests carry history.
    const producer = sourceConfig(parsed.header, state.turn.config);
    if (protocolFor(producer).storedResponses && responseRecord?.stored !== false && responseId && typeof retrieve === "function") {
      const recovered = await retrieve(responseId, pending.payload.turnId);
      if (recovered?.status === "completed") {
        return await finishTurn(state, state.turn, "complete", { text: recovered.text ?? "", output: recovered.output });
      }
      if (recovered?.status === "in_progress") {
        return { status: "resumable", responseId };
      }
    }
    // No recoverable remote state: mark interrupted and offer explicit retry.
    await sessionStore.append(sessionId, "turn/finished", {
      turnId: pending.payload.turnId,
      state: "interrupted",
      text: "",
      error: { code: "INTERRUPTED", message: "The turn was interrupted before it finished" },
    });
    trackerFor(state.sessionId).rejectTurn();
    state.turn = { ...state.turn, status: "interrupted" };
    pushProjection(state, { kind: "turn", status: "interrupted", turnId: pending.payload.turnId });
    return { status: "interrupted" };
  }

  // Replay-time repair for a durable compaction bracket: an unmatched start is
  // closed once with an interrupted marker so no later replay can read it as a
  // completed replacement.
  async function closeInterruptedCompaction(sessionId, records) {
    if (stateFor(sessionId).readOnly || unknownFeatures(records).length) return { interrupted: false };
    const replay = replayCompactionSurface(records);
    if (!replay.interrupted) return { interrupted: false };
    for (const interruption of replay.interruptions) {
      if (interruption.endSeq !== null) continue;
      const turnId = records.find(record => record.seq === interruption.startSeq)?.payload?.turnId;
      await sessionStore.append(sessionId, "compaction/end", {
        ...(turnId && { turnId }),
        ok: false,
        interrupted: true,
        error: { code: "INTERRUPTED", message: "the compaction transaction was interrupted" },
        range: null,
      });
    }
    return { interrupted: true };
  }

  function snapshot(sessionId) {
    const state = sessionStores.get(sessionId)?.getState().state;
    if (!state) return null;
    const committed = committedPrice(state);
    return {
      config: state.config ?? null,
      readOnly: state.readOnly === true,
      roleDisplayProfile: state.roleDisplayProfile ?? null,
      editableTurn: state.editableTurn ?? null,
      restoredDraft: state.restoredDraft ?? null,
      turnConfig: state.turn?.config ?? state.config,
      stagedEntry: state.staging?.stagedEntry ?? null,
      status: (state.staging && !state.staging.consumed) || state.preparing ? "running" : state.turn?.status ?? "idle",
      text: state.turn?.text ?? "",
      reasoning: state.turn?.reasoning ?? "",
      turnId: state.turn?.turnId,
      ...(state.turn ? processProjection(state.turn) : {}),
      error: state.turn?.error ?? null,
      responseId: state.turn?.responseId ?? null,
      storedState: state.storedState,
      nonStreaming: state.nonStreaming,
      items: [...state.items],
      toolGroups: [...(state.toolGroups ?? [])],
      // Pending drafts/preflight never replace the committed-context display.
      occupancy: committed.occupancy,
      price: committed.price,
      turnUsage: state.usage.totals(),
      sessionUsage: state.sessionUsage.total(),
      compaction: { active: usableCompaction(state), running: Boolean(state.manualCompacting) },
    };
  }

  // A sidebar send starts before send(): staging reads the question's files
  // and selections into the session's tracker. A reservation covers that
  // stage, one per session, so a second send is refused before it touches
  // the tracker, edits and reloads wait instead of reconfiguring the session
  // or resetting the tracker, and Stop aborts it. send() continues under the
  // reservation's controller. null when the session is busy.
  function reserveSend(sessionId) {
    const state = stateFor(sessionId);
    if (state.readOnly || state.staging || state.editing || state.preparing || state.turn?.status === "running") return null;
    let finish;
    const reservation = {
      done: new Promise(resolve => { finish = resolve; }),
      capacity: requestCapacity(state),
      consumed: false,
      stagedEntry: null,
      controller: createAbortController(environment.network),
      release() {
        if (state.staging === reservation) state.staging = null;
        finish();
      },
    };
    state.staging = reservation;
    return reservation;
  }

  function canEdit(sessionId) {
    const state = stateFor(sessionId);
    return isEnabled() && Boolean(state.config) && !state.readOnly && !state.reloadRequired && !state.editing && !state.preparing && !state.staging &&
      !state.activeController && !state.manualCompacting && state.turn?.status !== "running";
  }

  async function editSession(sessionId, operation) {
    const state = stateFor(sessionId);
    if (state.readOnly) return { status: "read-only" };
    if (!canEdit(sessionId)) return { status: "busy" };
    state.editing = true;
    let committed = false, records;
    try {
      const { parsed, raw } = await load(sessionId, { editing: true });
      if (state.readOnly) return { status: "read-only" };
      if (!isSupportedSession(parsed) || parsed.running) throw new Error("Session unavailable");
      records = parsed.records;
      const action = operation(parsed, state, raw);
      await sessionStore.commitEdit(sessionId, action.kind, action.payload, { nextSeq: parsed.nextSeq, expectedText: parsed.validText });
      committed = true;
      await load(sessionId, { editing: true });
      pushProjection(state, { kind: "session-edited", action: action.kind });
      return { status: "committed", draft: action.payload.draft ?? null };
    } catch (error) {
      if (committed) state.reloadRequired = true;
      if (!committed && error.message === "HISTORY_INCOMPATIBLE" && error.turnId != null) {
        const turnNumber = records.filter(r => r.kind === "turn/started").findIndex(r => r.payload.turnId === error.turnId) + 1;
        return { status: "failed", error: { code: "HISTORY_INCOMPATIBLE", turnId: error.turnId, turnNumber } };
      }
      return { status: "failed", error: { code: committed ? "SESSION_RELOAD" : error.message === "HISTORY_INCOMPATIBLE" ? "HISTORY_INCOMPATIBLE" : "SESSION_EDIT" } };
    } finally { state.editing = false; }
  }

  async function configure(sessionId, patch, { sameProtocol = false } = {}) {
    return editSession(sessionId, (parsed, state, raw) => {
      const config = { ...state.config, ...patch, configurationVersion: (state.config.configurationVersion ?? 0) + 1 };
      // Check after reloading, so a stale menu or exploration cannot change protocol implicitly.
      const switching = (config.protocol ?? "responses") !== (state.config.protocol ?? "responses");
      if (sameProtocol && switching) throw new Error("HISTORY_INCOMPATIBLE");
      const portable = changedConnection(state.config, config);
      if (portable) {
        // Only a same-protocol edit can leave a legacy log writable by 1.1.x,
        // which checks call IDs across the entire history.
        if (switching) checkConversion(raw.records, config.protocol);
        modelItems(state, state.items, config, !switching && !parsed.records.some(declaresNeutral));
      }
      const validation = validateQuickAskSettings(normalizeQuickAskSettings(config));
      if (Object.hasOwn(patch, "model") && (!validation.valid || !environment.secrets.resolve(config.secretId))) throw new Error("Invalid connection");
      return { kind: "session/configured", payload: { config, portable } };
    });
  }

  async function withdraw(sessionId, { hasDraft = false } = {}) {
    if (hasDraft) return { status: "draft" };
    return editSession(sessionId, parsed => {
      const turn = latestTurn(parsed.records);
      if (!turn || !recoverableDraft(turn.payload?.editDraft)) throw new Error("Original draft unavailable");
      const input = parsed.records.find(record => record.seq > turn.seq && record.kind === "item/input");
      const explorations = input ? acceptedExplorations(input.payload).map(({ path, turns, text }) => ({ path, turns, text })) : [];
      const draft = turn.payload.editDraft;
      return { kind: "session/withdrawn", payload: { turnId: turn.payload.turnId,
        draft: explorations.length ? { ...draft, pending: { ...draft.pending, explorations } } : draft } };
    });
  }

  // Permanently switch this session from server-side chaining to local replay.
  function applyStateFallback(sessionId) {
    const state = stateFor(sessionId);
    state.storedState = false;
    state.lastResponseId = null;
  }

  return {
    canEdit, reserveSend, configure, withdraw,
    refreshToolConcurrency: () => toolExecutor.refreshConcurrency?.(),
    suspend() {
      for (const store of sessionStores.values()) {
        const state = store.getState().state;
        state.staging?.controller.abort();
        state.activeController?.abort?.();
        state.turn?.controller?.abort?.();
      }
    },
    forget(sessionId) { publishers.get(sessionId)?.dispose(); publishers.delete(sessionId); sessionStores.delete(sessionId); },
    async waitForTurn(sessionId) {
      const state = sessionStores.get(sessionId)?.getState().state;
      await (state?.staging?.done ?? state?.task);
    },
    subscribe(sessionId, listener) { stateFor(sessionId); return sessionStores.get(sessionId).subscribe(listener); },
    load,
    send,
    stop,
    recover,
    snapshot,
    closeInterruptedCompaction,
    compactSession,
    compactNow,
    pricePendingRequest,
    applyStateFallback,
    isStateUnsupported: isResponsesStateUnsupported,
    runningTurns,
    stateFor,
    validateForSend,
    availableReasoningEfforts, reasoningEffort, setReasoningEffort,
    searchEnabled, setSearchEnabled, nextSearchRoute, validateSearchForSend,
    searchRevision: sessionId => stateFor(sessionId).searchRevision ?? 0,
    MAX_CONCURRENT_TURNS,
    STREAM_EVENT_KINDS,
  };
}

module.exports = {
  createConversation,
  MAX_CONCURRENT_TURNS,
  ANSWER_RESERVE_TOKENS,
};
