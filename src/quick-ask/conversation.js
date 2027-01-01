const { effectiveRecords, latestTurn, recoverableDraft, changedConnection } = require("./session-editing");
const { PROCESS_VERSION, createTurnProcess } = require("./turn-process");
const { imagePaths: normalizeImagePaths } = require("./images");
const { normalizeReasoningEffort } = require("./reasoning");
const { protocolFor, toolOutputId } = require("./protocol");
const { pdfSummary, pdfDetails, renamePdfSelections } = require('./pdf-input');
const { removedPageImages } = require('./pdf-sources');
const { createImageTurn } = require('./image-selection');
const { createImageHistory } = require('./image-tool-results');
const { normalizeSearchSettings } = require("./web-search");
const { createStore } = require("zustand/vanilla");
const { missingToolResults, replayHistory } = require("./history-replay");
const { checkConversion, declaresNeutral, sourceConfig } = require("./session-format");
const { createProjectionPublisher } = require("./stream-presentation");
const { deriveTitle, isSupportedSession, hasUnknownSchema, unknownFeatures, replayRecords } = require("./sessions");
const { createRetryPolicy, normalizeError, createAbortController } = require("./transport");
const { RENDERER_VERSION } = require("./prompt-renderer");
const { createContextProjection } = require('./context-projection');
const { withSelectionUnits } = require('./selection-position');
const { acceptedExplorations } = require('./selection-transfer');
const { validateQuickAskSettings, normalizeQuickAskSettings, sessionSupportsImages, ANSWER_RESERVE_TOKENS } = require("./settings");
const { createToolExecutor } = require("./tool");
const { createTurnUsage, createSessionUsage } = require("./tokens");
const { createConversationRequests } = require("./conversation-request");
const { createConversationCompaction } = require("./conversation-compaction");
const { createConversationTurn } = require("./conversation-turn");

const MAX_CONCURRENT_TURNS = 3;
const SESSION_RELOAD = Object.freeze({ code: "SESSION_RELOAD", message: "Reload this conversation before sending." });
const STREAM_EVENT_KINDS = Object.freeze([
  "created", "text-delta", "reasoning-summary-delta", "reasoning-text-delta",
  "function-call-delta", "function-call", "usage", "diagnostic", "terminal",
]);

// The Quick Ask conversation runtime: one turn at a time per session, at most
// three turns in flight across sessions, durable state before every request,
// and a complete local canonical item history that every request is built from.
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
      pdfs: options.environment?.pdfs,
      getMaxConcurrent: () => normalizeQuickAskSettings(getSettings()?.quickAsk).toolConcurrency }),
    getContextBudget = () => null,
  } = options;

  const {
    requestCapacity, requestSupportsImages, effortPlan, anchoredEffort,
    searchEnabled, availableReasoningEfforts, reasoningEffort, nextSearchRoute, validateSearchForSend,
    renderTurnInput, modelItems, wireItems, usableCompaction, currentSurface, compactionHistory, compactionRange,
    trackedPaths, trackedFileReferences, pdfReferences, buildBody, materializeImages, imageFailure, streamHistory, buildModelBody,
    resolveApiKey, validateForSend, committedPrice, pricePendingRequest, prepareTurnImages,
  } = createConversationRequests({
    sessionStore, trackerFor, environment, getSettings, stateFor, pushProjection, SESSION_RELOAD,
  });
  const { compactSession, closeInterruptedCompaction } = createConversationCompaction({
    sessionStore, trackerFor, isEnabled, environment, getSettings, policy, stateFor, pushProjection,
    requestCapacity, anchoredEffort, modelItems, wireItems, usableCompaction, currentSurface,
    compactionHistory, compactionRange, trackedPaths, trackedFileReferences, pdfReferences, buildBody, materializeImages,
    imageFailure, streamHistory, resolveApiKey,
  });
  const { runAttempt, processProjection, settleToolActivities, finishTurn } = createConversationTurn({
    sessionStore, trackerFor, isEnabled, environment, getSettings, policy, idleTimeoutMs,
    toolExecutor, getContextBudget, pushProjection,
    requestCapacity, renderTurnInput, currentSurface, imageFailure, streamHistory, buildModelBody, resolveApiKey,
  });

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
  function setReasoningEffort(sessionId, value) {
    const state = stateFor(sessionId);
    if (state.readOnly) return reasoningEffort(sessionId);
    state.reasoningEffort = normalizeReasoningEffort(value, availableReasoningEfforts(sessionId));
    state.reasoningDirty = true;
    pushProjection(state, { kind: "reasoning-effort", value: state.reasoningEffort });
    return state.reasoningEffort;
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
        imageHistory: createImageHistory(environment.images?.cacheDirectory),
        toolGroups: [],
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
      imageCacheDirectory: environment.images?.cacheDirectory,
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
    // A call that was compacted away is never sent again and needs none.
    const sent = new Set(state.compactedSurface ? state.compactedItems : state.items);
    state.toolRepair = missingToolResults(history, state.config, item => sent.has(item))[0];
    if (!state.toolRepair) committedPrice(state);
    state.upgradeGuard = await sessionStore.guardUpgrade?.(sessionId, raw);
    state.reloadRequired = false;
    return { state, parsed, ...(editing && { raw }) };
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
    state.requestSupportsImages = requestSupportsImages(state);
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
      state.requestSupportsImages = undefined;
      state.preparing = false;
      state.manualCompacting = false;
      state.activeController = null;
      pushProjection(state, { kind: "compaction-idle" });
    }
  }

  function pushProjection(state, projection) {
    // Images dropped before a turn is recorded belong to it, see turn/started.
    if (projection.kind === "images") state.preflightRemoved += removedPageImages(projection.changes);
    publishers.get(state.sessionId)?.push(projection);
  }

  // One user turn: durable pending state, then the streamed attempt.
  async function send(sessionId, question, { signal = null, reservation = null, additions = null, webSearch = undefined, webSearchRevision = undefined, reasoning = undefined, rendererVersion = RENDERER_VERSION, images = [], pdfs = [], editDraft = null, explorations = [] } = {}) {
    const state = stateFor(sessionId);
    if (state.readOnly) return { status: "read-only", accepted: false };
    if (reservation && state.staging === reservation) reservation.consumed = true;
    if (reservation?.controller.signal.aborted) return { status: "stopped", accepted: false };
    // Unaccepted transfers are draft-only. The accepted canonical input holds
    // everything needed to restore them if the user later withdraws this turn.
    if (editDraft?.pending?.explorations || editDraft?.pending?.pdfs || editDraft?.pdfs) {
      const { pdfs: _pdfs, ...draft } = editDraft;
      const { explorations: _pendingExplorations, pdfs: _pendingPdfs, ...pending } = draft.pending ?? {};
      editDraft = { ...draft, pending };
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

    const includeImages = requestSupportsImages(state);
    if (images.length && !includeImages) return { status: "failed", accepted: false, error: { code: "IMAGE_UNSUPPORTED" } };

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
    state.requestSupportsImages = includeImages;
    state.preparing = true;
    state.activeController = controller;
    const stagedPdfs = reservation?.stagedPdfs ?? trackerFor(sessionId).stagePdfs?.(pdfs);
    const prepareAndRun = async () => {
      if (controller.signal.aborted) return { status: "stopped", accepted: false };
      const turnId = `turn-${environment.scheduler.now?.() ?? Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (reservation) reservation.turnId = turnId;
      let paths, preparedImages;
      try {
        paths = normalizeImagePaths(images);
        preparedImages = paths.length ? await environment.images.readForSend(paths) : [];
        pdfs = prepareTurnImages(state, turnId, preparedImages, pdfs);
      } catch (error) {
        if (controller.signal.aborted) return { status: "stopped", accepted: false };
        return { status: "failed", accepted: false, error: { code: error.code ?? "IMAGE_MISSING", path: error.path, message: error.message } };
      }
      const capturedAdditions = additions ?? (typeof trackerFor(sessionId).mutationsForSend === "function"
        ? await trackerFor(sessionId).mutationsForSend() : []);
      const selectionSources = new Map();
      for (const mutation of capturedAdditions) {
        if (mutation.kind !== 'selection' || mutation.page != null || Number.isInteger(mutation.startUnit) || selectionSources.has(mutation.path)) continue;
        try { selectionSources.set(mutation.path, await environment.vault?.readText?.(mutation.path)); }
        catch { selectionSources.set(mutation.path, null); }
      }
      const stagedAdditions = withSelectionUnits(capturedAdditions, path => selectionSources.get(path));
      if (controller.signal.aborted) return { status: "stopped", accepted: false };
      if (!isEnabled()) return { status: "disabled" };
      state.preflightRemoved = 0;
      const preflight = await pricePendingRequest(state, { question, additions: stagedAdditions, rendererVersion, images: preparedImages, explorations, pdfs });
      const removedPdfPages = state.preflightRemoved;
      if (controller.signal.aborted) return { status: "stopped", accepted: false };
      if (!isEnabled()) return { status: "disabled" };
      if (preflight.blocked) return preflight;
      const turn = { turnId, config: { ...state.config, contextWindowTokens: state.requestCapacity }, editDraft, processVersion: PROCESS_VERSION, process: createTurnProcess(), question, imagePaths: paths, images: preparedImages, pdfs, additions: stagedAdditions, explorations, status: "running", text: "", reasoning: "", responseId: null, controller, searchSources: [], searchStatuses: [], searchSettings, searchEnabled: enabled, reasoningEffort: effort, reasoningAnchor: effortPlan(state, effort).topLevel, rendererVersion };
      state.editableTurn = await sessionStore.append(sessionId, "turn/started", { turnId, config: turn.config, ...(recoverableDraft(editDraft) ? { editDraft } : {}), processVersion: PROCESS_VERSION, question, ...(paths.length ? { images: paths } : {}), ...(pdfs.length ? { pdfs: pdfs.map(pdfSummary) } : {}), ...(removedPdfPages && { removedPdfPages }), additions: stagedAdditions, webSearch: enabled, searchExecution: selectedSearch.kind === 'provider-search' ? 'independent' : 'mixed', nextSearchEnabled: searchSettings.defaultEnabled ? enabled : false, reasoningEffort: effort, reasoningAnchor: turn.reasoningAnchor, rendererVersion }, { upgradeGuard: state.upgradeGuard });
      stagedPdfs?.started();
      state.usage = createTurnUsage();
      state.usageSamples = [];
      state.pendingMutations = stagedAdditions;
      state.upgradeGuard = null;
      if (pdfs.length) turn.pdfDetails = pdfs.map(pdfDetails);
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
        // A region formerly in context may now need an automatic image slot.
        if (pdfs.length) turn.pdfs = pdfs = prepareTurnImages(state, turnId, preparedImages, pdfs);
        // Include the checkpoint, file references AND the pending question
        // and additions. Never send an oversized request after shrinking history.
        const after = await pricePendingRequest(state, { question, additions: stagedAdditions, rendererVersion, allowCompaction: false, images: preparedImages, explorations, pdfs });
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
      if (!reservation?.stagedPdfs) stagedPdfs?.finish();
      if (state.turn?.toolQuestion) {
        await state.turn.toolQuestion.state.pdfTools?.release();
        delete state.turn.toolQuestion;
      }
      state.task = null;
      state.imageTurn = undefined;
      state.requestCapacity = undefined;
      state.requestSupportsImages = undefined;
      state.preparing = false;
      state.activeController = null;
      externalSignal?.removeEventListener?.("abort", abort);
      if (state.turn?.controller === controller) {
        state.turn.controller = null;
        state.turn.images = [];
        delete state.turn.pdfs;
        if (state.turn.status === "running") state.turn.status = "interrupted";
      }
      if (state.turn?.status === 'interrupted') await settleToolActivities(state, state.turn, 'interrupted');
    }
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
  async function recover(sessionId, { retrieve = null, editing = false } = {}) {
    let state, parsed;
    // Recheck ownership and pairing after every repair, including after a
    // partial recovery. Compare the exact physical snapshot at the barrier.
    let previousRepair;
    for (;;) {
      ({ state, parsed } = await load(sessionId, { editing }));
      if (state.readOnly) return { status: "read-only" };
      if (state.activeController || state.turn?.controller || state.staging) return { status: "running" };
      const repair = state.toolRepair;
      if (!repair) break;
      const key = JSON.stringify([repair.turnId, toolOutputId(repair.item)]);
      if (previousRepair === key) throw new Error("Quick Ask tool result recovery failed");
      previousRepair = key;
      await sessionStore.append(sessionId, "item/output", repair, { expectedText: parsed.validText });
    }
    // An edit can expose compacted calls. Leave turn and compaction recovery to restart.
    if (editing) return { status: "clean" };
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
      // The turn that entry becomes; `turnId` is still the last one until then.
      stagedTurnId: state.staging?.turnId ?? null,
      status: (state.staging && !state.staging.consumed) || state.preparing ? "running" : state.turn?.status ?? "idle",
      text: state.turn?.text ?? "",
      reasoning: state.turn?.reasoning ?? "",
      turnId: state.turn?.turnId,
      ...(state.turn?.pdfDetails && { pdfs: state.turn.pdfDetails }),
      ...(state.turn ? processProjection(state.turn) : {}),
      error: state.turn?.error ?? null,
      responseId: state.turn?.responseId ?? null,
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
      supportsImages: requestSupportsImages(state),
      consumed: false,
      stagedEntry: null,
      controller: createAbortController(environment.network),
      stagePdfs(pdfs) {
        reservation.stagedPdfs = trackerFor(sessionId).stagePdfs(pdfs);
      },
      release() {
        if (state.staging === reservation) {
          reservation.stagedPdfs?.finish();
          state.staging = null;
        }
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
      await recover(sessionId, { editing: true });
      pushProjection(state, { kind: "session-edited", action: action.kind });
      return { status: "committed", draft: action.payload.draft ?? null };
    } catch (error) {
      if (committed) state.reloadRequired = true;
      if (!committed && ["HISTORY_INCOMPATIBLE", "HISTORY_HAS_IMAGES"].includes(error.message)) {
        if (error.turnId == null) return { status: "failed", error: { code: error.message } };
        const turnNumber = records.filter(r => r.kind === "turn/started").findIndex(r => r.payload.turnId === error.turnId) + 1;
        return { status: "failed", error: { code: error.message, turnId: error.turnId, turnNumber } };
      }
      return { status: "failed", error: { code: committed ? "SESSION_RELOAD" : "SESSION_EDIT" } };
    } finally { state.editing = false; }
  }

  async function configure(sessionId, patch, { sameProtocol = false } = {}) {
    return editSession(sessionId, (parsed, state, raw) => {
      const config = { ...state.config, ...patch, configurationVersion: (state.config.configurationVersion ?? 0) + 1 };
      // Check after reloading, so a stale menu or exploration cannot change protocol implicitly.
      const switching = (config.protocol ?? "responses") !== (state.config.protocol ?? "responses");
      if (sameProtocol && switching) throw new Error("HISTORY_INCOMPATIBLE");
      const portable = changedConnection(state.config, config);
      if ((portable || config.providerProfileId !== state.config.providerProfileId) && !sessionSupportsImages(config, getSettings()?.quickAsk)) {
        // A provider-specific checkpoint may no longer apply on the target.
        const items = usableCompaction(state, config) ? state.compactedItems : state.items;
        const first = items.find(state.imageHistory.hasImages);
        if (first) throw Object.assign(new Error("HISTORY_HAS_IMAGES"), { turnId: state.itemOrigins.get(first).turnId });
      }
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
      const explorations = input ? acceptedExplorations(input.payload).map(({ index, ...transfer }) => transfer) : [];
      const draft = turn.payload.editDraft;
      // Recorded paths are those of the time; later renames move them.
      const renames = parsed.records.filter(record => record.kind === "context/file-renamed" && record.seq > turn.seq);
      const pdfs = (input?.payload.pdfs?.map(pdfDetails) ?? turn.payload.pdfs)
        ?.filter(pdf => pdf.content !== 'region').map(pdf => ({ ...pdf,
          path: renames.reduce((path, { payload }) => payload.oldPath === path ? payload.newPath : path, pdf.path) }));
      const pending = { ...draft.pending, ...(explorations.length && { explorations }), ...(pdfs && { pdfs }) };
      for (const { payload } of renames) {
        pending.selections = renamePdfSelections(pending.selections, payload.oldPath, payload.newPath);
      }
      return { kind: "session/withdrawn", payload: { turnId: turn.payload.turnId, draft: { ...draft, pending } } };
    });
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
