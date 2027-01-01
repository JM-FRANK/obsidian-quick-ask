const { latestTurn, restoredDraft, sessionUsage: replaySessionUsage, connectionKey, legacyRoleProfile } = require("./session-editing");
const { PROCESS_VERSION, createTurnProcess, restoreProcess } = require("./turn-process");
const { imagePaths: normalizeImagePaths } = require("./images");
const { normalizeReasoningEffort } = require("./reasoning");
const { protocolFor, messageText, isToolOutput, isUserMessage, callsFromItem, toolOutputId } = require("./protocol");
const { pdfDetails, renamePdfSelections } = require('./pdf-input');
const { renamePdfDraft } = require('./pdf-draft');
const { createImageHistory } = require("./image-tool-results");
const { occupancyAnchor } = require("./occupancy");
const { toolHistory, UNKNOWN_OUTCOME } = require("./tool-history");
const { createContextProjection } = require("./context-projection");
const { compactionCoordinates } = require("./compaction");
const { createTurnUsage, createSessionUsage } = require("./tokens");
const { declaresMixed } = require("./session-format");

// Rebuilds a conversation's in-memory session state from its durable JSONL
// records. The canonical mutations below are shared with live turns, so a
// replayed session holds the same items, images, usage and compacted surface
// that the turns produced when they ran.

// Only model history can establish a missing result. Display activities and
// hosted searches never enter this map. Providers may reuse ids across turns.
function missingToolResults(records, config, included = () => true) {
  const pending = new Map();
  let owner;
  for (const { kind, payload = {}, source } of records) {
    if (kind === 'turn/started') owner = payload.turnId;
    if (kind !== 'item/output') continue;
    const turnId = payload.turnId ?? owner;
    const key = id => JSON.stringify([turnId, id]);
    for (const call of callsFromItem(payload.item)) {
      if (call.callId && included(payload.item)) pending.set(key(call.callId), { turnId, call, source });
    }
    if (isToolOutput(payload.item)) pending.delete(key(toolOutputId(payload.item)));
  }
  return Array.from(pending.values(), ({ turnId, call, source }) => ({
    turnId, tool: true, recovered: true,
    item: protocolFor(source ?? config).toolContinuationItems({ calls: [call], outputs: [UNKNOWN_OUTCOME] }).at(-1),
  }));
}

function rememberImages(state, paths = []) {
  if (!Array.isArray(paths)) return;
  for (const path of paths) {
    try { for (const valid of normalizeImagePaths([path])) state.authorizedImagePaths.add(valid); } catch { /* Invalid legacy metadata grants no access. */ }
  }
}

function appendCanonicalItem(state, item, contextInput = false, source = state.turn?.config ?? state.config) {
  state.contextProjection.add(item, contextInput);
  // Count batches in the complete history, before any cut. Consecutive
  // parallel results close just one batch.
  const turnId = state.turn?.turnId;
  const last = state.items.at(-1), previous = state.itemOrigins?.get(last);
  const batch = previous && previous.turnId === turnId
    ? previous.batch + Number(isToolOutput(last) && !isToolOutput(item)) : 0;
  state.items.push(item);
  state.itemOrigins?.set(item, { connection: connectionKey(source), protocol: source.protocol ?? 'responses', turnId, batch });
  if (state.compactedSurface) state.compactedItems.push(item);
}

// The request-level effort an accepted turn sent, bound to its connection:
// a later request on the same model keeps it so the cached prefix survives.
function effortAnchorFor(turn) {
  return turn?.reasoningAnchor ? { effort: turn.reasoningAnchor, connection: connectionKey(turn.config) } : null;
}

function applyCompactedSurface(state, checkpoint, source = state.config, historyEnd) {
  state.compactedSurface = checkpoint;
  // An opaque provider checkpoint is usable only by the connection that made it.
  state.compactedConnection = connectionKey(source);
  // Live commits and replay resolve the same durable cut against the full log.
  const end = historyEnd ?? compactionCoordinates(state.items, state.portablePrefixLength).toFull(checkpoint.range?.to ?? -1) + 1;
  state.compactedItems = state.items.slice(end);
  state.compactedPdfs = state.items.slice(0, end).flatMap(item => state.contextProjection.pdfsOf(item) ?? []);
  // A successful compaction is an explicit prefix discontinuity and resets
  // the exact occupancy anchor.
  state.occupancyAnchor = null;
}

function recordUsage(state, samples) {
  if (!Array.isArray(samples)) return;
  const attemptId = `attempt-${state.usage.attempts() + 1}`;
  for (const sample of samples) {
    const sampleId = sample.attemptId ?? attemptId;
    state.usage.record(sample, { attemptId: sampleId });
    (state.usageSamples ??= []).push({ source: sample.source, usage: sample.usage, attemptId: sampleId, ...(sample.scope ? { scope: sample.scope } : {}) });
    if (sample.scope !== 'search' && state.turn?.requestMeasurement) {
      const anchor = occupancyAnchor(sample.usage, state.turn.requestMeasurement);
      if (anchor) state.occupancyAnchor = anchor;
    }
  }
}

function applyRecord(state, record) {
  state.contextProjection.sourceRecord(record);
  const payload = record.payload ?? {};
  switch (record.kind) {
    case "session/features":
      if (declaresMixed(record)) {
        state.mixedProtocols = true;
        state.portablePrefixLength = 0;
      }
      break;
    case "session/thinking-discarded": {
      // Preserve native tool fields and the original items used for display.
      const { withoutThinking } = protocolFor(payload.origin);
      const connection = connectionKey(payload.origin);
      for (const item of state.items) {
        if (item.role === "assistant" && state.itemOrigins.get(item).connection === connection)
          state.contextProjection.replace(item, withoutThinking(item));
      }
      state.occupancyAnchor = null;
      state.committedPriceCache = null;
      break;
    }
    case "session/images":
      state.imageHistory.apply(payload.changes);
      break;
    case "session/configured":
      // Each 1.1.0 Responses switch covered every earlier switch's prefix.
      if (!state.mixedProtocols && payload.portable === true && state.config.protocol === "responses") {
        state.portablePrefixLength = state.items.length;
      }
      // Canonical items stay as recorded. A request projects them for its
      // connection, so selecting another model and back changes nothing.
      state.config = { ...payload.config };
      if (payload.portable) {
        state.nonStreaming = false;
        state.inputTokensUnsupported = false;
        state.officialUnsupported = false;
        state.officialCapability = null;
        state.exactInputTokens = null;
      }
      state.requestSearch = null;
      state.requestEffort = null;
      state.occupancyAnchor = null;
      break;
    case "session/search-state":
      state.searchEnabled = payload.enabled === true;
      break;
    case "item/input":
    case "item/output": {
      const items = payload.items ?? (payload.item ? [payload.item] : []);
      if (record.kind === 'item/input') {
        rememberImages(state, payload.images);
        if (payload.pdfs) {
          state.turn.pdfDetails = payload.pdfs.map(pdfDetails);
          state.contextProjection.bindPdfs(items[payload.pdfIndex], payload.pdfs, state.turn.additions, state.turn.rendererVersion);
        }
        state.imageHistory.rememberInput(items, payload.images, state.turn?.turnId, payload.retainedImages, payload.pdfs, payload.pdfIndex);
      }
      // Context projection and omission of legacy image-only questions follow session-format.
      const questionIndex = items.findLastIndex(isUserMessage);
      for (const [position, item] of items.entries()) {
        if (record.kind === 'item/output' && payload.tool === true && isToolOutput(item)) {
          if (payload.pdfs) {
            state.contextProjection.bindPdfResult(item, payload);
            state.imageHistory.bindPages(item, payload.pdfs, state.turn.turnId);
          }
          state.imageHistory.remember(item, payload.imagePaths ?? payload.images, payload.turnId ?? state.turn?.turnId, payload.retainedImages);
          rememberImages(state, payload.imagePaths ?? payload.images);
        }
        const isQuestion = position === questionIndex;
        if (record.kind === 'item/input' && payload.searchState?.index === position) state.searchStates?.set(item, payload.searchState.enabled === true);
        if (record.kind === 'item/input' && isQuestion && payload.images?.length && !payload.retainedImages && !messageText(item)) continue;
        appendCanonicalItem(state, item, !isQuestion, record.source);
      }
      break;
    }
    case "compaction/start":
      state.compactionOpen = true;
      state.pendingCheckpoint = null;
      break;
    case "compaction/checkpoint":
      if (state.compactionOpen) state.pendingCheckpoint = record;
      break;
    case "compaction/end":
      state.compactionOpen = false;
      // An unmappable rollback checkpoint leaves the previous surface intact.
      if (!record.inactive && payload?.ok === true && state.pendingCheckpoint) {
        applyCompactedSurface(state, state.pendingCheckpoint.payload, state.pendingCheckpoint.source, state.pendingCheckpoint.historyEnd);
      }
      state.pendingCheckpoint = null;
      break;
    case "turn/accepted":
      if (state.turn?.turnId === payload.turnId) state.effortAnchor = effortAnchorFor(state.turn);
      break;
    case "context/file-renamed":
      // A retry reads the PDFs of the last question where they are now.
      if (state.turn?.pdfDetails) state.turn.pdfDetails = state.turn.pdfDetails
        .map(pdf => pdf.path === payload.oldPath ? { ...pdf, path: payload.newPath } : pdf);
      break;
    case "turn/usage":
      recordUsage(state, [payload]);
      break;
    case "turn/started":
      state.contextProjection.beginTurn(payload.additions ?? [], payload.rendererVersion ?? 1);
      if (typeof payload.nextSearchEnabled === "boolean") state.searchEnabled = payload.nextSearchEnabled;
      if (payload.reasoningEffort) state.reasoningEffort = normalizeReasoningEffort(payload.reasoningEffort);
      state.usage = createTurnUsage();
      state.usageSamples = [];
      state.turn = {
        turnId: payload.turnId,
        processVersion: payload.processVersion,
        config: payload.config ?? { ...state.config },
        editDraft: payload.editDraft,
        question: payload.question ?? "",
        additions: payload.additions ?? [],
        imagePaths: payload.images ?? [],
        pdfDetails: payload.pdfs,
        rendererVersion: payload.rendererVersion ?? 1,
        // Older turns sent their requested effort at request level.
        reasoningAnchor: payload.reasoningAnchor ?? payload.reasoningEffort ?? null,
        status: "running",
        text: "",
        reasoning: "",
        responseId: null,
      };
      break;
    case "turn/finished":
      if (Array.isArray(payload.usageSamples)) {
        state.usage = createTurnUsage();
        state.usageSamples = [];
        recordUsage(state, payload.usageSamples);
        // Legacy anchors have no matching request baseline. Read the log as
        // before, but estimate until the next provider sample can calibrate.
        if (Object.hasOwn(payload, "occupancyAnchor")) state.occupancyAnchor = payload.occupancyAnchor?.version === 1 ? payload.occupancyAnchor : null;
      }
      state.sessionUsage.addTurn(state.usage.totals());
      if (state.turn && state.turn.turnId === payload.turnId) {
        state.turn = {
          ...state.turn,
          status: payload.state ?? "complete",
          text: payload.text ?? state.turn.text,
          reasoning: payload.reasoning ?? state.turn.reasoning,
          error: payload.error ?? null,
        };
      }
      break;
    default:
      break;
  }
}

// Replaces the session's replayable state with the state the log describes.
// `records` are the effective records after edits; `rawRecords` is the full
// log, which session usage, the restored draft and the editable turn read.
// Unsent search and reasoning choices survive the replay.
function replayHistory(state, { header, records = [], rawRecords = [], quickAskSettings, imageCacheDirectory } = {}) {
  state.config = { ...header?.config, protocol: header?.config?.protocol ?? "responses" };
  protocolFor(state.config);
  const draftSearch = state.searchDirty ? state.searchEnabled : undefined;
  const draftEffort = state.reasoningDirty ? state.reasoningEffort : undefined;
  state.reasoningEffort = undefined;
  state.usage = createTurnUsage();
  state.usageSamples = [];
  state.sessionUsage = createSessionUsage();
  state.searchEnabled = undefined;
  state.items = [];
  state.mixedProtocols = false;
  state.portablePrefixLength = 0;
  state.authorizedImagePaths = new Set();
  state.imageHistory = createImageHistory(imageCacheDirectory);
  state.contextProjection = createContextProjection();
  state.compactedSurface = null;
  state.compactedConnection = null;
  state.compactedItems = [];
  state.compactedPdfs = [];
  state.itemOrigins = new WeakMap();
  state.searchStates = new WeakMap();
  state.effortAnchor = null;
  state.pendingCheckpoint = null;
  state.compactionOpen = false;
  state.occupancyAnchor = null;
  state.lastPrice = null;
  state.lastOccupancy = null;
  state.committedPriceCache = null;
  state.turn = null;
  for (const record of records) {
    applyRecord(state, record);
  }
  state.roleDisplayProfile = legacyRoleProfile(state.config, quickAskSettings);
  if (state.turn?.processVersion === PROCESS_VERSION) {
    const turnRecords = records.filter(record => record.payload?.turnId === state.turn.turnId);
    state.turn.process = createTurnProcess(restoreProcess(turnRecords));
  }
  state.sessionUsage = replaySessionUsage(rawRecords);
  state.restoredDraft = restoredDraft(rawRecords);
  state.editableTurn = latestTurn(rawRecords);
  // Only the editable copies follow renames. The bound request envelopes
  // above keep the original selection paths, even for an in-flight rename.
  if (state.turn?.additions.some(item => item.page != null) || state.restoredDraft?.pending.selections.some(item => item.page != null)
    || state.restoredDraft?.pending.pdfs?.length) {
    const withdrawal = rawRecords.findLast(record => record.kind === 'session/withdrawn');
    for (const { kind, payload, seq } of records) {
      if (kind !== 'context/file-renamed') continue;
      const { oldPath, newPath } = payload;
      if (seq > state.editableTurn?.seq) {
        state.turn.additions = renamePdfSelections(state.turn.additions, oldPath, newPath);
        const draft = state.turn.editDraft;
        if (draft) state.turn.editDraft = { ...draft, pending: renamePdfDraft(draft.pending, oldPath, newPath) };
      }
      if (state.restoredDraft && seq > withdrawal.seq) {
        state.restoredDraft = { ...state.restoredDraft, pending: renamePdfDraft(state.restoredDraft.pending, oldPath, newPath) };
      }
    }
  }
  state.toolGroups = toolHistory(records);
  if (draftSearch !== undefined) state.searchEnabled = draftSearch;
  if (draftEffort !== undefined) state.reasoningEffort = draftEffort;
  return state;
}

module.exports = { missingToolResults, replayHistory, applyRecord, rememberImages, appendCanonicalItem, applyCompactedSurface, recordUsage, effortAnchorFor };
