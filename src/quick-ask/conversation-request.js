const { connectionKey, portableItems } = require("./session-editing");
const { providerSearchMode } = require("./provider-profiles");
const { providerReasoningEfforts, supportsEffortUpdates } = require("./provider-adapter");
const { buildGeminiSearchBody } = require("./gemini-search");
const { normalizeReasoningEffort } = require("./reasoning");
const { protocolFor } = require("./protocol");
const { calibratedOccupancy } = require('./occupancy');
const { createImageTurn } = require('./image-selection');
const { pdfImages } = require('./pdf-input');
const { WEB_SEARCH_TOOL, normalizeSearchSettings, searchRoute } = require("./web-search");
const { applyRecord } = require("./history-replay");
const { origin } = require("./session-format");
const { streamAttempt, normalizeError } = require("./transport");
const { renderTurn, renderContextEnvelope, renderSearchState, RENDERER_VERSION, buildInstructions, getFullFileTool } = require("./prompt-renderer");
const { validateQuickAskSettings, normalizeQuickAskSettings, sessionContextWindow, sessionSupportsImages, ANSWER_RESERVE_TOKENS: RESERVE } = require("./settings");
const { PDF_TOOLS, TEXT_PDF_TOOLS } = require('./pdf-tools');
const { GET_IMAGE_TOOL } = require("./tool");
const { priceProspectiveRequest, capacityBudget, contextOccupancy, shouldCompact } = require("./tokens");
const { chooseRetainedTail, selectCompactionRange, requestInputTokens, measureItems } = require("./compaction");

// Builds model requests from session history, pending input and tool settings.
// Prepares images and estimates how much of the context window each request uses.
function createConversationRequests({
  sessionStore, trackerFor, environment, getSettings, stateFor, pushProjection, SESSION_RELOAD,
}) {
  // Plugin-executed search keeps one fixed declaration whether search is on or
  // off, so the switch never changes the tool prefix; <web_search enabled>
  // messages carry the state. Provider-executed search can only be withheld.
  function toolsFor(state, rendererVersion = RENDERER_VERSION, searchRoute = state.requestSearch) {
    const route = searchRoute?.kind && searchRoute.kind !== "off" ? searchRoute : null;
    const protocol = protocolFor(state.config);
    const includeImages = requestSupportsImages(state);
    const tools = [protocol.functionTool(getFullFileTool(rendererVersion)),
      ...(includeImages ? [protocol.functionTool(GET_IMAGE_TOOL)] : []),
      ...(includeImages ? PDF_TOOLS : TEXT_PDF_TOOLS).map(tool => protocol.functionTool(tool))];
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

  function requestSupportsImages(state) {
    return state.staging?.supportsImages ?? state.requestSupportsImages ?? sessionSupportsImages(state.config, getSettings()?.quickAsk);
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
  function availableReasoningEfforts(sessionId) {
    return providerReasoningEfforts(stateFor(sessionId).config, getSettings()?.quickAsk);
  }
  function reasoningEffort(sessionId) {
    const state = stateFor(sessionId);
    return normalizeReasoningEffort(state.reasoningEffort ?? state.config?.reasoningEffort, availableReasoningEfforts(sessionId));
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

  function renderTurnInput(state, staged) {
    const { userMessage } = protocolFor(state.config);
    const lead = turnLeadItems(state, staged);
    const pdfIndex = staged.pdfs?.length ? lead.length : undefined;
    const items = [...lead, ...renderTurn({
      hasPdfs: pdfIndex !== undefined,
      mutations: staged.additions, question: staged.question, userMessage,
      rendererVersion: staged.rendererVersion ?? RENDERER_VERSION,
    })];
    const question = items.pop();
    const explorations = (staged.explorations ?? []).map(({ text, ...metadata }) => {
      const index = items.length;
      items.push(userMessage(text));
      return { index, ...metadata };
    });
    items.push(question);
    return { items, explorations, pdfIndex };
  }

  function requestInput(state, staged) {
    const hasInput = staged.question || staged.imagePaths?.length || staged.images?.length || staged.pdfs?.length;
    const { items: turn, pdfIndex } = !staged.continuation && hasInput ? renderTurnInput(state, staged) : { items: [] };
    if (pdfIndex !== undefined) state.contextProjection.bindPdfs(turn[pdfIndex], staged.pdfs, staged.additions ?? [], RENDERER_VERSION);
    if (turn.length && !staged.accepted) state.imageHistory.stageInput(turn, staged.images, staged.pdfs, pdfIndex);
    // Local replay rebuilds the whole request from canonical items. A
    // compaction is an explicit prefix discontinuity: the compacted surface
    // replaces the shadowed items, and every still-tracked Context File is
    // reintroduced as a path reference.
    const surface = currentSurface(state);
    // Tool continuation items have already been appended to the canonical
    // surface by runToolContinuation. Replaying them again duplicates calls.
    return { input: modelItems(state, staged.continuation ? [...surface] : [...surface, ...turn]) };
  }

  function ownItem(state, item, key = connectionKey(state.config)) {
    const origin = state.itemOrigins.get(item);
    return origin === undefined || origin.connection === key;
  }
  // Items from another connection lose their provider-specific parts; items
  // this connection produced are sent exactly as recorded.
  function modelItems(state, items, target = state.config, legacy = false) {
    const projected = state.contextProjection.items(items, state.imageHistory.copy, requestSupportsImages(state));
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

  function usableCompaction(state, target = state.config) {
    const checkpoint = state.compactedSurface;
    if (!checkpoint) return false;
    return !checkpoint.providerOutput?.length || state.compactedConnection === connectionKey(target);
  }
  function currentSurface(state) {
    return usableCompaction(state) ? activeSurface(state) : state.items;
  }

  // The compacted surface, in the confirmed order: references to still-tracked
  // Context Files in first-added order, then the
  // compacted checkpoint output, PDF references, then the retained recent tail. Each part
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
      ...pdfReferences(state),
      ...(state.compactedItems ?? []),
    ];
  }

  function pdfReferences(state, pdfs = state.compactedPdfs) {
    if (!pdfs?.length) return [];
    const tracker = trackerFor(state.sessionId);
    const files = new Map();
    for (const pdf of pdfs) {
      const path = tracker.pdfPath ? tracker.pdfPath(pdf) : pdf.path;
      if (!path || (['pages', 'region'].includes(pdf.content) && pdf.outline === undefined && files.has(path))) continue;
      files.set(path, { kind: 'pdf', path, totalPages: pdf.totalPages, content: 'reference', outline: pdf.outline, pages: [] });
    }
    return files.size ? [protocolFor(state.config).userMessage(renderContextEnvelope([...files.values()]))] : [];
  }

  function compactionRange(state, history, capacityTokens) {
    // Measure the expanded envelopes, then cut the canonical array by position.
    const hasPdfs = history.some(state.contextProjection.hasPdf);
    const expanded = hasPdfs ? state.contextProjection.items(history, state.imageHistory.copy, requestSupportsImages(state)) : history;
    const items = state.imageHistory.withAttachmentLabels(expanded, protocolFor(state.config));
    const tail = chooseRetainedTail({ items, capacityTokens, pdfTokens: hasPdfs ? state.imageHistory.pdfTokens : undefined });
    const start = history.length - tail.items.length;
    let minimumRetained;
    // The newest question keeps its PDF envelope even when its images
    // alone exceed the tail budget.
    if (hasPdfs) {
      const last = state.itemOrigins.get(history.at(-1));
      const envelope = history.findLastIndex(item => state.contextProjection.pdfsOf(item)
        && state.itemOrigins.get(item)?.turnId === last?.turnId);
      const olderPrefix = envelope > 0 && state.itemOrigins.get(history[0])?.turnId !== last?.turnId;
      if ((!start && olderPrefix) || (envelope >= 0 && state.imageHistory.pdfTokens(history.slice(envelope)))) {
        minimumRetained = envelope;
      }
    }
    return selectCompactionRange({ items: history, retained: history.slice(start), minimumRetained });
  }

  function trackedPaths(state) {
    const tracked = typeof trackerFor(state.sessionId).trackedFiles === "function" ? trackerFor(state.sessionId).trackedFiles() : [];
    return tracked.filter((file) => typeof file.observedRawText === "string" && file.status !== "staged").map(file => file.path);
  }

  // Compaction preserves tracked paths without injecting their bodies again.
  // The retained tail stays verbatim; read-text-file can retrieve current text.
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
    const { input } = projectedRequest ?? requestInput(state, staged);
    const body = protocolFor(state.config).buildRequestBody({
      reasoningEffort: effort ?? effortPlan(state, state.requestEffort ?? reasoningEffort(state.sessionId)).topLevel,
      instructions: buildInstructions({ includeImages: requestSupportsImages(state),
        rendererVersion: staged.rendererVersion ?? RENDERER_VERSION, customSystemPrompt: config.systemPrompt ?? settings.systemPrompt }),
      input,
      tools: toolsFor(state, staged.rendererVersion ?? RENDERER_VERSION, searchRoute),
      toolChoice: searchRoute?.kind === "server" ? (searchRoute.toolChoice ?? "auto") : "auto",
      parallelToolCalls: true,
      serverSearch: searchRoute?.kind === "server" ? searchRoute : undefined,
      store: false,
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

  function imageFailure(error) {
    if (error.code === "SESSION_RELOAD") return SESSION_RELOAD;
    return error.code?.startsWith("IMAGE_") ? { code: error.code, path: error.path, message: error.message } : normalizeError(error);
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
    const items = inputItems ?? requestInput(state, { question, additions, rendererVersion, ...staged }).input;
    const protocol = protocolFor(state.config);
    const { history, imageKeys, pdfImageTokens } = state.imageHistory.estimate(
      state.contextProjection.items(items, state.imageHistory.copy, requestSupportsImages(state)), protocol, state.imageTurn, state.authorizedImagePaths);
    const route = state.mixedProtocols && !state.activeController ? nextSearchRoute(state.sessionId) : state.requestSearch;
    const price = priceProspectiveRequest({
      instructions: buildInstructions({ includeImages: requestSupportsImages(state),
        rendererVersion, customSystemPrompt: state.config?.systemPrompt ?? "" }),
      tools: toolsFor(state, rendererVersion, route),
      items: wireItems(state, history),
      pdfImageTokens,
      reserveTokens: budget.configured ? RESERVE : 0,
    });
    const estimatedInput = price.total - price.components.reserve;
    const occupancy = calibratedOccupancy(state.occupancyAnchor, estimatedInput, imageKeys);
    return { budget, price, occupancy, estimatedInput,
      measurement: { localTokens: estimatedInput, imageKeys } };
  }

  function committedPrice(state) {
    if (state.readOnly || state.toolRepair) return { price: null, occupancy: null };
    const references = state.compactedSurface ? JSON.stringify([...trackedFileReferences(state), ...pdfReferences(state)]) : null;
    const key = [state.items.length, state.compactedSurface, state.config, state.requestSearch, references, state.searchRevision, requestCapacity(state), requestSupportsImages(state)];
    if (!state.committedPriceCache || key.some((value, index) => value !== state.committedPriceCache.key[index])) {
      state.committedPriceCache = { key, value: priceLocalRequest(state, {}) };
    }
    const local = state.committedPriceCache.value;
    state.lastPrice = local.price;
    // Anchors can change without canonical items changing.
    return { ...local, occupancy: calibratedOccupancy(state.occupancyAnchor, local.estimatedInput, local.measurement.imageKeys) };
  }

  function prepareTurnImages(state, turnId, images, pdfs) {
    state.imageTurn = createImageTurn(turnId, images);
    if (!pdfs.length) return pdfs;
    const active = state.imageHistory.pageKeys(currentSurface(state));
    return state.imageTurn.selectPdfs(pdfs, requestSupportsImages(state), active);
  }

  async function pricePendingRequest(state, { question, additions, rendererVersion = RENDERER_VERSION, allowCompaction = true, images = [], explorations = [], pdfs = [] }) {
    if (state.readOnly) return { blocked: true };
    const local = priceLocalRequest(state, { question, additions, rendererVersion, images, explorations, pdfs });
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
        body: (await buildModelBody(state, { question, additions, rendererVersion, images, explorations, pdfs }, state.activeController?.signal)).body,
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
    const range = compactionRange(state, history, budget.capacity);
    const needsCompaction = allowCompaction && pressure && range.balanced && range.items.length > 0;
    if (exceedsCapacity && !needsCompaction) {
      return {
        status: "capacity", blocked: true, exact: exactInput !== null,
        error: { code: "CAPACITY", message: "Context cannot fit with the answer reserve. Remove context files or increase the context window in settings." },
        price, occupancy, budget, contributors: largestContributors(state, additions, price, pdfs),
      };
    }
    return { blocked: false, needsCompaction, price, occupancy, budget };
  }

  function largestContributors(state, additions, price, pdfs) {
    const entries = (additions ?? []).map(mutation => ({
      path: mutation.path, kind: mutation.kind, tokens: measureItems([mutation]),
    }));
    if (pdfs.length) for (const pdf of state.imageHistory.recordPdfs(currentSurface(state), pdfs)) {
      const text = renderContextEnvelope([{ ...pdf, kind: 'pdf' }], { includeImages: requestSupportsImages(state) });
      const images = pdfImages([pdf]).reduce((sum, page) => sum + page.tokens, 0);
      entries.push({ path: pdf.path, kind: 'pdf', tokens: measureItems([{ text }]) + images });
    }
    return entries
      .sort((left, right) => right.tokens - left.tokens)
      .slice(0, 3)
      .map((entry) => ({ ...entry, estimated: true, total: price.total }));
  }

  return {
    requestCapacity, requestSupportsImages, effortPlan, anchoredEffort,
    searchEnabled, availableReasoningEfforts, reasoningEffort, nextSearchRoute, validateSearchForSend,
    renderTurnInput, modelItems, wireItems, usableCompaction, currentSurface, compactionHistory, compactionRange,
    trackedPaths, trackedFileReferences, pdfReferences, buildBody, materializeImages, imageFailure, streamHistory, buildModelBody,
    resolveApiKey, validateForSend, committedPrice, pricePendingRequest, prepareTurnImages,
  };
}

module.exports = { createConversationRequests };
