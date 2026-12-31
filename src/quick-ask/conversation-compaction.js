const { connectionKey, compactionUsage } = require("./session-editing");
const { usesOfficialCompaction } = require("./provider-adapter");
const { providerExtendedCache } = require("./provider-profiles");
const { protocolFor, isMessage, messageText, callsFromItem } = require("./protocol");
const { applyCompactedSurface } = require("./history-replay");
const { unknownFeatures } = require("./sessions");
const { normalizeQuickAskSettings, ANSWER_RESERVE_TOKENS: RESERVE } = require("./settings");
const { capacityBudget } = require("./tokens");
const {
  CompactionTransaction, compactionCoordinates,
  buildSummaryInstruction, frameSummary, requestOfficialCompaction,
  measureItems, measureText, replayCompactionSurface,
} = require("./compaction");

// Compacts older history through the provider or a fallback summary.
// Commits the checkpoint and closes interrupted transactions during recovery.
function createConversationCompaction({
  sessionStore, trackerFor, isEnabled, environment, getSettings, policy, stateFor, pushProjection,
  requestCapacity, anchoredEffort, modelItems, wireItems, usableCompaction, currentSurface,
  compactionHistory, compactionRange, trackedPaths, trackedFileReferences, pdfReferences, buildBody, materializeImages,
  imageFailure, streamHistory, resolveApiKey,
}) {
  async function compactSession(state, { reason = "pressure", fallbackOnly = false } = {}) {
    if (state.readOnly) return { status: "read-only" };
    if (!isEnabled() || state.activeController?.signal.aborted) return { status: "aborted" };
    const budget = capacityBudget(requestCapacity(state), { reserveTokens: RESERVE });
    const capacity = budget.configured ? budget.capacity : 0;
    // Tracked file references are reintroduced in stable first-added order
    // and are deliberately outside the retained-tail budget.
    const history = compactionHistory(state);
    const range = compactionRange(state, history, capacity);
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
    // A provider checkpoint can echo user messages. Summarize image-bearing
    // prefixes directly, including inline parts in imported history.
    const hasImages = state.imageHistory.keys(range.items).length || projected.some(item =>
      [item.content, item.output].some(parts => Array.isArray(parts) && parts.some(part => part?.type === "input_image")));
    const hasPdfs = range.items.some(state.contextProjection.hasPdf) || state.compactedPdfs?.length;
    const mode = !fallbackOnly && !hasImages && !hasPdfs && officialSupported(state) ? "official" : "fallback";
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
    const priced = state.imageHistory.withAttachmentLabels(projected, protocolFor(state.config));
    await transaction.start({
      turnId,
      range,
      mode,
      trigger: reason,
      shadowedIds: Array.from({ length: count }, (_, index) => `item-${range.from + index}`),
      estimatedBefore: measureItems(wireItems(state, priced)) + state.imageHistory.pdfTokens(range.items),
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
    const pdfs = [...(state.compactedPdfs ?? []), ...range.items.flatMap(item => state.contextProjection.pdfsOf(item) ?? [])];
    const references = pdfReferences(state, pdfs);
    const committed = await transaction.commit({
      checkpoint: { framed: summary.framed },
      // Include the same PDF references the next request will carry.
      estimatedAfter: state.mixedProtocols || references.length
        ? measureItems(wireItems(state, [protocolFor(state.config).userMessage(summary.framed), ...references]))
        : measureText(summary.framed),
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
      extendedCache: providerExtendedCache(state.config, getSettings()?.quickAsk),
      // The fallback summary output cap is fixed and never a setting. Search
      // permission never carries into a summary: provider-executed search is
      // withheld, and the plugin executes no tool call here.
      // The summary keeps the effort this connection last sent, so a newly
      // selected effort does not cost the cached prefix before the next turn.
      body: buildBody(state, {}, { input }, { maxOutputTokens: 8192, searchRoute: { kind: "off", provider: "off" }, effort: anchoredEffort(state) }),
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

  return { compactSession, closeInterruptedCompaction };
}

module.exports = { createConversationCompaction };
