// Native Messages blocks stay ordered through tool continuations and replay.
// Only the wire groups adjacent result items into a single user message.
const { anthropicParameters, inputUsage } = require('./provider-compat');

function requestHeaders(apiKey) {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
}

const textBlock = text => ({ type: 'text', text });
const message = (role, content) => ({ type: 'anthropic_message', role, content });
const userMessage = text => message('user', text ? [textBlock(text)] : []);
const assistantMessage = text => message('assistant', text ? [textBlock(text)] : []);
const isThinking = block => block.type === 'thinking' || block.type === 'redacted_thinking';
const withoutThinking = item => ({ ...item, content: item.content.filter(block => !isThinking(block)) });
const cached = block => ({ ...block, cache_control: { type: 'ephemeral' } });

function imageBlock(image) {
  if (image.placeholder) return textBlock(image.placeholder);
  // Local token estimates have paths only. The tokenizer drops image blocks.
  if (!image.url) return { type: 'image' };
  const match = /^data:(image\/[^;,]+);base64,/.exec(image.url);
  if (!match) throw new Error('Expected a base64 image');
  return { type: 'image', source: { type: 'base64', media_type: match[1], data: image.url.slice(match[0].length) } };
}

function imageContent(text, images) {
  return [...(text ? [textBlock(text)] : []), ...images.flatMap(image => image.label ? [textBlock(image.label), imageBlock(image)] : [imageBlock(image)])];
}

function imageToolResults(items, results) {
  return items.map(item => results.has(item)
    ? { ...item, content: imageContent(item.content, results.get(item).images) } : item);
}

function historyCalls(calls, messages) {
  if (calls.some(call => call.name.length > 200)) throw new Error('HISTORY_INCOMPATIBLE');
  return [...messages, message('assistant', calls.map(call => ({
    type: 'tool_use', id: call.callId, name: call.name, input: call.input,
  })))];
}

function toolContinuationItems({ calls, outputs }) {
  return calls.map((call, index) => ({ type: 'anthropic_tool_result', tool_use_id: call.callId, content: outputs[index] ?? '' }));
}

function functionCalls(item) {
  return item.content.filter(block => block.type === 'tool_use').map(block => ({
    id: block.id, callId: block.id, name: block.name, arguments: JSON.stringify(block.input),
  }));
}

function historyMessages(input) {
  const messages = [];
  let results;
  for (const item of input) {
    if (item.type === 'anthropic_tool_result') {
      if (!results) {
        results = [];
        messages.push({ role: 'user', content: results });
      }
      results.push({ ...item, type: 'tool_result' });
      continue;
    }
    results = null;
    // Whitespace beside an answer or a tool call is accepted and replayed as
    // it came. The API rejects a message that has nothing else to say.
    const blank = item.content.every(block => block.type === 'text' ? !block.text.trim() : isThinking(block));
    const content = item.content.filter(block => block.type !== 'text' || block.text && !blank);
    if (content.length) messages.push({ role: item.role, content });
  }
  return messages;
}

function buildRequestBody({ model, instructions, input = [], tools = [], maxOutputTokens, reasoningEffort }) {
  const messages = historyMessages(input);
  const last = messages.at(-1);
  if (last?.role !== 'user') throw new Error('Messages requires a final user message');
  last.content[last.content.length - 1] = cached(last.content.at(-1));
  return { model, ...anthropicParameters(model, reasoningEffort, maxOutputTokens),
    ...(instructions && { system: [cached(textBlock(instructions))] }),
    messages, ...(tools.length && { tools, tool_choice: { type: 'auto' } }) };
}

function retryWithoutThinking(error, body) {
  if (error?.status !== 400 || !error.message.includes('The block is bound to a different conversation')) return null;
  if (!body.messages.some(item => item.content.some(isThinking))) return null;
  const messages = body.messages.map(withoutThinking);
  return { ...body, messages: messages.filter(item => item.content.length) };
}

function invalid(message) { throw { kind: 'protocol', message }; }

function usage(state, value, emit) {
  if (!value) return;
  // The metering layer keeps the last sample for each attempt. A delta
  // replaces only the fields it reports, including on interrupted streams.
  const merged = { ...state.usage, ...value };
  const input = inputUsage(merged);
  // Messages has disjoint counters and no total. Recompute on every delta.
  if (input !== null && Number.isFinite(merged.output_tokens)) merged.total_tokens = value.total_tokens ?? input + merged.output_tokens;
  state.usage = merged;
  const sample = { source: 'stream', usage: merged };
  state.usageSamples.push(sample);
  emit({ type: 'usage', ...sample });
}

function appendText(state, emit, delta, reasoning = false) {
  if (!delta) return;
  if (reasoning) state.reasoning += delta;
  else state.text += delta;
  emit({ type: reasoning ? 'reasoning-summary-delta' : 'text-delta', delta });
}

function citation(state, value) {
  if (value?.type !== 'web_search_result_location') return;
  const evidence = state.searchEvidence ??= { sources: [] };
  const { url, title, cited_text } = value;
  evidence.sources.unshift({ url, title, snippet: cited_text });
}

function output(state, partial = false) {
  const content = [];
  const ordered = [...state.blocks.entries()].sort(([a], [b]) => a - b);
  const ids = new Set(), conflicts = new Set();
  for (const [, { block }] of ordered) {
    if (block.type !== 'tool_use' || !block.id) continue;
    if (ids.has(block.id)) conflicts.add(block.id);
    ids.add(block.id);
  }
  if (!partial && conflicts.size) invalid('Duplicate Messages tool ID');
  for (const [, { block, closed, json }] of ordered) {
    if (block.type === 'text' && block.text && (!partial || block.text.trim())) content.push(textBlock(block.text));
    if (block.type === 'thinking' && closed && block.signature) content.push(block);
    if (block.type === 'redacted_thinking') content.push(block);
    if (block.type === 'tool_use' && closed && block.id && block.name && !conflicts.has(block.id)) {
      let input = block.input;
      if (json) {
        try { input = JSON.parse(json); } catch { continue; }
      }
      if (input && typeof input === 'object' && !Array.isArray(input)) content.push({ ...block, input });
    }
  }
  return content.length ? [message('assistant', content)] : [];
}

function complete(state, emit) {
  const reason = state.stopReason;
  if (!reason) invalid('Missing Messages stop_reason');
  const items = output(state);
  const calls = items.flatMap(functionCalls);
  if (reason === 'tool_use') {
    const expected = [...state.blocks.values()].filter(({ block }) => block.type === 'tool_use').length;
    if (!calls.length || calls.length !== expected) invalid('Incomplete Messages tool call');
    for (const call of calls) {
      state.callOrder.push({ ...call, emitted: true });
      emit({ type: 'function-call', ...call });
    }
  }
  const completed = ['end_turn', 'stop_sequence', 'tool_use'].includes(reason);
  state.terminalOutput = items;
  state.terminal = { type: 'terminal', responseId: state.responseId, status: completed ? 'completed' : 'incomplete',
    incompleteReason: completed ? null : reason, output: items };
  if (reason === 'refusal') state.terminal.refusalExplanation = state.stopDetails?.explanation;
  emit(state.terminal);
}

function handleFrame(frame, state, emit) {
  let event;
  try { event = JSON.parse(frame.data); } catch { invalid('Invalid Messages stream JSON'); }
  const { type, index, delta } = event;
  if (type === 'error') throw { kind: 'provider', error: event.error };
  if (type === 'message_start') {
    state.blocks = new Map();
    state.responseId = event.message.id ?? null;
    emit({ type: 'created', responseId: state.responseId });
    usage(state, event.message.usage, emit);
    return;
  }
  if (!state.blocks) return;
  if (type === 'content_block_start') {
    const block = event.content_block;
    state.blocks.set(index, { block, json: '', closed: false });
    if (block.type === 'text') {
      appendText(state, emit, block.text);
      for (const entry of block.citations ?? []) citation(state, entry);
    }
    if (block.type === 'thinking') {
      block.thinking ??= '';
      appendText(state, emit, block.thinking, true);
    }
    if (block.type === 'web_search_tool_result') {
      const evidence = state.searchEvidence ??= { sources: [] };
      if (Array.isArray(block.content)) {
        for (const { url, title } of block.content) evidence.sources.push({ url, title });
      } else evidence.error = block.content?.error_code ?? 'SEARCH_FAILED';
    }
  } else if (type === 'content_block_delta') {
    const slot = state.blocks.get(index);
    if (!slot || slot.closed) return;
    const { block } = slot;
    if (block.type === 'text' && delta.type === 'text_delta') {
      block.text = (block.text ?? '') + delta.text;
      appendText(state, emit, delta.text);
    } else if (block.type === 'thinking' && delta.type === 'thinking_delta') {
      block.thinking += delta.thinking;
      appendText(state, emit, delta.thinking, true);
    } else if (block.type === 'thinking' && delta.type === 'signature_delta') {
      block.signature = (block.signature ?? '') + delta.signature;
    } else if (block.type === 'tool_use' && delta.type === 'input_json_delta') {
      slot.json += delta.partial_json;
    } else if (delta.type === 'citations_delta') citation(state, delta.citation);
  } else if (type === 'content_block_stop') {
    const slot = state.blocks.get(index);
    if (slot) slot.closed = true;
  } else if (type === 'message_delta') {
    state.stopReason = delta.stop_reason ?? state.stopReason;
    state.stopDetails = delta.stop_details ?? event.stop_details ?? state.stopDetails;
    usage(state, event.usage, emit);
  } else if (type === 'message_stop') complete(state, emit);
}

module.exports = { requestHeaders, buildRequestBody, handleFrame, withoutThinking, partialOutput: state => state.blocks ? output(state, true) : [],
  userMessage, assistantMessage, imageMessage: (text, images) => message('user', imageContent(text, images)),
  imageToolResults, historyCalls, historyMessages, toolContinuationItems, functionCalls, retryWithoutThinking };
