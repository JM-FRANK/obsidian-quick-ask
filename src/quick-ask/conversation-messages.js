const { effectiveRecords } = require("./session-editing");
const { citedAnswer } = require("./web-search");
const { isMessage, messageText, messageReasoning } = require("./protocol");
const { selectionSnapshots } = require("./history-selections");
const { toolHistory } = require('./tool-history');
const { acceptedExplorations } = require('./selection-transfer');
const { switchesByTurn } = require("./session-switch");
const { pdfDetails } = require('./pdf-input');
const { attachPdfNotes } = require('./pdf-sources');
const { imageTarget } = require("./session-format");
const { createTurnUsage } = require("./tokens");
const { isOfficialAnthropic } = require("./provider-compat");

// Identity is independent of the legacy edit permission carried by turnId.
function messageKey(turnId, role) {
  return turnId ? `${turnId}:${role}` : null;
}

// What the model was sent for each attachment, parallel to `images`.
function imageSlots(turnId, refs) {
  return refs.map((ref, index) => ({ target: imageTarget(turnId, null, index), ref }));
}

// Mark attachments that later requests replaced with text. Returns their targets.
function omitImages(messages, changes) {
  const omitted = new Map(changes.filter(change => change.placeholder).map(change => [change.target, change.placeholder]));
  if (omitted.size) for (const slot of messages.flatMap(entry => entry.imageSlots ?? []))
    if (omitted.has(slot.target)) slot.placeholder = omitted.get(slot.target);
  return new Set(omitted.keys());
}

// Reconstruct visible turns without losing their original Markdown or moving
// readable reasoning into a separate, later assistant message.
function questionFromInput(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.startsWith("<quick_ask_context>")) return null;
  return trimmed || null;
}

// Turn Token Usage as the live turn reported it: legacy `turn/usage` records,
// replaced by the terminal `turn/finished.usageSamples` when present.
function turnUsage(records) {
  let usage = createTurnUsage();
  for (const record of records) {
    const payload = record.payload ?? {};
    if (record.kind === "turn/started") usage = createTurnUsage();
    if (record.kind === "turn/usage") usage.record(payload, { attemptId: payload.attemptId ?? `attempt-${usage.attempts() + 1}` });
    if (record.kind === "turn/finished" && Array.isArray(payload.usageSamples)) {
      usage = createTurnUsage();
      for (const sample of payload.usageSamples) usage.record(sample, { attemptId: sample.attemptId });
    }
  }
  return usage.totals();
}

// When the turn started and finished, as recorded. Recovery closes an interrupted
// turn at the next start, so that time says nothing about its answer.
function attachTimes(assistant, startedAt, finished) {
  if (!finished.at || finished.payload?.state === "interrupted") return;
  assistant.finishedAt = finished.at;
  if (startedAt) assistant.startedAt = startedAt;
}

// The reopened answer carries the same usage pill as when it finished.
function attachUsage(assistant, records, config) {
  const usage = turnUsage(records);
  if (!usage.total) return;
  assistant.usage = usage;
  if (config?.model && !assistant.model) assistant.model = config.model;
}

function withRefusalExplanation(text, explanation) {
  if (!explanation) return text;
  return text ? text + "\n\n" + explanation : explanation;
}

function incompleteNotice(turn, text = turn.text) {
  let label = "process.incomplete";
  if (turn.incompleteReason === "refusal") {
    if (isOfficialAnthropic(turn.config?.baseUrl ?? turn.baseUrl)) label = "process.refusalRetained";
    else if (!text.trim() && !turn.refusalExplanation?.trim()) label = "process.refusal";
  }
  return { kind: "interrupted", label };
}

// A process header shows the status itself, but has no room for advice.
function needsIncompleteNotice(notice, steps) {
  return !steps?.length || notice.label === "process.refusalRetained";
}

function legacyConversationFromRecords(records, switches = null) {
  const messages = [];
  let turnStart = 0;
  let assistant = null;
  let nativeReasoning = "";
  let selections = [];
  let turnId = null, config = null, editable = false;
  let activeTurnId = null;
  function finishIdentity() {
    if (activeTurnId && assistant?.text) assistant.messageKey = messageKey(activeTurnId, "assistant");
    activeTurnId = null;
  }
  const tools = new Map(toolHistory(records ?? []).map(group => [group.index, group]));
  for (const [index, record] of (records ?? []).entries()) {
    if (tools.has(index)) messages.push(tools.get(index));
    const payload = record.payload ?? {};
    if (record.kind === "turn/started") {
      finishIdentity();
      messages.push(...(switches?.get(payload.turnId) ?? []));
      assistant = null; nativeReasoning = ""; turnId = payload.turnId; config = payload.config ?? null; editable = Boolean(payload.editDraft);
      turnStart = index;
      activeTurnId = turnId;
      selections = selectionSnapshots(payload.additions, payload.pdfs);
    }
    if (record.kind === "item/output") nativeReasoning += messageReasoning(payload.item);
    if (record.kind === "item/input") {
      const items = payload.items ?? (payload.item ? [payload.item] : []);
      const questionIndex = items.findLastIndex(isMessage);
      const explorations = new Map(acceptedExplorations(payload).map(transfer => [transfer.index, transfer]));
      for (const [position, item] of items.entries()) {
        if (!isMessage(item)) continue;
        const transfer = explorations.get(position);
        if (transfer) {
          const { text, index, ...card } = transfer;
          messages.push({ kind: "exploration", turnId, ...card });
          continue;
        }
        const text = messageText(item);
        // Context envelopes are data, even when a selection contains tag-like text.
        if (String(text).trim().startsWith("<quick_ask_context>") || payload.searchState?.index === position) continue;
        const question = questionFromInput(text);
        const images = position === questionIndex ? payload.images : null;
        const pdfs = position === questionIndex ? payload.pdfs?.map(pdfDetails) : null;
        if (question !== null || images?.length || selections.length || pdfs?.length) {
          messages.push({ role: "user", ...(activeTurnId ? { messageKey: messageKey(activeTurnId, "user") } : {}),
            ...(editable && turnId ? { turnId } : {}), text: question ?? "", ...(images?.length ? { images } : {}),
            ...(images?.length && payload.retainedImages ? { imageSlots: imageSlots(payload.turnId ?? turnId, payload.retainedImages) } : {}),
            ...(pdfs && { pdfs }), ...(selections.length ? { selections } : {}) });
          selections = [];
        }
      }
    }
    if (record.kind === "item/output" && payload.tool !== true && isMessage(payload.item)) {
      const text = messageText(payload.item);
      if (text) { assistant = { role: "assistant", text }; const displayText = citedAnswer(text, [payload.item]); if (displayText !== text) assistant.displayText = displayText; messages.push(assistant); }
    }
    if (record.kind === "turn/finished") {
      selections = [];
      if (!assistant && (payload.text || payload.refusalExplanation || payload.reasoning || nativeReasoning)) {
        assistant = { role: "assistant", text: payload.text ?? "" };
        messages.push(assistant);
      }
      if (payload.refusalExplanation) assistant.refusalExplanation = payload.refusalExplanation;
      finishIdentity();
      if (assistant && editable) { assistant.turnId = turnId; if ((payload.config ?? config)?.model) assistant.model = (payload.config ?? config).model; }
      if (assistant && payload.displayText && payload.displayText !== assistant.text) assistant.displayText = payload.displayText;
      if (assistant && (payload.reasoning || nativeReasoning)) assistant.reasoning = payload.reasoning || nativeReasoning;
      if (assistant && payload.sources?.length) assistant.sources = payload.sources;
      if (assistant && payload.searchSuggestions?.length) assistant.searchSuggestions = payload.searchSuggestions;
      if (assistant && payload.searchStatuses?.length) assistant.searchStatuses = payload.searchStatuses;
      if (assistant) {
        attachUsage(assistant, records.slice(turnStart, index + 1), payload.config ?? config);
        attachTimes(assistant, records[turnStart].kind === "turn/started" ? records[turnStart].at : null, record);
      }
      if (payload.state === "interrupted") messages.push({ kind: "interrupted", text: payload.error?.message ?? "" });
      if (payload.state === "incomplete") messages.push(incompleteNotice(payload));
    }
    if (record.kind === "compaction/checkpoint") messages.push({
      kind: "compaction", ...(payload.trigger === "manual" ? { manual: true } : {}), items: (payload.range?.to ?? 0) - (payload.range?.from ?? 0) + 1,
      before: payload.estimatedBefore, after: payload.estimatedAfter,
    });
  }
  finishIdentity();
  return messages;
}

function conversationFromRecords(records = []) {
  const messages = attachPdfNotes(visibleConversation(records), records ?? []);
  omitImages(messages, (records ?? []).flatMap(record => record.kind === "session/images" ? record.payload.changes : []));
  return messages;
}

// New and old turns can share a log. Only explicitly versioned turns use the
// ordered display projection; old records keep their original interpretation.
function visibleConversation(records) {
  records = effectiveRecords(records);
  const switches = switchesByTurn(records);
  if (!(records ?? []).some(record => record.kind === "turn/started" && record.payload?.processVersion === 1))
    return legacyConversationFromRecords(records, switches);
  const messages = [];
  let chunk = [];
  const flush = () => {
    if (!chunk.length) return;
    const start = chunk.find(record => record.kind === 'turn/started');
    messages.push(...(switches.get(start?.payload?.turnId) ?? []));
    messages.push(...(start?.payload?.processVersion === 1 ? processConversation(chunk) : legacyConversationFromRecords(chunk)));
    chunk = [];
  };
  for (const record of records ?? []) {
    if (record.kind === 'turn/started') flush();
    chunk.push(record);
    if (record.kind === "turn/finished") flush();
  }
  flush(); return messages;
}

function processConversation(records) {
  const { restoreProcess, processParts } = require('./turn-process');
  const base = legacyConversationFromRecords(records);
  const start = records.find(record => record.kind === 'turn/started').payload;
  const finished = records.findLast(record => record.kind === 'turn/finished')?.payload;
  const groups = toolHistory(records);
  const byGroup = new Map(groups.map(group => [group.id, group]));
  const parts = processParts(restoreProcess(records.filter(record => record.payload?.turnId === start.turnId)), finished?.text);
  const steps = parts.steps.map(step => step.kind !== 'tool' ? step : {
    ...step, call: byGroup.get(step.groupId)?.calls.find(call => call.callId === step.callId),
  });
  // Missing optional metadata must not hide readable reasoning or tool calls.
  const recordedReasoning = steps.filter(step => step.kind === 'reasoning').map(step => step.text).join('');
  const reasoning = finished?.reasoning || base.filter(entry => entry.role === 'assistant').map(entry => entry.reasoning ?? '').join('');
  if (reasoning && reasoning !== recordedReasoning) {
    const text = reasoning.startsWith(recordedReasoning) ? reasoning.slice(recordedReasoning.length) : reasoning;
    steps.push({ kind: 'reasoning', id: 'unsegmented-reasoning', text, unsegmented: true });
  }
  const knownCalls = new Set(steps.filter(step => step.kind === 'tool').map(step => `${step.groupId}\n${step.callId}`));
  for (const group of groups) for (const call of group.calls) {
    if (!knownCalls.has(`${group.id}\n${call.callId}`)) steps.push({ kind: 'tool', id: `unsegmented:${group.id}:${call.callId}`, groupId: group.id, callId: call.callId, call, unsegmented: true });
  }
  const answer = base.findLast(entry => entry.role === 'assistant');
  const firstStep = records.findIndex(record => ['turn/process', 'turn/tool-started', 'turn/tool-finished'].includes(record.kind));
  const checkpoints = records.flatMap((record, index) => record.kind === 'compaction/checkpoint' ? [index] : []);
  const result = [], afterProcess = [];
  for (const entry of base) {
    if (entry.role === 'assistant' || entry.kind === 'tools' || entry.kind === 'interrupted') continue;
    const after = entry.kind === 'compaction' && checkpoints.shift() > firstStep && firstStep >= 0;
    (after ? afterProcess : result).push(entry);
  }
  const notice = base.find(entry => entry.kind === 'interrupted');
  if (steps.length) result.push({ kind: 'process', id: start.turnId, turnId: start.turnId,
    status: finished?.state ?? 'interrupted', steps, ...(finished?.incompleteReason && { notice }) });
  result.push(...afterProcess);
  if (answer?.text || answer?.refusalExplanation) {
    const { reasoning: _reasoning, ...visible } = answer;
    result.push({ ...visible, turnId: start.turnId });
  } else if (finished && parts.answer) {
    const assistant = { role: 'assistant', text: parts.answer, turnId: start.turnId,
      ...(start.turnId ? { messageKey: messageKey(start.turnId, "assistant") } : {}) };
    attachUsage(assistant, records, finished.config ?? start.config);
    attachTimes(assistant, records.find(record => record.kind === 'turn/started').at,
      records.findLast(record => record.kind === 'turn/finished'));
    result.push(assistant);
  }
  if (notice && (finished?.state !== 'incomplete' || needsIncompleteNotice(notice, steps))) result.push(notice);
  return result;
}

// Whether the log holds the accepted question of `turnId`: an input record
// after that turn's start.
function questionAccepted(records = [], turnId) {
  if (!turnId) return false;
  const start = (records ?? []).findIndex(record => record.kind === "turn/started" && record.payload?.turnId === turnId);
  return start >= 0 && records.slice(start + 1).some(record => record.kind === "item/input");
}

module.exports = { conversationFromRecords, withRefusalExplanation, incompleteNotice, needsIncompleteNotice, imageSlots, omitImages, questionAccepted, questionFromInput, messageKey };
