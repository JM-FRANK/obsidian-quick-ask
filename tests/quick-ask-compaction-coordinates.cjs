// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createConversation } = require('../src/quick-ask/conversation');
const { compactionCoordinates, frameSummary } = require('../src/quick-ask/compaction');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
const { protocolFor, messageText } = require('../src/quick-ask/protocol');
const { parseLog } = require('../src/quick-ask/sessions');

const id = 'session';
const at = '2026-12-01T00:00:00.000Z';

// Serialize each read so replay cannot depend on live object identities.
function fixture(protocol = 'responses', contextWindowTokens = 200000) {
  const native = protocolFor({ protocol });
  const initial = { protocol, baseUrl: 'https://relay.example/v1', model: 'one', secretId: 'key', contextWindowTokens };
  let config = initial;
  const header = { kind: 'header', sessionId: id, createdAt: at, title: 'History', config, schemaVersion: protocol === 'responses' ? 1 : 2 };
  const records = [], requests = [], dividers = [];
  function append(kind, payload) {
    const record = { seq: records.length, at, kind, payload };
    records.push(record);
    return record;
  }
  const sessionStore = {
    append: (_, kind, payload) => append(kind, payload),
    readLog: () => parseLog([header, ...records].map(record => JSON.stringify(record)).join('\n') + '\n'),
  };
  function switchTo(model) {
    header.schemaVersion = protocol === 'responses' ? 3 : 4;
    const portable = model !== config.model;
    config = { ...config, model, configurationVersion: (config.configurationVersion ?? 0) + 1 };
    append('session/configured', { config, portable });
  }
  function turn(label, { tools = false, question = label } = {}) {
    append('turn/started', { turnId: label, question, config, rendererVersion: 9, additions: [] });
    append('turn/accepted', { turnId: label });
    append('item/input', { items: [native.userMessage(question)], ...(!question ? { images: ['photo.png'] } : {}) });
    if (tools) {
      const items = [
        { type: 'reasoning', id: 'rs_' + label, summary: [] },
        { type: 'web_search_call', id: 'ws_' + label, status: 'completed', action: { type: 'search', query: label } },
        ...native.toolContinuationItems({ calls: [{ callId: label, name: 'get-full-file', arguments: '{"path":"a.md"}' }], outputs: ['result ' + label] }),
      ];
      for (const item of items) append('item/output', { tool: true, item });
    }
    const text = 'answer ' + label;
    append('item/output', { item: native.assistantMessage(text) });
    append('turn/finished', { turnId: label, state: 'complete', text });
  }
  // 1.1.0 fallback bracket, with a hand-counted inclusive end.
  function checkpoint(to, summary) {
    const range = { from: 0, to };
    const fields = { range, mode: 'fallback', trigger: 'manual', provider: config.baseUrl, model: config.model,
      estimatedBefore: 1000, shadowedIds: Array.from({ length: to + 1 }, (_, i) => 'item-' + i) };
    append('compaction/start', { ...fields, startedAt: at });
    append('compaction/checkpoint', { ...fields, kind: 'checkpoint', estimatedAfter: 100, usage: null,
      providerOutput: null, checkpoint: { framed: frameSummary(summary) } });
    append('compaction/end', { range, mode: 'fallback', ok: true, estimatedBefore: 1000, estimatedAfter: 100 });
  }
  const network = {
    async request({ url, body }) {
      assert.match(url, /\/responses\/compact$/);
      requests.push(JSON.parse(body));
      return { status: 200, json: { output: [{ type: 'compaction', encrypted_content: 'replacement' }] } };
    },
    async fetch(url, { body }) {
      requests.push(JSON.parse(body));
      const response = { id: 'resp', output: [native.assistantMessage('ok')] };
      const wire = protocol === 'responses'
        ? 'event: response.output_text.delta\ndata: {"delta":"ok"}\n\nevent: response.completed\ndata: ' + JSON.stringify({ response }) + '\n\n'
        : 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return { ok: true, status: 200, headers: { get: () => null },
        body: (async function* () { yield new TextEncoder().encode(wire); })() };
    },
  };
  const runtime = createConversation({
    sessionStore, getSettings: () => ({ quickAsk: initial }),
    tracker: { acceptTurn() {}, rejectTurn() {}, allowlist: () => [], trackedFiles: () => [] },
    environment: { network, secrets: { resolve: () => 'test' }, scheduler: {
      now: () => 0, delay: (ms, fn) => setTimeout(fn, ms), cancelDelay: clearTimeout, frame: fn => setTimeout(fn, 0), cancelFrame: clearTimeout,
    } },
    onSessionChange(_, event) { if (event.kind === 'compaction' && event.status === 'committed') dividers.push(event.items); },
  });
  async function nextRequest() {
    assert.equal((await runtime.send(id, 'next')).status, 'complete');
    return requests.at(-1).input.filter(item => item.role !== 'system');
  }
  return { runtime, turn, switchTo, checkpoint, records, dividers, nextRequest, requests };
}

test('1.1.0 ends absorb adjacent omissions but count items appended after the switch', () => {
  const items = ['reasoning', 'message', 'compaction', 'configuration_update', 'web_search_call', 'message', 'reasoning']
    .map(type => ({ type }));
  const coordinates = compactionCoordinates(items, 5);
  assert.deepEqual(items.map((_, index) => coordinates.toStored(index)), [-1, 0, 0, 0, 0, 1, 2]);
  assert.deepEqual([-1, 0, 1, 2].map(end => coordinates.toFull(end)), [0, 4, 5, 6]);
  assert.equal(compactionCoordinates(items, 0).toStored(3), 3);
});

test('upgrade: a 1.1.0 switch and checkpoint never replay an orphaned tool result', async () => {
  const h = fixture();
  h.turn('shadowed', { tools: true });
  h.turn('recent', { tools: true });
  h.switchTo('two');
  // Q, call, result, A. A raw slice at 4 would start with the result.
  h.checkpoint(3, 'first summary');
  await h.runtime.load(id);
  const input = await h.nextRequest();
  assert.equal(messageText(input[0]), frameSummary('first summary'));
  assert.doesNotMatch(JSON.stringify(input), /shadowed/);
  assert.deepEqual(input.filter(item => item.call_id).map(item => [item.type, item.call_id]),
    [['function_call', 'recent'], ['function_call_output', 'recent']]);
  assert.equal(messageText(input[4]), 'answer recent');
});

test('upgrade: two switches and two checkpoints skip a gap at the cut and preserve later reasoning', async () => {
  const h = fixture();
  h.turn('first', { tools: true });
  h.turn('middle', { tools: true });
  h.switchTo('two');
  h.checkpoint(3, 'superseded');
  h.turn('third', { tools: true });
  h.switchTo('one');
  h.turn('latest', { tools: true });
  // Two four-item turns and the third question. Its removed reasoning
  // and web search immediately follow the cut in the full array.
  h.checkpoint(8, 'final summary');
  const { state } = await h.runtime.load(id);
  assert.equal(state.items.length, 24);
  assert.deepEqual(state.compactedItems, state.items.slice(15));
  const input = await h.nextRequest();
  assert.equal(messageText(input[0]), frameSummary('final summary'));
  assert.doesNotMatch(JSON.stringify(input), /superseded|first|middle|rs_third|ws_third/);
  assert.deepEqual(input.filter(item => item.call_id).map(item => item.call_id), ['third', 'third', 'latest', 'latest']);
  assert.deepEqual(input.filter(item => item.id).map(item => item.id), ['rs_latest', 'ws_latest']);
});

test('write: compact in 1.1.0 coordinates and send identical live and replayed requests', async () => {
  const h = fixture();
  h.turn('image', { question: '' });
  h.turn('old', { tools: true });
  h.switchTo('two');
  h.turn('second', { tools: true });
  h.switchTo('two'); // A same-connection edit leaves these six items alone.
  h.turn('recent', { tools: true });
  const { state } = await h.runtime.load(id);
  assert.equal((await h.runtime.compactNow(id)).status, 'committed');
  // Image-only input is absent. One answer + four portable + six native.
  const bracket = h.records.slice(-3);
  for (const record of bracket) assert.deepEqual(record.payload.range, { from: 0, to: 10 });
  const ids = Array.from({ length: 11 }, (_, i) => 'item-' + i);
  for (const record of bracket.slice(0, 2)) assert.deepEqual(record.payload.shadowedIds, ids);
  assert.deepEqual(h.dividers, [11]);
  assert.equal(conversationFromRecords(h.records).find(item => item.kind === 'compaction').items, 11);
  assert.deepEqual(state.compactedItems, state.items.slice(13));
  assert.equal(h.requests[0].input.length, 11);
  const saved = h.records.length;
  const live = await h.nextRequest();
  h.records.length = saved;
  h.runtime.forget(id);
  await h.runtime.load(id);
  assert.deepEqual(await h.nextRequest(), live);
  assert.doesNotMatch(JSON.stringify(live), /old|second/);
  assert.equal(messageText(live[1]), 'recent');
});

test('write: a cut before omitted items starts the live and replayed tail at the same tool call', async () => {
  const h = fixture('responses', 24000);
  // Only the first question exceeds the tail budget. Returning to its
  // connection makes any leaked reasoning visible in the outgoing request.
  h.turn('split', { question: 'older question '.repeat(4000), tools: true });
  h.switchTo('two');
  h.switchTo('one');
  h.turn('recent');
  const { state } = await h.runtime.load(id);
  const result = await h.runtime.compactNow(id);
  assert.equal(result.status, 'committed');
  assert.equal(result.checkpoint.range.to, 0);
  const tail = state.items.slice(3);
  assert.deepEqual(state.compactedItems, tail);
  assert.deepEqual((await h.runtime.load(id)).state.compactedItems, tail);
  assert.deepEqual((await h.nextRequest()).slice(1, 1 + tail.length), tail);
});

test('write: a usable earlier summary is rebased when another switch shrinks its covered prefix', async () => {
  const h = fixture();
  h.turn('old', { tools: true });
  h.turn('recent');
  h.checkpoint(5, 'long summary '.repeat(100));
  h.switchTo('two');
  const { state } = await h.runtime.load(id);
  const result = await h.runtime.compactSession(state, { fallbackOnly: true });
  assert.equal(result.status, 'committed');
  assert.equal(result.checkpoint.range.to, 3);
  assert.deepEqual(state.compactedItems.map(messageText), ['recent', 'answer recent']);
  assert.deepEqual((await h.runtime.load(id)).state.compactedItems.map(messageText), ['recent', 'answer recent']);
});

for (const protocol of ['responses', 'chat-completions']) {
  const label = protocol === 'responses' ? 'unswitched Responses' : 'switched Chat Completions';
  test(label + ' retains the original offsets', async () => {
    const h = fixture(protocol);
    h.turn('old', { question: 'older '.repeat(200), tools: protocol === 'responses' });
    if (protocol === 'chat-completions') h.switchTo('two');
    h.turn('recent');
    await h.runtime.load(id);
    const result = await h.runtime.compactNow(id);
    assert.equal(result.status, 'committed');
    assert.equal(result.checkpoint.range.to, protocol === 'responses' ? 5 : 1);
    const { state } = await h.runtime.load(id);
    assert.deepEqual(state.compactedItems.map(messageText), ['recent', 'answer recent']);
  });
}
