// Pure projections shared by runtime, storage and presentation. Physical logs
// retain billed attempts; only the effective conversation can grant permissions.
const { normalizeProviderProfiles } = require('./provider-profiles');
const { normalizeProfiles } = require('./profiles');
const { t } = require('./i18n');
const { createTurnUsage, createSessionUsage, formatTokens } = require('./tokens');
const { callsFromItem, isToolOutput, toolOutputId, protocolFor } = require('./protocol');

const LIFECYCLE = new Set(['context/file-renamed', 'context/file-deleted', 'context/file-removed']);
// Legacy logs have prompt text but no role identity. Infer a display label only
// from one exact match; never attach that inferred identity to request config.
function legacyRoleProfile(config, settings) {
  if (!config || config.systemProfileId || config.systemProfileName || typeof config.systemPrompt !== 'string') return null;
  let match = null;
  for (const profile of normalizeProfiles(settings).systemProfiles) {
    if (profile.prompt !== config.systemPrompt) continue;
    if (match) return null;
    match = { id: profile.id, name: profile.name };
  }
  return match;
}
function effectiveRecords(records = []) {
  records ??= [];
  const withdrawn = new Set(records.filter(r => r.kind === 'session/withdrawn').map(r => r.payload?.turnId));
  let owner = null;
  return records.filter(record => {
    if (record.kind === 'turn/started') owner = record.payload?.turnId;
    if (record.kind.startsWith('session/') || LIFECYCLE.has(record.kind)) return true;
    return !withdrawn.has(record.payload?.turnId ?? owner);
  });
}
// Whether a session has asked anything that still counts: a withdrawn turn
// leaves its records in the log but not in the history.
function hasQuestionHistory(records) {
  return effectiveRecords(records).some(record => ["turn/started", "item/input", "item/output"].includes(record.kind));
}
function latestTurn(records) { return effectiveRecords(records).findLast(r => r.kind === 'turn/started'); }
function recoverableDraft(value) {
  return value?.version === 1 && typeof value.composer === 'string' &&
    Array.isArray(value.pending?.files) && Array.isArray(value.pending?.selections) && Array.isArray(value.images);
}
function restoredDraft(records = []) {
  const record = records.findLast(r => ['session/withdrawn', 'turn/started'].includes(r.kind));
  return record?.kind === 'session/withdrawn' && recoverableDraft(record.payload?.draft) ? record.payload.draft : null;
}
function compactionUsage(value) {
  const usage = createTurnUsage();
  for (const sample of Array.isArray(value) ? value : value ? [{ source: 'terminal', usage: value }] : [])
    usage.record(sample, { attemptId: sample.attemptId });
  return usage.totals();
}
function sessionUsage(records = []) {
  const total = createSessionUsage();
  let usage = createTurnUsage();
  for (const record of records) {
    const p = record.payload ?? {};
    if (record.kind === 'turn/started') usage = createTurnUsage();
    if (record.kind === 'turn/usage') usage.record(p, { attemptId: p.attemptId ?? `attempt-${usage.attempts() + 1}` });
    if ((record.kind === 'compaction/checkpoint' || (record.kind === 'compaction/end' && p.ok === false)) && p.usage) total.addTurn(compactionUsage(p.usage));
    if (record.kind === 'turn/finished') {
      if (Array.isArray(p.usageSamples)) {
        usage = createTurnUsage();
        for (const sample of p.usageSamples) usage.record(sample, { attemptId: sample.attemptId });
      }
      total.addTurn(usage.totals());
    }
  }
  return total;
}
function modelWindowDetail(model, language) {
  if (model.contextWindowTokens === null) return '';
  const window = formatTokens(model.contextWindowTokens).replace(' tok', '').replace('.0', '');
  return model.contextWindowSource === 'default' ? t(language, 'providers.defaultWindow', { window }) : window;
}
function modelChoices(settings, protocol = 'responses', defaultName = 'Default connection', language) {
  const entries = normalizeProviderProfiles(settings).providerProfiles.flatMap(profile => profile.models
    .filter(model => model.id && (protocol === null || model.protocol === protocol)).map(model => ({
      profileId: profile.id, profileName: profile.name ?? defaultName, model: model.id, detail: modelWindowDetail(model, language),
      config: { providerProfileId: profile.id, providerProfileName: profile.name, providerSearchMode: profile.searchMode,
        baseUrl: profile.baseUrl, secretId: profile.secretId, protocol: model.protocol, model: model.id,
        contextWindowTokens: model.contextWindowTokens },
    })));
  const counts = new Map();
  for (const entry of entries) counts.set(entry.model, (counts.get(entry.model) ?? 0) + 1);
  return entries.map(entry => ({ ...entry, label: counts.get(entry.model) > 1 ? `${entry.profileName} · ${entry.model}` : entry.model }));
}
// Keep the display policy independent of selection state for a future setting.
function selectionLabel(model, effort, mode = 'effort') {
  return mode === 'model' ? model : mode === 'both' ? `${model} · ${effort}` : effort;
}
function hasPendingDraft(draft, trackedFiles = [], attachedPdfs = []) {
  const tracked = new Set(trackedFiles.filter(file => file.status !== 'staged').map(file => file.path));
  return Boolean(draft?.composer || draft?.pending?.selections?.length || draft?.pending?.explorations?.length || draft?.images?.length || draft?.pending?.images?.length ||
    draft?.pending?.files?.some(file => !tracked.has(file.path)) ||
    draft?.pending?.pdfs?.some(entry => !entry.chip && !entry.sent && (entry.pages || !attachedPdfs.some(pdf => pdf.path === entry.path))) || trackedFiles.some(file => file.status === 'staged'));
}
function inheritSessionRole(defaults, current) {
  if (!current) return { ...defaults };
  return { ...defaults, systemPrompt: current.systemPrompt ?? '',
    systemProfileId: current.systemProfileId ?? null, systemProfileName: current.systemProfileName ?? null };
}
function changedConnection(a, b) {
  return connectionKey(a) !== connectionKey(b);
}
// Identifies the connection whose provider-specific items a request may replay.
function connectionKey(config) {
  return JSON.stringify([config?.protocol ?? 'responses', config?.baseUrl, config?.secretId, config?.model]);
}
function isPortableItem(item, protocol) {
  if (protocol === 'anthropic-messages') return ['anthropic_message', 'anthropic_tool_result'].includes(item.type);
  return protocol === 'responses'
    ? ['message', 'function_call', 'function_call_output'].includes(item.type)
    : !item.type && ['user', 'assistant', 'tool'].includes(item.role);
}
function sameProtocolItem(item, protocol) {
  let next;
  if (protocol === 'anthropic-messages') {
    if (item.type === 'anthropic_tool_result') {
      if (typeof item.content !== 'string') throw new Error('HISTORY_INCOMPATIBLE');
      next = { type: 'anthropic_tool_result', tool_use_id: item.tool_use_id, content: item.content };
    } else {
      if (!['user', 'assistant'].includes(item.role) || !Array.isArray(item.content)) throw new Error('HISTORY_INCOMPATIBLE');
      const content = item.content.flatMap(block => {
        if (block.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }];
        if (block.type === 'tool_use' && item.role === 'assistant' && block.name && block.input &&
            typeof block.input === 'object' && !Array.isArray(block.input)) {
          return [{ type: 'tool_use', id: block.id, name: block.name, input: block.input }];
        }
        if (block.type === 'thinking' || block.type === 'redacted_thinking') return [];
        throw new Error('HISTORY_INCOMPATIBLE');
      });
      next = { type: item.type, role: item.role, content };
    }
  } else if (protocol === 'responses') {
    if (item.type === 'message') {
      if (!['user', 'assistant'].includes(item.role) || !Array.isArray(item.content)) throw new Error('HISTORY_INCOMPATIBLE');
      const content = item.content.map(block => {
        if (['input_text', 'output_text'].includes(block.type)) return { type: block.type, text: block.text };
        if (block.type === 'refusal') return { type: 'refusal', refusal: block.refusal };
        if (block.type === 'input_image') return { type: 'input_image', image_url: block.image_url };
        throw new Error('HISTORY_INCOMPATIBLE');
      });
      next = { type: 'message', role: item.role, content };
    } else if (item.type === 'function_call') next = { type: item.type, call_id: item.call_id, name: item.name, arguments: item.arguments };
    else if (item.type === 'function_call_output') next = { type: item.type, call_id: item.call_id, output: item.output };
  } else {
    let content = item.content ?? null;
    if (Array.isArray(content)) content = content.map(block => {
      if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text };
      if (block.type === 'image_url' && typeof block.image_url?.url === 'string') return { type: 'image_url', image_url: { url: block.image_url.url } };
      throw new Error('HISTORY_INCOMPATIBLE');
    });
    else if (content !== null && typeof content !== 'string') throw new Error('HISTORY_INCOMPATIBLE');
    next = { role: item.role, content };
    if (typeof item.refusal === 'string') next.refusal = item.refusal;
    if (item.role === 'tool') next.tool_call_id = item.tool_call_id;
    if (item.tool_calls) next.tool_calls = item.tool_calls.map(call => ({ id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } }));
  }
  return next;
}

// The wire key must fit even when a provider supplies an arbitrarily long
// id. FNV-1a/128 over the stable tuple keeps it independent of the request
// slice, log sequence numbers and session id (which can change on import).
function convertedId({ turnId, batch }, id) {
  let value = 0x6c62272e07bb014262b821756295c58dn;
  for (const byte of new TextEncoder().encode(JSON.stringify([turnId, batch, id])))
    value = BigInt.asUintN(128, (value ^ BigInt(byte)) * 0x1000000000000000000013bn);
  return 'call_' + value.toString(16);
}

// `keep` marks items sent unchanged because they belong to the target connection.
function portableItems(items, protocol, copy = () => {}, keep = () => false, originAt = () => undefined, legacy = false) {
  const projected = [], calls = [], afterResults = [];
  const pending = new Map();
  // The 1.1.x reader checks call ids across the entire unupgraded log.
  const legacyIds = legacy ? new Set() : null;
  let turn, batchStart = 0;
  function refuse() {
    throw Object.assign(new Error('HISTORY_INCOMPATIBLE'), { turnId: turn });
  }
  function begin(id, wireId) {
    if (!id || pending.has(id) || legacyIds?.has(id)) refuse();
    legacyIds?.add(id);
    pending.set(id, wireId);
  }
  function finish(id) {
    const wireId = pending.get(id);
    if (!pending.delete(id)) refuse();
    return wireId;
  }

  function convert(item, source, index) {
    // session-format also imports the edit projections. Resolve the codec
    // only when crossing protocols, after both modules have loaded.
    const block = require('./session-format').encodeItem(item, source);
    const target = protocolFor({ protocol });
    const emit = next => { copy(item, next, index); projected.push(next); };
    if (['reasoning', 'hostedSearch', 'effort', 'compaction'].includes(block.kind)) return;
    if (block.kind === 'result') {
      const callId = finish(block.callId);
      // Calls wait for the first result so even trailing assistant text
      // precedes them. Chat folds that text into the call message.
      if (calls.length) {
        const messages = projected.splice(batchStart);
        projected.push(...target.historyCalls(calls.splice(0), messages));
      }
      if (block.parts.some(part => part.kind !== 'text')) refuse();
      const outputs = [block.parts.map(part => part.text).join('')];
      emit(target.toolContinuationItems({ calls: [{ callId }], outputs }).at(-1));
      if (!pending.size && afterResults.length) projected.push(...afterResults.splice(0));
      batchStart = projected.length;
      return;
    }
    if (block.kind === 'message') {
      if (!['user', 'assistant'].includes(block.role) || (pending.size && block.role !== 'assistant')) refuse();
    } else if (block.kind !== 'call') refuse();
    const answering = pending.size > 0 && calls.length === 0;
    let text = '';
    const images = [];
    for (const part of block.parts ?? [block]) {
      if (part.kind === 'thinking') continue;
      if (part.kind === 'call') {
        if (answering || block.role === 'user' || typeof part.callId !== 'string' || typeof part.name !== 'string' || !part.name || part.replay?.fields.callType) refuse();
        const args = part.args === '' ? '{}' : part.args;
        const input = typeof args === 'string' ? JSON.parse(args) : args;
        if (!input || typeof input !== 'object' || Array.isArray(input)) refuse();
        const callId = convertedId(source, part.callId);
        begin(part.callId, callId);
        calls.push({ callId, name: part.name, input, arguments: typeof args === 'string' ? args : JSON.stringify(input) });
      } else if (part.kind === 'image' && block.role === 'user') images.push({ url: part.url });
      else if (part.kind === 'text' || part.kind === 'refusal') text += part.text;
      else refuse();
    }
    if (block.role === 'user') {
      emit(images.length ? target.imageMessage(text, images) : target.userMessage(text));
      batchStart = projected.length;
    }
    if (block.role === 'assistant' && text) {
      const message = target.assistantMessage(text, block.replay?.fields.phase);
      // Recovery may place commentary between two results. Keep those
      // results together on the target wire without changing the source.
      if (answering) afterResults.push(message);
      else emit(message);
    }
  }

  for (const [index, item] of items.entries()) {
    const source = originAt(index);
    if (source?.turnId !== turn) {
      if (pending.size) refuse();
      turn = source?.turnId;
      batchStart = projected.length;
    }
    try {
      const native = keep(item, index);
      if (!native && source && source.protocol !== (protocol ?? 'responses')) {
        convert(item, source, index);
        continue;
      }
      if ((native && !legacy) || !isPortableItem(item, protocol)) {
        if (native) projected.push(item);
        batchStart = projected.length;
        continue;
      }
      const next = native ? item : sameProtocolItem(item, protocol);
      if (!native) copy(item, next, index);
      projected.push(next);
      batchStart = projected.length;
      if (isToolOutput(next)) finish(toolOutputId(next));
      else {
        const batch = callsFromItem(next);
        if (pending.size && !batch.length && (legacy || next.role !== 'assistant')) refuse();
        for (const call of batch) begin(call.callId, call.callId);
      }
    } catch (error) {
      if (error instanceof SyntaxError || error.code === 'HISTORY_INCOMPATIBLE' || error.message === 'HISTORY_INCOMPATIBLE') refuse();
      throw error;
    }
  }
  if (pending.size) refuse();
  return projected;
}
module.exports = { effectiveRecords, hasQuestionHistory, latestTurn, recoverableDraft, restoredDraft, sessionUsage, modelChoices, selectionLabel, changedConnection, connectionKey, portableItems, inheritSessionRole, compactionUsage, hasPendingDraft, legacyRoleProfile };
