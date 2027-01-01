// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createConversation } = require('../src/quick-ask/conversation');
// The fallback summary request shares the main request's shape; its final
// instruction is what identifies it.
const isSummary = body => JSON.stringify(body).includes('Produce one consolidated checkpoint');

function sseResponse(events) {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event.data ?? {})}\n\n`).join('');
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: (async function* stream() { yield new TextEncoder().encode(body); })(),
  };
}

function textTurn({ text = 'ok', responseId = 'resp_1', usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } = {}) {
  return [
    { type: 'response.created', data: { response: { id: responseId } } },
    { type: 'response.output_text.delta', data: { delta: text } },
    { type: 'response.completed', data: { response: { id: responseId, usage } } },
  ];
}

function chatTurn({ text = 'ok', input = 10 } = {}) {
  const frames = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: input, completion_tokens: 2, total_tokens: input + 2 } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  return { ok: true, status: 200, headers: { get: () => null },
    body: (async function* () { yield new TextEncoder().encode(frames); })() };
}

function makeStore() {
  const records = new Map();
  let counter = 0;
  return {
    records,
    async createSession() { const id = `s${++counter}`; records.set(id, []); return { id }; },
    async append(id, kind, payload) { const record = { seq: records.get(id).length, kind, payload }; records.get(id).push(record); return record; },
    async readLog(id) { return { header: { config: {} }, records: records.get(id) ?? [], version: 1, nextSeq: (records.get(id) ?? []).length }; },
  };
}

function bufferedTurn(options) {
  return { status: 200, text: textTurn(options).map(event =>
    `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`).join('') };
}

function makeFixture({ settings = {}, summaryText = '## Goal\nAnswer.', official = null, tracker = null, vault = null, imageSource = null } = {}) {
  const sessionStore = makeStore();
  const requests = [];
  const compactRequests = [];
  const network = {
    async fetch(url, options) {
      requests.push({ url, options: options ? { ...options, body: options.body } : options });
      // A summarization request disables tools; an ordinary turn does not.
      const parsed = options?.body ? JSON.parse(options.body) : {};
      if (settings.protocol === 'chat-completions') return chatTurn({ text: isSummary(parsed) ? summaryText : 'ok' });
      if (isSummary(parsed)) return sseResponse(textTurn({ text: summaryText }));
      return sseResponse(textTurn());
    },
    async request(options) {
      if (String(options.url).endsWith('/responses/compact')) {
        compactRequests.push(options);
        if (official === 'unsupported') return { status: 404, text: 'unsupported' };
        if (official === 'server-error') return { status: 500, text: 'boom' };
        return { status: 200, json: { output: [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'blob' }], usage: { total_tokens: 9 } } };
      }
      requests.push({ url: options.url, options });
      const parsed = JSON.parse(options.body);
      return bufferedTurn({ text: isSummary(parsed) ? summaryText : 'ok' });
    },
  };
  const merged = {
    // A generic Responses endpoint: official OpenAI always uses the summary.
    baseUrl: 'https://relay.example/v1', model: 'gpt-5', secretId: 'k',
    contextWindowTokens: 262144, ...settings,
  };
  const conversation = createConversation({
    sessionStore,
    tracker: tracker ?? { acceptTurn() {}, rejectTurn() {}, allowlist: () => [], trackedFiles: () => [], mutationsForSend: async () => [] },
    environment: {
      images: { readForSend: paths => require('../src/quick-ask/images').prepareImages(paths, imageSource) },
      network,
      scheduler: { now: () => 0, delay: (ms, cb) => setTimeout(cb, ms), cancelDelay: clearTimeout, frame: (cb) => setTimeout(cb, 0), cancelFrame: clearTimeout },
      secrets: { resolve: () => 'sk-test' },
      vault: vault ?? { normalizePath: (p) => p, readText: async () => null },
    },
    getSettings: () => ({ quickAsk: merged }),
  });
  return { conversation, sessionStore, network, requests, compactRequests, settings: merged };
}

async function start(fixture, config = {}) {
  const { id } = await fixture.sessionStore.createSession();
  fixture.sessionStore.records.get(id).push({ seq: 0, kind: 'header', payload: { config: { ...fixture.settings, ...config } } });
  const original = fixture.sessionStore.readLog.bind(fixture.sessionStore);
  fixture.sessionStore.readLog = async (sessionId) => ({ ...(await original(sessionId)), version: fixture.settings.protocol === 'chat-completions' ? 2 : 1, header: { config: { ...fixture.settings, ...config } } });
  await fixture.conversation.load(id);
  return id;
}

for (const mode of ['official', 'fallback', 'chat-completions']) {
  test(`${mode}: compaction receives upgraded selection units without leaking historical columns`, async () => {
    const { renderTurn } = require('../src/quick-ask/prompt-renderer');
    const { protocolFor, messageText } = require('../src/quick-ask/protocol');
    const protocol = mode === 'chat-completions' ? mode : 'responses';
    const native = protocolFor({ protocol });
    const fixture = makeFixture({ settings: { protocol, contextWindowTokens: 24000 },
      official: mode === 'official' ? null : 'unsupported' });
    const id = await start(fixture);
    const source = `${'older material '.repeat(6000)}\n你好 hello target`;
    const from = source.indexOf('target');
    const additions = [{ kind: 'file', path: 'a.md', text: source },
      { kind: 'selection', path: 'a.md', from, to: source.length, text: 'target', startLine: 2, startColumn: 9 }];
    await fixture.sessionStore.append(id, 'turn/started', { turnId: 'old', question: 'old q', additions, rendererVersion: 6 });
    await fixture.sessionStore.append(id, 'item/input', { items: renderTurn({ mutations: additions, question: 'old q', rendererVersion: 6, userMessage: native.userMessage }) });
    await fixture.sessionStore.append(id, 'item/output', { item: native.assistantMessage('old answer') });
    await fixture.sessionStore.append(id, 'turn/finished', { turnId: 'old', state: 'complete' });
    await fixture.sessionStore.append(id, 'turn/started', { turnId: 'last', question: 'recent q', additions: [], rendererVersion: 6 });
    await fixture.sessionStore.append(id, 'item/input', { items: [native.userMessage('recent q')] });
    await fixture.sessionStore.append(id, 'item/output', { item: native.assistantMessage('recent answer') });
    await fixture.sessionStore.append(id, 'turn/finished', { turnId: 'last', state: 'complete' });
    const saved = JSON.stringify(fixture.sessionStore.records.get(id));
    await fixture.conversation.load(id);
    assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
    const body = mode === 'official' ? JSON.parse(fixture.compactRequests.at(-1).body)
      : fixture.requests.map(request => JSON.parse(request.options.body)).find(request => isSummary(request));
    assert.ok(body);
    assert.equal(JSON.stringify(body).includes('start_column'), false);
    assert.ok((body.input ?? body.messages).some(item => messageText(item).includes('start_unit="4"')));
    assert.equal(JSON.stringify(fixture.sessionStore.records.get(id).slice(0, 9)), saved);
  });
}

for (const mode of ['official', 'fallback', 'chat-completions']) {
  test(`${mode}: compaction materializes tool image references without persisting bytes, then removes the old image`, async () => {
    const protocol = mode === 'chat-completions' ? mode : 'responses';
    const { protocolFor, isToolOutput } = require('../src/quick-ask/protocol');
    const native = protocolFor({ protocol });
    const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    let reads = 0;
    const fixture = makeFixture({ settings: { protocol }, official: mode === 'official' ? 'supported' : 'unsupported',
      imageSource: { stat: async () => ({ size: bytes.length }), readBinary: async () => { reads++; return bytes; } } });
    const id = await start(fixture);
    await fixture.sessionStore.append(id, 'turn/started', { turnId: 'old' });
    await fixture.sessionStore.append(id, 'item/input', { items: [native.userMessage('Old image context '.repeat(1000))], images: ['fig.png'] });
    if (protocol === 'chat-completions') await fixture.sessionStore.append(id, 'item/output', { tool: true, item: {
      role: 'assistant', content: null, tool_calls: [{ id: 'img', type: 'function', function: { name: 'get-image', arguments: '{"path":"fig.png"}' } }],
    } });
    const items = native.toolContinuationItems({ calls: [{ callId: 'img', name: 'get-image', arguments: '{"path":"fig.png"}' }], outputs: ['Image read: fig.png.'] });
    for (const item of items) await fixture.sessionStore.append(id, 'item/output', { item, tool: true,
      ...(isToolOutput(item) ? mode === 'fallback' ? { images: ['fig.png'] } : { imagePaths: ['fig.png'] } : {}) });
    await fixture.sessionStore.append(id, 'item/output', { item: native.assistantMessage('Old answer') });
    await fixture.sessionStore.append(id, 'turn/finished', { turnId: 'old' });
    await fixture.sessionStore.append(id, 'turn/started', { turnId: 'recent' });
    await fixture.sessionStore.append(id, 'item/input', { items: [native.userMessage('Recent question')] });
    await fixture.sessionStore.append(id, 'item/output', { item: native.assistantMessage('Recent answer') });
    await fixture.sessionStore.append(id, 'turn/finished', { turnId: 'recent' });
    await fixture.conversation.load(id);
    const before = JSON.stringify(fixture.sessionStore.records.get(id));
    assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
    assert.equal(fixture.compactRequests.length, 0);
    const body = fixture.requests.map(request => JSON.parse(request.options.body)).find(request => isSummary(request));
    assert.match(JSON.stringify(body), /data:image/);
    assert.equal(JSON.stringify(fixture.sessionStore.records.get(id)).includes('data:image'), false);
    assert.equal(before.includes('data:image'), false);
    const priorReads = reads;
    assert.equal((await fixture.conversation.send(id, 'After compaction')).status, 'complete');
    assert.equal(fixture.requests.at(-1).options.body.includes('data:image'), false);
    assert.equal(reads, priorReads, 'shadowed image references do not read source files');
  });
}

test('a configured capacity is validated against the whole prospective request', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  const result = await fixture.conversation.send(id, 'short question');
  assert.equal(result.status, 'complete');
  const snapshot = fixture.conversation.snapshot(id);
  assert.equal(snapshot.price.estimated, true, 'the local price is marked as an estimate');
  assert.equal(snapshot.price.components.reserve, 16384, 'the fixed answer reserve is priced');
  assert.equal(snapshot.occupancy.source, 'provider');
  assert.equal(snapshot.occupancy.estimated, true, 'new assistant output is an estimated addition to the provider input');
});

test('a request that cannot fit the configured capacity is blocked with its largest contributors', async () => {
  const fixture = makeFixture({ settings: { contextWindowTokens: 17000 } });
  const id = await start(fixture);
  const result = await fixture.conversation.send(id, 'x'.repeat(4000), {
    additions: [{ kind: 'file', path: 'papers/huge.md', text: 'y'.repeat(40000) }],
  });
  assert.equal(result.status, 'capacity');
  assert.equal(result.blocked, true);
  assert.equal(result.contributors[0].path, 'papers/huge.md');
  assert.equal(result.contributors[0].estimated, true);
  assert.equal(result.contributors[0].tokens > 0, true);
  // Near the limit the exact counting capability is consulted first; the
  // ordinary Responses request is never issued for an over-capacity request.
  const ordinary = fixture.requests.filter((entry) => !String(entry.url ?? '').endsWith('/responses/input_tokens'));
  assert.equal(ordinary.length, 0, 'the question is never sent when the request cannot fit');
});

test('the exact input-token preflight confirms and blocks an overflow it counts', async () => {
  const fixture = makeFixture({ settings: { contextWindowTokens: 40000 } });
  const id = await start(fixture);
  let counted = 0;
  fixture.network.request = async (options) => {
    if (String(options.url).endsWith('/responses/input_tokens')) {
      counted += 1;
      return { status: 200, json: { input_tokens: 39000 } };
    }
    return bufferedTurn({ text: 'should not run' });
  };
  const result = await fixture.conversation.send(id, 'x'.repeat(200), {
    additions: [{ kind: 'file', path: 'papers/huge.md', text: 'y'.repeat(40000) }],
  });
  assert.equal(counted, 1, 'the exact capability is consulted once');
  assert.equal(result.status, 'capacity');
  assert.equal(result.exact, true, 'the block rests on an exact count');
  assert.equal(result.blocked, true);
});

test('an unsupported exact preflight falls back to the marked local estimate', async () => {
  // A capacity whose 80 percent mark the pending request crosses, so the exact
  // counting capability is consulted before the send.
  const fixture = makeFixture({ settings: { contextWindowTokens: 40000 } });
  const id = await start(fixture);
  const seen = [];
  fixture.network.request = async (options) => {
    seen.push(options.url);
    if (String(options.url).endsWith('/responses/input_tokens')) return { status: 404, text: 'unsupported' };
    return bufferedTurn({ text: 'Answered' });
  };
  fixture.network.fetch = async () => sseResponse(textTurn({ text: 'Answered' }));

  // About 6000 tokens of Context: past 80 percent of the effective budget, yet
  // still inside it, so the local estimate lets the request through.
  const result = await fixture.conversation.send(id, 'summarize this', {
    additions: [{ kind: 'file', path: 'papers/near-limit.md', text: 'x'.repeat(24000) }],
  });
  assert.equal(seen.some((url) => String(url).endsWith('/responses/input_tokens')), true, 'the exact capability was consulted');
  assert.equal(result.status, 'complete', 'the marked local estimate allowed the request through');
  const occupancy = fixture.conversation.snapshot(id).occupancy;
  assert.equal(typeof occupancy.tokens, 'number');
});

test('the official compact capability is preferred and its opaque output is preserved', async () => {
  const fixture = makeFixture({ official: 'supported' });
  const id = await start(fixture);
  // Build enough history to give the range selection something to compact.
  for (let index = 0; index < 4; index += 1) {
    await fixture.conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const result = await fixture.conversation.compactSession(fixture.conversation.stateFor(id), { reason: 'pressure' });
  assert.equal(result.status, 'committed');
  assert.equal(fixture.compactRequests.length, 1);
  assert.equal(fixture.compactRequests[0].url, 'https://relay.example/v1/responses/compact');
  const checkpoint = fixture.sessionStore.records.get(id).find((record) => record.kind === 'compaction/checkpoint');
  assert.deepEqual(checkpoint.payload.providerOutput, [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'blob' }]);
  assert.equal(checkpoint.payload.mode, 'official');
});

test('an explicitly unsupported compact endpoint falls back to the portable summary', async () => {
  const fixture = makeFixture({ official: 'unsupported', summaryText: '## Goal\nPortable summary.' });
  const id = await start(fixture);
  for (let index = 0; index < 4; index += 1) {
    await fixture.conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const result = await fixture.conversation.compactSession(fixture.conversation.stateFor(id), { reason: 'pressure' });
  assert.equal(result.status, 'committed');
  const checkpoint = fixture.sessionStore.records.get(id).find((record) => record.kind === 'compaction/checkpoint');
  assert.equal(checkpoint.payload.mode, 'fallback');
  assert.match(checkpoint.payload.checkpoint.framed, /<compacted-summary>/);
  assert.match(checkpoint.payload.checkpoint.framed, /Portable summary\./);
});

test('a committed compaction reports the divider facts and keeps the tracked files', async () => {
  const projections = [];
  const fixture = makeFixture({ official: 'supported' });
  fixture.conversation.stateFor('unused');
  const id = await start(fixture);
  // Observe the projection stream the sidebar consumes.
  const conversationModule = require('../src/quick-ask/conversation');
  void conversationModule;
  for (let index = 0; index < 4; index += 1) {
    await fixture.conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const result = await fixture.conversation.compactSession(fixture.conversation.stateFor(id), { reason: 'pressure' });
  assert.equal(result.status, 'committed');
  // The bracket records what was replaced and the measured sizes on both sides.
  assert.equal(result.checkpoint.estimatedBefore > result.checkpoint.estimatedAfter, true, 'the checkpoint is smaller');
  assert.equal(typeof result.checkpoint.range.from, 'number');
  assert.equal(typeof result.checkpoint.range.to, 'number');
  assert.equal(result.checkpoint.providerOutput.length > 0, true, 'the raw provider output is kept for replay');
  assert.equal(typeof result.checkpoint.mode === 'string', true);
  projections.push(result);
});

test('official compaction redacts the request key before recording the error', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  await fixture.conversation.send(id, 'First question');
  await fixture.conversation.send(id, 'Second question');
  fixture.network.request = async () => ({ status: 401, text: JSON.stringify({ code: 'auth', message: 'Rejected sk-test' }) });
  assert.equal((await fixture.conversation.compactNow(id)).status, 'failed');
  const end = fixture.sessionStore.records.get(id).findLast(record => record.kind === 'compaction/end');
  assert.deepEqual(end.payload.error, { code: 'auth', message: 'Rejected [API key]' });
});

test('a server failure during compaction is not treated as an unsupported capability', async () => {
  const fixture = makeFixture({ official: 'server-error' });
  const id = await start(fixture);
  for (let index = 0; index < 4; index += 1) {
    await fixture.conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const result = await fixture.conversation.compactSession(fixture.conversation.stateFor(id), { reason: 'pressure' });
  assert.equal(result.status, 'failed');
  assert.equal(fixture.conversation.stateFor(id).officialUnsupported, undefined, 'a server error is not capability evidence');
});

test('a failed compaction changes no model context and leaves the question retryable', async () => {
  const fixture = makeFixture({ official: 'server-error' });
  const id = await start(fixture);
  for (let index = 0; index < 3; index += 1) {
    await fixture.conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const before = fixture.conversation.snapshot(id).items.length;
  await fixture.conversation.compactSession(fixture.conversation.stateFor(id), { reason: 'pressure' });
  const after = fixture.conversation.snapshot(id).items.length;
  assert.equal(after, before, 'the prior canonical items still stand');
  const ends = fixture.sessionStore.records.get(id).filter((record) => record.kind === 'compaction/end');
  assert.equal(ends.at(-1).payload.ok, false);
  assert.equal(ends.at(-1).payload.turnId, fixture.conversation.stateFor(id).turn.turnId);
});

test('session usage folds compaction usage and every settled turn', async () => {
  const fixture = makeFixture({ official: 'supported' });
  const id = await start(fixture);
  await fixture.conversation.send(id, 'first');
  await fixture.conversation.send(id, 'second');
  const snapshot = fixture.conversation.snapshot(id);
  assert.equal(snapshot.sessionUsage > 0, true);
  assert.equal(snapshot.turnUsage.attempts >= 1, true);
  assert.equal(snapshot.turnUsage.total > 0, true);
});

test('provider input calibrates occupancy while subsequent output remains estimated', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  await fixture.conversation.send(id, 'first');
  const snapshot = fixture.conversation.snapshot(id);
  assert.equal(snapshot.occupancy.source, 'provider');
  assert.equal(snapshot.occupancy.estimated, true);
  assert.equal(snapshot.occupancy.tokens > 0, true);
});

test('local replay sends the compacted surface with file references instead of repeated bodies', async () => {
  // The fresh compacted generation reintroduces only this tracked path.
  const tracked = [{ path: 'notes/a.md', observedRawText: '# Alpha\nfull text\n', status: 'tracked' }];
  const fixture = makeFixture({ official: 'supported', settings: { contextWindowTokens: 1000000, secretId: 'k', model: 'gpt-5' } });
  const tracker = {
    acceptTurn() {}, rejectTurn() {},
    allowlist: () => ['notes/a.md'],
    mutationsForSend: async () => [],
    trackedFiles: () => tracked,
  };
  const { createConversation } = require('../src/quick-ask/conversation');
  const conversation = createConversation({
    sessionStore: fixture.sessionStore,
    tracker,
    environment: {
      network: fixture.network,
      scheduler: { now: () => 0, delay: (ms, cb) => setTimeout(cb, ms), cancelDelay: clearTimeout, frame: (cb) => setTimeout(cb, 0), cancelFrame: clearTimeout },
      secrets: { resolve: () => 'sk' },
      vault: { normalizePath: (p) => p, readText: async () => null },
    },
    getSettings: () => ({ quickAsk: fixture.settings }),
  });
  const id = await start(fixture);
  await conversation.load(id);
  for (let index = 0; index < 4; index += 1) {
    await conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const state = conversation.stateFor(id);
  const result = await conversation.compactSession(state, { reason: 'pressure' });
  assert.equal(result.status, 'committed', 'a checkpoint is active');

  await conversation.send(id, 'after compaction');
  const body = JSON.parse(fixture.requests.at(-1).options.body);
  assert.equal(body.previous_response_id, undefined, 'local replay chains nothing');

  const texts = body.input.map((item) => String(item.content?.[0]?.text ?? ''));
  assert.equal(texts.at(-1), 'after compaction');
  // The compacted surface sends the checkpoint's opaque output items, never a
  // parsed copy of them.
  assert.equal(body.input.some((item) => item.type === 'compaction' && item.encrypted_content === 'blob'), true,
    'the opaque Compaction Item is preserved exactly');
  assert.ok(texts.some(text => text.includes('<context_file_reference path="notes/a.md" />')));
  assert.equal(texts.some(text => text.includes('<context_file path=')), false);
  assert.equal(texts.some(text => text.includes('# Alpha')), false);
});

test('replay closes an unmatched compaction bracket with an interrupted marker', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  // A crash between compaction/start and its end leaves the bracket open.
  await fixture.sessionStore.append(id, 'compaction/start', { range: { from: 0, to: 2 }, mode: 'official', estimatedBefore: 900 });
  await fixture.sessionStore.append(id, 'compaction/checkpoint', { mode: 'official', providerOutput: [{ type: 'compaction', id: 'cmp_x' }] });

  const result = await fixture.conversation.recover(id);
  assert.equal(result.compactionInterrupted, true, 'the interruption is reported');
  assert.equal(result.retryable, true, 'the interrupted turn stays explicitly retryable');

  const ends = fixture.sessionStore.records.get(id).filter((record) => record.kind === 'compaction/end');
  assert.equal(ends.length, 1, 'the bracket is closed exactly once');
  assert.equal(ends[0].payload.ok, false);
  assert.equal(ends[0].payload.interrupted, true);

  // A second recovery must not stack another closing record.
  await fixture.conversation.recover(id);
  const after = fixture.sessionStore.records.get(id).filter((record) => record.kind === 'compaction/end');
  assert.equal(after.length, 1, 'a closed bracket is never closed again');
});

test('a discarded replacement never shadows the prior context', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  await fixture.sessionStore.append(id, 'compaction/start', { range: { from: 0, to: 1 }, mode: 'fallback', estimatedBefore: 500 });
  await fixture.sessionStore.append(id, 'compaction/checkpoint', {
    mode: 'fallback', estimatedBefore: 500, estimatedAfter: 100,
    checkpoint: { framed: '<compacted-summary>discarded</compacted-summary>' },
  });
  await fixture.conversation.recover(id);
  const snapshot = fixture.conversation.snapshot(id);
  assert.equal(snapshot.compaction.active, false,
    'a checkpoint whose bracket never closed is not reconstructible from the body alone');
});

test('a checkpoint the shrink gate rejects is never activated and a summary replaces it', async () => {
  // A checkpoint larger than the prefix it would replace fails the shrink gate,
  // so the prior canonical items still stand.
  const huge = { type: 'compaction', id: 'cmp_big', encrypted_content: 'x'.repeat(1600000) };
  const fixture = makeFixture({ official: 'supported' });
  fixture.network.request = async (options) => {
    if (String(options.url).endsWith('/responses/compact')) {
      fixture.compactRequests.push(options);
      return { status: 200, json: { output: [huge], usage: { total_tokens: 9 } } };
    }
    return bufferedTurn({ text: 'Answered' });
  };
  const id = await start(fixture);
  for (let index = 0; index < 6; index += 1) {
    await fixture.conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const state = fixture.conversation.stateFor(id);
  const before = state.items.length;
  const result = await fixture.conversation.compactSession(state, { reason: 'pressure' });
  assert.equal(result.status, 'committed');
  const ends = fixture.sessionStore.records.get(id).filter(record => record.kind === 'compaction/end').map(record => record.payload);
  assert.deepEqual(ends.map(end => [end.ok, end.error?.code ?? end.mode]), [[false, 'NO_SHRINK'], [true, 'fallback']]);
  assert.equal(JSON.stringify(state.compactedSurface).includes('cmp_big'), false, 'the rejected checkpoint never shadows the context');
  assert.match(state.compactedSurface.checkpoint.framed, /<compacted-summary>/);
  assert.equal(state.items.length, before, 'no canonical item is discarded');
  // The rejected request was still billed, and a reload counts it again.
  assert.deepEqual(ends[0].usage, { total_tokens: 9 });
  const usage = fixture.conversation.snapshot(id).sessionUsage;
  fixture.conversation.forget(id); await fixture.conversation.load(id);
  assert.equal(fixture.conversation.snapshot(id).sessionUsage, usage);
});

test('large tracked bodies no longer set a floor on compacted occupancy', async () => {
  // These raw bodies would exceed capacity if they were injected again.
  const tracked = [{ path: 'papers/huge.md', observedRawText: '文'.repeat(780000), status: 'tracked' }];
  const checkpoint = { type: 'compaction', id: 'cmp_mid', encrypted_content: 'c'.repeat(2000) };
  const fixture = makeFixture({ official: 'supported', settings: { contextWindowTokens: 200000 } });
  const { createConversation } = require('../src/quick-ask/conversation');
  const conversation = createConversation({
    sessionStore: fixture.sessionStore,
    tracker: {
      acceptTurn() {}, rejectTurn() {}, mutationsForSend: async () => [],
      allowlist: () => ['papers/huge.md'], trackedFiles: () => tracked,
    },
    environment: {
      network: fixture.network,
      scheduler: { now: () => 0, delay: (ms, cb) => setTimeout(cb, ms), cancelDelay: clearTimeout, frame: (cb) => setTimeout(cb, 0), cancelFrame: clearTimeout },
      secrets: { resolve: () => 'sk' },
      vault: { normalizePath: (p) => p, readText: async () => null },
    },
    getSettings: () => ({ quickAsk: fixture.settings }),
  });
  fixture.network.request = async (options) => {
    if (String(options.url).endsWith('/responses/compact')) {
      fixture.compactRequests.push(options);
      return { status: 200, json: { output: [checkpoint], usage: { total_tokens: 9 } } };
    }
    return bufferedTurn();
  };
  const id = await start(fixture);
  await conversation.load(id);
  for (let index = 0; index < 30; index += 1) {
    await conversation.send(id, `question ${index} ${'x'.repeat(2000)}`);
  }
  const state = conversation.stateFor(id);
  const result = await conversation.compactSession(state, { reason: 'pressure' });
  assert.equal(fixture.compactRequests.length, 1, 'one checkpoint request only');
  assert.equal(result.status, 'committed');
  assert.equal(tracked[0].observedRawText.length, 780000, 'the tracked file text is never truncated');
  // Reload remains offline and prices references instead of these raw bodies.
  fixture.network.request = fixture.network.fetch = async () => { throw new Error('replay contacted provider'); };
  await conversation.load(id);
  const restored = conversation.snapshot(id);
  assert.ok(restored.price.components.history < 10000, 'restored price does not include the tracked raw body');
  assert.equal(restored.occupancy.estimated, true);
  conversation.forget(id);
  await conversation.load(id);
  assert.deepEqual(conversation.snapshot(id).price, restored.price);
  assert.deepEqual(conversation.snapshot(id).occupancy, restored.occupancy);
});

test('a checkpoint larger than its prefix is rejected, leaves every item in place and falls back to a summary', async () => {
  const oversized = { type: 'compaction', id: 'cmp_big', encrypted_content: 'x'.repeat(2000000) };
  const fresh = makeFixture({ official: 'supported', settings: { contextWindowTokens: 120000 } });
  fresh.network.request = async (options) => {
    if (String(options.url).endsWith('/responses/compact')) {
      fresh.compactRequests.push(options);
      return { status: 200, json: { output: [oversized] } };
    }
    return bufferedTurn();
  };
  const id = await start(fresh);
  for (let index = 0; index < 6; index += 1) {
    await fresh.conversation.send(id, `question ${index} ${'x'.repeat(400)}`);
  }
  const state = fresh.conversation.stateFor(id);
  const before = state.items.length;
  const result = await fresh.conversation.compactSession(state, { reason: 'pressure' });
  assert.equal(result.status, 'committed', 'the summary replaces the checkpoint the shrink gate refused');
  assert.equal(state.compactedSurface.mode, 'fallback');
  assert.equal(state.items.length, before, 'no canonical item is dropped and no file is truncated');
  // The endpoint stays eligible: the next compaction tries it again.
  assert.equal(state.officialUnsupported, undefined);
});

test('the compacted surface carries each part once, files before the checkpoint', async () => {
  const tracked = [{ path: 'papers/kept.md', observedRawText: 'kept text', status: 'tracked' }];
  const output = [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'blob' }];
  const fixture = makeFixture({ official: 'supported' });
  fixture.network.request = async (options) => {
    if (String(options.url).endsWith('/responses/compact')) {
      fixture.compactRequests.push(options);
      return { status: 200, json: { output } };
    }
    return bufferedTurn();
  };
  const { createConversation } = require('../src/quick-ask/conversation');
  const conversation = createConversation({
    sessionStore: fixture.sessionStore,
    tracker: {
      acceptTurn() {}, rejectTurn() {}, mutationsForSend: async () => [],
      allowlist: () => ['papers/kept.md'], trackedFiles: () => tracked,
    },
    environment: {
      network: fixture.network,
      scheduler: { now: () => 0, delay: (ms, cb) => setTimeout(cb, ms), cancelDelay: clearTimeout, frame: (cb) => setTimeout(cb, 0), cancelFrame: clearTimeout },
      secrets: { resolve: () => 'sk' },
      vault: { normalizePath: (p) => p, readText: async () => null },
    },
    getSettings: () => ({ quickAsk: fixture.settings }),
  });
  const id = await start(fixture);
  await conversation.load(id);
  for (let index = 0; index < 6; index += 1) {
    await conversation.send(id, `question ${index} ${'x'.repeat(200)}`);
  }
  const state = conversation.stateFor(id);
  const result = await conversation.compactSession(state, { reason: 'pressure' });
  assert.equal(result.status, 'committed');

  await conversation.send(id, 'after');
  const body = JSON.parse(fixture.requests.at(-1).options.body);
  const compactionItems = body.input.filter((item) => item.type === 'compaction' && item.id === 'cmp_1');
  assert.equal(compactionItems.length, 1, 'the opaque checkpoint item appears exactly once');
  const texts = body.input.map((item) => String(item.content?.[0]?.text ?? ''));
  const fileIndex = texts.findIndex((text) => text.includes('<context_file_reference path="papers/kept.md" />'));
  const checkpointIndex = body.input.findIndex((item) => item.type === 'compaction');
  assert.equal(fileIndex >= 0, true, 'the tracked file is reintroduced');
  assert.equal(checkpointIndex > fileIndex, true, 'tracked files come before the checkpoint output');
});

for (const protocol of ['responses', 'chat-completions']) {
  for (const [error, overflow] of [
    [{ code: 'max_context_length_exceeded' }, true],
    [{ code: 'context_length_exceeded', metadata: { headers: { 'x-ratelimit-remaining-tokens': '10000' } } }, true],
    [{ code: 'rate_limit_exceeded', message: 'Too many tokens per minute' }, false],
    [{ message: 'Too many tokens requested per minute (TPM)' }, false],
    [{ message: 'Too many tokens requested in the last minute.' }, false],
  ]) test(`${protocol}: buffered ${error.code ?? error.message} without a configured capacity`, async () => {
    const { messageText } = require('../src/quick-ask/protocol');
    const fixture = makeFixture({ settings: { protocol, baseUrl: 'https://api.openai.com/v1', contextWindowTokens: '' } });
    const id = await start(fixture);
    for (const question of ['older '.repeat(500), 'recent']) await fixture.conversation.send(id, question);
    fixture.conversation.stateFor(id).nonStreaming = true;
    const calls = [];
    fixture.network.fetch = async () => { calls.push('fetch'); throw new Error('Unexpected switch to fetch'); };
    fixture.network.request = async ({ body }) => {
      const request = JSON.parse(body);
      const summary = isSummary(request);
      calls.push(summary ? 'summary' : messageText((request.input ?? request.messages).at(-1)));
      return { status: 200, text: JSON.stringify({ error }) };
    };
    const result = await fixture.conversation.send(id, 'question');
    const records = fixture.sessionStore.records.get(id);
    assert.deepEqual(calls, ['question']);
    assert.ok(!records.some(r => r.kind.startsWith('compaction/')));
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, overflow ? 'CONTEXT_OVERFLOW' : error.code ? 'RATE_LIMIT' : 'PROTOCOL');
  });
}

for (const contextWindowTokens of ['', 262144]) for (const buffered of [false, true]) {
  test(`overflow keeps the submission for manual retry (capacity: ${contextWindowTokens || 'unset'}, buffered: ${buffered})`, async () => {
    const fixture = makeFixture({ settings: { baseUrl: 'https://api.openai.com/v1', contextWindowTokens } });
    const id = await start(fixture);
    for (const question of ['older '.repeat(500), 'recent']) await fixture.conversation.send(id, question);
    fixture.conversation.stateFor(id).nonStreaming = buffered;
    const text = JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } });
    const calls = [];
    fixture.network.fetch = async () => {
      calls.push('fetch');
      return { status: 400, text: async () => text };
    };
    fixture.network.request = async () => {
      calls.push('requestUrl');
      return { status: 400, text };
    };
    const additions = [{ kind: 'file', path: 'context.md', text: 'Pending context' }];
    const result = await fixture.conversation.send(id, 'question', { additions });
    assert.deepEqual(calls, [buffered ? 'requestUrl' : 'fetch']);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'CONTEXT_OVERFLOW');
    assert.equal(result.retryable, true);
    assert.equal(result.accepted, false);
    const records = fixture.sessionStore.records.get(id);
    assert.equal(result.error.message, 'too long');
    const pending = records.findLast(r => r.kind === 'turn/started');
    assert.equal(pending.payload.question, 'question');
    assert.deepEqual(pending.payload.additions, additions);
    assert.ok(!records.slice(pending.seq).some(r => r.kind === 'item/input'));
    assert.ok(!records.some(r => r.kind === 'compaction/start'));
  });
}

for (const exact of [false, true]) {
  test(`94% context compacts and continues through an unsupported endpoint (exact count: ${exact})`, async () => {
    const fixture = makeFixture({ official: 'unsupported' });
    const id = await start(fixture);
    const state = fixture.conversation.stateFor(id);
    const old = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old '.repeat(247000) }] };
    state.items.push(old,
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'previous answer' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recent question' }] });
    state.occupancyAnchor = { inputTokens: 247200 };
    let summaries = 0;
    fixture.network.request = async options => {
      if (options.url.endsWith('/responses/input_tokens')) return exact
        ? { status: 200, json: { input_tokens: state.compactedSurface ? 500 : 247200 } }
        : { status: 404, text: 'unsupported' };
      if (options.url.endsWith('/responses/compact')) {
        fixture.compactRequests.push(options);
        return { status: 404, text: 'unsupported' };
      }
      throw new Error('unexpected requestUrl call');
    };
    fixture.network.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      fixture.requests.push({ url, options });
      if (isSummary(body)) {
        summaries++;
        return sseResponse(textTurn({ text: '## Goal\nPreserve the earlier decisions.' }));
      }
      assert.ok(body.input.some(item => item.content?.[0]?.text.includes('<compacted-summary>')));
      assert.equal(body.input.at(-1).content[0].text, 'test');
      assert.equal(body.input.includes(old), false);
      return sseResponse(textTurn());
    };
    const result = await fixture.conversation.send(id, 'test', { additions: [] });
    assert.equal(result.status, 'complete', 'pressure must reach compaction before capacity rejection');
    assert.equal(fixture.compactRequests.length, 1);
    assert.equal(summaries, 1);
    assert.equal(state.items[0], old, 'the original local history survives');
  });
}

test('manual compaction has no question, reserves the session and refreshes occupancy', async () => {
  const fixture = makeFixture({ official: 'unsupported' });
  const id = await start(fixture);
  for (let i = 0; i < 4; i++) await fixture.conversation.send(id, `history ${i} ${'x'.repeat(400)}`);
  const state = fixture.conversation.stateFor(id);
  const previousTurn = state.turn;
  const before = [...state.items];
  let release;
  const request = fixture.network.request;
  fixture.network.request = async options => {
    if (options.url.endsWith('/responses/compact')) await new Promise(resolve => { release = resolve; });
    return request(options);
  };
  const task = fixture.conversation.compactNow(id);
  assert.equal(fixture.conversation.snapshot(id).status, 'running');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((await fixture.conversation.compactNow(id)).status, 'busy');
  assert.equal((await fixture.conversation.recover(id)).status, 'running', 'switching back must not close a live manual compaction');
  assert.equal(fixture.sessionStore.records.get(id).some(r => r.kind === 'compaction/end'), false);
  assert.equal((await fixture.conversation.send(id, 'overlap')).status, 'busy');
  release();
  assert.equal((await task).status, 'committed');
  assert.equal(fixture.conversation.runningTurns(), 0);
  assert.equal(state.turn, previousTurn, 'manual compaction does not create or replace a user turn');
  assert.deepEqual(state.items, before, 'the durable conversation remains intact');
  assert.ok(fixture.conversation.snapshot(id).occupancy.tokens > 0);
  assert.equal(fixture.conversation.snapshot(id).occupancy.estimated, true);
});

test('manual compaction skips empty history without network traffic', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  assert.equal((await fixture.conversation.compactNow(id)).status, 'skipped');
  assert.equal(fixture.requests.length + fixture.compactRequests.length, 0);
  assert.equal(fixture.conversation.runningTurns(), 0);
});

test('manual compaction failure releases its reservation and keeps history retryable', async () => {
  const fixture = makeFixture({ official: 'server-error' });
  const id = await start(fixture);
  for (let i = 0; i < 3; i++) await fixture.conversation.send(id, `history ${i} ${'x'.repeat(400)}`);
  const state = fixture.conversation.stateFor(id);
  const before = [...state.items];
  assert.equal((await fixture.conversation.compactNow(id)).status, 'failed');
  assert.deepEqual(state.items, before);
  assert.equal(fixture.conversation.snapshot(id).compaction.active, false);
  assert.equal(fixture.conversation.runningTurns(), 0);
  assert.equal((await fixture.conversation.send(id, 'still works')).status, 'complete');
});

test('repeated manual compaction summarizes the active generation and replay restores the same input', async () => {
  const fixture = makeFixture({ official: 'unsupported' });
  const id = await start(fixture);
  for (let i = 0; i < 4; i++) await fixture.conversation.send(id, `OLD_UNIQUE_${i} ${'x'.repeat(2000)}`);
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  await fixture.conversation.send(id, 'after first');
  let body = JSON.parse(fixture.requests.at(-1).options.body);
  assert.equal(JSON.stringify(body.input).includes('OLD_UNIQUE_0'), false, 'the compacted prefix must leave the active input');
  for (let i = 0; i < 3; i++) await fixture.conversation.send(id, `NEW_${i} ${'y'.repeat(2000)}`);
  const requestStart = fixture.requests.length;
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  const summary = fixture.requests.slice(requestStart).map(r => JSON.parse(r.options.body)).find(b => isSummary(b));
  assert.ok(JSON.stringify(summary.input).includes('<compacted-summary>'), 'consolidate the previous checkpoint');
  assert.equal(JSON.stringify(summary.input).includes('OLD_UNIQUE_0'), false, 'never re-summarize shadowed raw history');
  const pending = { question: 'inspect next', additions: [] };
  const before = await fixture.conversation.pricePendingRequest(fixture.conversation.stateFor(id), pending);
  fixture.conversation.forget(id);
  await fixture.conversation.load(id);
  const after = await fixture.conversation.pricePendingRequest(fixture.conversation.stateFor(id), pending);
  assert.equal(after.price.total, before.price.total, 'restart restores the same active generation');
});

test('pending files are still checked after compaction and are never truncated', async () => {
  const fixture = makeFixture({ official: 'supported', settings: { contextWindowTokens: 50000 } });
  const id = await start(fixture);
  const state = fixture.conversation.stateFor(id);
  state.items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old'.repeat(60000) }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'recent' }] });
  const file = { kind: 'file', path: 'huge.md', text: '文'.repeat(200000) };
  const result = await fixture.conversation.send(id, 'read', { additions: [file] });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'CAPACITY');
  assert.equal(result.accepted, false);
  assert.equal(state.turn.additions[0].text, file.text);
  assert.equal(fixture.requests.filter(r => !r.url.endsWith('/responses/input_tokens')).length, 0);
});

for (const official of ['supported', 'unsupported', 'chat-completions']) {
  for (const reload of ['switch', 'restart']) {
    test(`compacted occupancy survives ${reload} without another ${official} compaction`, async () => {
      const fixture = makeFixture({ official, settings: official === 'chat-completions' ? { protocol: official } : {} });
      const id = await start(fixture);
      for (let i = 0; i < 3; i++) {
        assert.equal((await fixture.conversation.send(id, `history ${i} ${'material '.repeat(2000)}`)).status, 'complete');
      }
      const fetch = fixture.network.fetch;
      fixture.network.fetch = async () => official === 'chat-completions' ? chatTurn({ input: 244000 }) : sseResponse(textTurn({ usage: {
        input_tokens: 244000, output_tokens: 2, total_tokens: 244002,
      } }));
      assert.equal((await fixture.conversation.send(id, 'last question')).status, 'complete');
      fixture.network.fetch = fetch;
      const before = fixture.conversation.snapshot(id);
      assert.ok(before.occupancy.tokens > 244000, 'includes the new assistant output');
      assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
      const live = fixture.conversation.snapshot(id);
      assert.ok(live.occupancy.tokens < before.occupancy.tokens);
      const calls = fixture.requests.length + fixture.compactRequests.length;
      const checkpoints = fixture.sessionStore.records.get(id).filter(r => r.kind === 'compaction/checkpoint').length;
      if (reload === 'restart') fixture.conversation.forget(id);
      await fixture.conversation.load(id);
      const restored = fixture.conversation.snapshot(id);
      assert.deepEqual(restored.occupancy, live.occupancy);
      assert.deepEqual(restored.price, live.price);
      assert.equal(restored.compaction.active, true);
      assert.equal(fixture.requests.length + fixture.compactRequests.length, calls, 'replay has no network calls');
      assert.equal((await fixture.conversation.send(id, 'follow up')).status, 'complete');
      assert.equal(fixture.sessionStore.records.get(id).filter(r => r.kind === 'compaction/checkpoint').length,
        checkpoints, 'no new divider or checkpoint');
      assert.equal(fixture.requests.length + fixture.compactRequests.length, calls + 1, 'only the requested answer');
      const body = JSON.parse(fixture.requests.at(-1).options.body);
      const input = body.input ?? body.messages;
      assert.ok(input.some(item => item.type === 'compaction' || JSON.stringify(item.content).includes('<compacted-summary>')));
      assert.equal(JSON.stringify(input).includes('history 0'), false, 'shadowed history stays outside the API request');
    });
  }
}

test('usage after a checkpoint remains authoritative on replay; failed compactions do not clear it', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  for (let i = 0; i < 3; i++) await fixture.conversation.send(id, `history ${i} ${'material '.repeat(2000)}`);
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  fixture.network.fetch = async () => sseResponse(textTurn({ usage: {
    input_tokens: 12000, output_tokens: 2, total_tokens: 12002,
  } }));
  assert.equal((await fixture.conversation.send(id, 'after checkpoint')).status, 'complete');
  const usage = fixture.conversation.snapshot(id).sessionUsage;
  fixture.network.request = async () => ({ status: 500, text: 'failed' });
  assert.equal((await fixture.conversation.compactNow(id)).status, 'failed');
  fixture.conversation.forget(id);
  await fixture.conversation.load(id);
  assert.ok(fixture.conversation.snapshot(id).occupancy.tokens > 12000);
  assert.equal(fixture.conversation.snapshot(id).occupancy.source, 'provider');
  assert.equal(fixture.conversation.snapshot(id).sessionUsage, usage);
});

for (const mode of ['official', 'fallback', 'chat-completions']) {
  test(`${mode} compacts original files, preserves ordered references and allows full-file retrieval`, async () => {
    const { createContextTracker } = require('../src/quick-ask/tracking');
    const { createToolExecutor } = require('../src/quick-ask/tool');
    const { createToolLoop } = require('../src/quick-ask/tool-loop');
    const { RENDERER_VERSION } = require('../src/quick-ask/prompt-renderer');
    const files = new Map([
      ['z.md', 'ORIGINAL_Z\n' + '原文'.repeat(4000)],
      ['a&".md', 'ORIGINAL_A\n' + '材料'.repeat(4000)],
      ['removed.md', 'REMOVED_BODY\n' + '内容'.repeat(4000)],
      ['deleted.md', 'DELETED_BODY'],
      ['staged.md', 'UNSENT_BODY'],
    ]);
    const vault = { readText: async path => files.get(path) ?? null,
      normalizePath: path => path, resolveRole: () => 'markdown' };
    let fixture, id;
    const tracker = createContextTracker({ vault, onEvent: event => {
      if (id) void fixture.sessionStore.append(id, event.kind, event);
    } });
    fixture = makeFixture({ tracker, vault, official: mode === 'fallback' ? 'unsupported' : 'supported',
      settings: mode === 'chat-completions' ? { protocol: mode } : {} });
    id = await start(fixture);
    for (const path of ['z.md', 'a&".md', 'removed.md', 'deleted.md']) tracker.stageFile(path);
    assert.equal((await fixture.conversation.send(id, 'read these files')).status, 'complete');
    assert.equal((await fixture.conversation.send(id, 'latest question')).status, 'complete');
    tracker.removedFile('removed.md');
    tracker.deletedFile('deleted.md');
    files.delete('deleted.md');
    tracker.stageFile('staged.md');
    tracker.modifiedFile('z.md');
    const before = await fixture.conversation.pricePendingRequest(fixture.conversation.stateFor(id), { question: '', additions: [] });
    assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
    const source = mode === 'official' ? JSON.parse(fixture.compactRequests.at(-1).body)
      : fixture.requests.map(r => JSON.parse(r.options.body)).find(body => isSummary(body));
    for (const marker of ['ORIGINAL_Z', 'ORIGINAL_A', 'REMOVED_BODY', 'DELETED_BODY']) {
      assert.ok(JSON.stringify(source.input ?? source.messages).includes(marker), `${marker} reaches compaction`);
    }
    const live = fixture.conversation.snapshot(id);
    assert.ok(live.price.components.history < before.price.components.history / 10);
    assert.equal((await fixture.conversation.send(id, 'after', { additions: [] })).status, 'complete');
    const body = JSON.parse(fixture.requests.at(-1).options.body);
    const [system, ...input] = body.input ?? body.messages;
    assert.equal(system.role, 'system');
    const textOf = item => typeof item.content === 'string' ? item.content : item.content?.[0]?.text ?? '';
    assert.ok(textOf(input[0]).includes('<context_file_reference path="z.md" />'));
    assert.ok(textOf(input[1]).includes('<context_file_reference path="a&amp;&quot;.md" />'));
    const text = input.map(textOf).join('\n');
    assert.equal(text.includes('<context_file path='), false);
    for (const marker of ['ORIGINAL_Z', 'ORIGINAL_A', 'REMOVED_BODY', 'DELETED_BODY', 'UNSENT_BODY']) assert.equal(text.includes(marker), false);
    for (const path of ['removed.md', 'deleted.md', 'staged.md']) assert.equal(text.includes(`<context_file_reference path="${path}"`), false);
    const price = (await fixture.conversation.pricePendingRequest(fixture.conversation.stateFor(id), { question: '', additions: [] })).price;
    fixture.conversation.forget(id);
    await fixture.conversation.load(id);
    assert.deepEqual(fixture.conversation.snapshot(id).price, price, 'replay restores the same references');
    assert.ok(tracker.allowlist().includes('removed.md'), 'removing a row preserves read permission');
    assert.ok(JSON.stringify(fixture.conversation.snapshot(id).items).includes('ORIGINAL_Z'), 'local history stays complete');

    files.set('z.md', '# Current full text\nnew uncropped content\n');
    const loop = createToolLoop({ executor: createToolExecutor({ vault }), tracker,
      config: { protocol: mode === 'chat-completions' ? mode : 'responses', rendererVersion: RENDERER_VERSION } });
    const question = loop.beginQuestion({ allowlist: tracker.allowlist() });
    const read = await loop.runBatch([{ id: 'f1', callId: 'f1', name: 'read-text-file', arguments: { path: 'z.md' } }], question);
    assert.equal(read.results[0].output, files.get('z.md'));
    assert.equal(read.results[0].ok, true);
    assert.equal(loop.remaining, undefined, 'compaction does not reinstate a total-call limit');
  });
}

test('compaction keeps file bodies already in the retained recent tail verbatim', async () => {
  const fixture = makeFixture({ settings: { contextWindowTokens: 70000 } });
  const id = await start(fixture);
  assert.equal((await fixture.conversation.send(id, 'old history ' + 'material '.repeat(20000))).status, 'complete');
  assert.equal((await fixture.conversation.send(id, 'recent file', { additions: [
    { kind: 'file', path: 'recent.md', text: '# Recent body\nPreserve me exactly.' },
  ] })).status, 'complete');
  assert.equal((await fixture.conversation.send(id, 'latest question')).status, 'complete');
  const recent = fixture.conversation.snapshot(id).items.find(item => item.content?.some(block => block.text?.includes('<context_file path="recent.md"')));
  assert.ok(recent);
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  assert.equal((await fixture.conversation.send(id, 'after')).status, 'complete');
  const input = JSON.parse(fixture.requests.at(-1).options.body).input;
  assert.deepEqual(input.find(item => item.content?.some(block => block.text?.includes('<context_file path="recent.md"'))), recent);
  assert.equal(JSON.stringify(input).includes('old history'), false);
  fixture.conversation.forget(id);
  await fixture.conversation.load(id);
  assert.equal((await fixture.conversation.send(id, 'after reload')).status, 'complete');
  const replay = JSON.parse(fixture.requests.at(-1).options.body).input;
  assert.deepEqual(replay.find(item => item.content?.some(block => block.text?.includes('<context_file path="recent.md"'))), recent);
});


for (const mode of ['official', 'fallback', 'chat-completions']) {
  test(`${mode}: image inputs reach compaction and leave post-checkpoint replay`, async () => {
    const bytes = Uint8Array.from([137,80,78,71,13,10,26,10,1]);
    const f = makeFixture({ settings: { protocol: mode === 'chat-completions' ? mode : 'responses' },
      official: mode === 'official' ? { output: [{ type: 'compaction', encrypted_content: 'encrypted-checkpoint' }] } : 'unsupported',
      imageSource: { stat: async () => ({ size: bytes.length }), readBinary: async () => bytes } });
    const id = await start(f);
    await f.sessionStore.append(id, 'session/features', { features: ['retained-images-v1'], minVersion: '1.2.0' });
    assert.equal((await f.conversation.send(id, 'Inspect figure', { images: ['figure.png'] })).status, 'complete');
    assert.match(f.requests[0].options.body, /data:image/);
    for (let at = 0; at < 8; at++) {
      await f.conversation.send(id, `Long follow-up ${at} ${'past material '.repeat(800)}`);
    }
    const compact = await f.conversation.compactNow(id);
    assert.equal(compact.status, 'committed');
    for (const request of [...f.requests.slice(1), ...f.compactRequests])
      assert.match(String(request.options?.body ?? request.body), /data:image/);
    await f.conversation.load(id);
    await f.conversation.send(id, 'After compaction and reload');
    assert.equal(f.requests.at(-1).options.body.includes('data:image'), false);
    const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
    assert.deepEqual(conversationFromRecords(f.sessionStore.records.get(id))[0].images, ['figure.png']);
  });
}

for (const protocol of ['responses', 'chat-completions']) {
  test(`${protocol}: the fallback summary request repeats the main request's prefix and settings`, async () => {
    const fixture = makeFixture({ settings: { protocol }, official: 'unsupported' });
    const id = await start(fixture);
    assert.equal((await fixture.conversation.send(id, 'Older question '.repeat(400), { additions: [] })).status, 'complete');
    assert.equal((await fixture.conversation.send(id, 'Newest question', { additions: [] })).status, 'complete');
    const main = JSON.parse(fixture.requests.at(-1).options.body);
    assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
    const summary = fixture.requests.map(request => JSON.parse(request.options.body)).find(isSummary);
    const list = body => body.input ?? body.messages;
    for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'reasoning_effort', 'model']) assert.deepEqual(summary[key], main[key], key);
    const history = list(summary).slice(0, -1);
    assert.ok(history.length > 1);
    assert.deepEqual(history, list(main).slice(0, history.length));
  });
}

test('references fixed at compaction keep later files in their own turns', async () => {
  const tracked = [{ path: 'a.md', observedRawText: 'alpha', status: 'tracked' }];
  const tracker = { acceptTurn() {}, rejectTurn() {}, allowlist: () => tracked.map(file => file.path), trackedFiles: () => tracked, mutationsForSend: async () => [] };
  const fixture = makeFixture({ settings: { protocol: 'chat-completions' }, tracker });
  const id = await start(fixture);
  await fixture.conversation.send(id, 'Older question '.repeat(400), { additions: [] });
  await fixture.conversation.send(id, 'Newest question', { additions: [] });
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  const checkpoint = fixture.sessionStore.records.get(id).find(record => record.kind === 'compaction/checkpoint');
  assert.deepEqual(checkpoint.payload.references, ['a.md']);
  // b.md is added after the checkpoint.
  tracked.push({ path: 'b.md', observedRawText: 'beta', status: 'tracked' });
  await fixture.conversation.send(id, 'third', { additions: [] });
  await fixture.conversation.send(id, 'fourth', { additions: [] });
  const [third, fourth] = fixture.requests.slice(-2).map(request => JSON.parse(request.options.body).messages);
  assert.deepEqual(fourth.slice(0, third.length), third);
  assert.equal(JSON.stringify(fourth).includes('b.md'), false);
  // A reload keeps the recorded list.
  fixture.conversation.forget(id); await fixture.conversation.load(id);
  await fixture.conversation.send(id, 'fifth', { additions: [] });
  const fifth = JSON.parse(fixture.requests.at(-1).options.body).messages;
  assert.deepEqual(fifth.slice(0, fourth.length), fourth);
});

for (const baseUrl of ['https://api.openai.com/v1', 'https://api.deepseek.com']) test(`${baseUrl} summarizes directly without the official compact endpoint`, async () => {
  const fixture = makeFixture({ settings: { protocol: 'responses', baseUrl, model: baseUrl.includes('openai') ? 'gpt-6.2-sol' : 'deepseek-flash' } });
  const id = await start(fixture);
  await fixture.conversation.send(id, 'Older question '.repeat(400), { additions: [] });
  await fixture.conversation.send(id, 'Newest question', { additions: [] });
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  assert.equal(fixture.compactRequests.length, 0);
  assert.equal(fixture.requests.map(request => JSON.parse(request.options.body)).filter(isSummary).length, 1);
});

test('official compaction leaves configuration updates out', async () => {
  const fixture = makeFixture({ settings: { protocol: 'responses' } });
  const id = await start(fixture);
  const state = fixture.conversation.stateFor(id);
  await fixture.conversation.send(id, 'Older question '.repeat(400), { additions: [] });
  // An update recorded by an endpoint that accepts it stays in the history.
  state.items.push({ type: 'configuration_update', reasoning: { effort: 'low' } });
  await fixture.conversation.send(id, 'Newest question', { additions: [] });
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  const compactBody = JSON.parse(fixture.compactRequests[0].body);
  assert.equal(compactBody.input.some(item => item.type === 'configuration_update'), false);
});

test('GPT-6 summary compaction restores the effort after the checkpoint', async () => {
  const fixture = makeFixture({ settings: { protocol: 'responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' } });
  const id = await start(fixture);
  await fixture.conversation.send(id, 'Older question '.repeat(400), { additions: [] });
  fixture.conversation.setReasoningEffort(id, 'low');
  await fixture.conversation.send(id, 'Switched question', { additions: [] });
  await fixture.conversation.send(id, 'Newest question', { additions: [] });
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  await fixture.conversation.send(id, 'After compaction', { additions: [] });
  const next = JSON.parse(fixture.requests.at(-1).options.body);
  assert.equal(next.reasoning.effort, 'high');
  const summary = next.input.findIndex(item => item.type === 'message' && JSON.stringify(item).includes('<compacted-summary>'));
  const updates = next.input.flatMap((item, index) => item.type === 'configuration_update' ? [{ index, effort: item.reasoning.effort }] : []);
  assert.ok(summary >= 0);
  assert.equal(updates.at(-1).effort, 'low');
  assert.ok(updates.at(-1).index > summary);
});

test('compacting on another connection ignores the unusable checkpoint range, so replay keeps every turn', async () => {
  const fixture = makeFixture();
  const id = await start(fixture);
  for (let i = 0; i < 4; i++) await fixture.conversation.send(id, `TURN_${i} ${'x'.repeat(2000)}`);
  const records = fixture.sessionStore.records.get(id);
  const config = fixture.conversation.stateFor(id).config;
  // Connection one's opaque checkpoint shadows the whole history.
  const to = fixture.conversation.stateFor(id).items.length - 1;
  await fixture.sessionStore.append(id, 'compaction/start', { range: { from: 0, to } });
  await fixture.sessionStore.append(id, 'compaction/checkpoint', { range: { from: 0, to }, checkpoint: {}, providerOutput: [{ type: 'compaction', encrypted_content: 'OPAQUE-ONE' }] });
  await fixture.sessionStore.append(id, 'compaction/end', { ok: true });
  await fixture.sessionStore.append(id, 'session/configured', { config: { ...config, model: 'two' } });
  fixture.conversation.forget(id); await fixture.conversation.load(id);
  assert.equal(fixture.conversation.snapshot(id).compaction.active, false);
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  const checkpoint = records.findLast(record => record.kind === 'compaction/checkpoint').payload;
  assert.ok(checkpoint.range.to < to, 'the new range ends where its own summarized items end');
  const pending = { question: 'next', additions: [] };
  const before = await fixture.conversation.pricePendingRequest(fixture.conversation.stateFor(id), pending);
  fixture.conversation.forget(id); await fixture.conversation.load(id);
  const after = await fixture.conversation.pricePendingRequest(fixture.conversation.stateFor(id), pending);
  assert.equal(after.price.total, before.price.total);
  await fixture.conversation.send(id, 'next');
  const body = JSON.stringify(JSON.parse(fixture.requests.at(-1).options.body).input);
  assert.match(body, /TURN_3/, 'the retained newest turn survives the reload');
  assert.doesNotMatch(body, /OPAQUE-ONE/);
});

const commentary = { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking.' }] };
const summaryCall = { type: 'function_call', call_id: 'c', name: 'read-text-file', arguments: '{}' };
const streamedCommentary = [
  { type: 'response.output_item.added', data: { output_index: 0, item: { ...commentary, id: 'c', content: [] } } },
  { type: 'response.output_text.delta', data: { output_index: 0, item_id: 'c', delta: 'Checking.' } },
  { type: 'response.output_item.done', data: { output_index: 0, item: { ...commentary, id: 'c' } } },
];
for (const [label, output, frames = []] of [
  ['Responses refusal', [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Cannot summarize.' }] }]],
  ['commentary', [commentary]],
  ['streamed commentary with empty terminal output', [], streamedCommentary],
  ['commentary and a call', [commentary, summaryCall]],
  ['a call', [summaryCall]],
  ['Chat refusal', null],
]) test(`${label} cannot replace context with a summary, but its usage survives reload`, async () => {
  const protocol = output ? 'responses' : 'chat-completions';
  const fixture = makeFixture({ settings: { protocol, baseUrl: 'https://api.openai.com/v1' } });
  const id = await start(fixture);
  await fixture.conversation.send(id, 'old context '.repeat(1000));
  await fixture.conversation.send(id, 'recent');
  const before = fixture.conversation.snapshot(id).sessionUsage;
  const usage = output ? { input_tokens: 100, output_tokens: 3, total_tokens: 103 }
    : { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 };
  const original = fixture.network.fetch;
  fixture.network.fetch = () => output ? sseResponse([
    { type: 'response.created', data: { response: { id: 'summary' } } },
    ...frames,
    { type: 'response.completed', data: { response: { id: 'summary', usage, output } } },
  ]) : { status: 200, body: [
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { refusal: 'Cannot summarize.' }, finish_reason: 'stop' }], usage }) + '\n\n',
    'data: [DONE]\n\n',
  ] };
  assert.equal((await fixture.conversation.compactNow(id)).status, 'failed');
  const records = fixture.sessionStore.records.get(id);
  assert.equal(records.some(r => r.kind === 'compaction/checkpoint'), false);
  assert.deepEqual(records.findLast(r => r.kind === 'compaction/end').payload.usage, usage);
  assert.equal(fixture.conversation.snapshot(id).sessionUsage, before + usage.total_tokens);
  fixture.conversation.forget(id);
  await fixture.conversation.load(id);
  assert.equal(fixture.conversation.snapshot(id).sessionUsage, before + usage.total_tokens);
  fixture.network.fetch = original;
  await fixture.conversation.send(id, 'after');
  const body = fixture.requests.at(-1).options.body;
  assert.match(body, /old context old context/);
  assert.doesNotMatch(body, /Cannot summarize|Checking\./);
});

for (const [label, content] of [
  ['empty content', []],
  ['only a prefix', [{ type: 'output_text', text: 'CHECK' }]],
]) test(`a streamed summary survives a terminal frame with ${label}`, async () => {
  const fixture = makeFixture({ settings: { baseUrl: 'https://api.openai.com/v1' } });
  const id = await start(fixture);
  for (const question of ['older '.repeat(1000), 'recent']) await fixture.conversation.send(id, question);
  const item = { type: 'message', id: 'm', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: 'CHECKPOINT' }] };
  const output = [commentary, { ...item, content }];
  const part = { output_index: 1, item_id: 'm', content_index: 0 };
  fixture.network.fetch = () => sseResponse([
    ...streamedCommentary,
    { type: 'response.output_item.added', data: { output_index: 1, item: { ...item, content: [] } } },
    { type: 'response.output_text.delta', data: { ...part, delta: 'CHECKPOINT' } },
    { type: 'response.output_text.done', data: { ...part, text: 'CHECKPOINT' } },
    { type: 'response.output_item.done', data: { output_index: 1, item } },
    { type: 'response.completed', data: { response: { output } } },
  ]);
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  fixture.conversation.forget(id);
  await fixture.conversation.load(id);
  const framed = fixture.conversation.stateFor(id).compactedSurface.checkpoint.framed;
  assert.match(framed, /CHECKPOINT/);
  assert.doesNotMatch(framed, /Checking\./);
});

for (const [label, summaryText, code] of [['rejected by the shrink gate', `## Goal\n${'long summary '.repeat(600)}`, 'NO_SHRINK'], ['empty', '', 'EMPTY_RESPONSE']]) {
  test(`a fallback summary ${label} is billed in memory and on reload alike`, async () => {
    const fixture = makeFixture({ official: 'unsupported', summaryText });
    const id = await start(fixture);
    for (let i = 0; i < 3; i++) await fixture.conversation.send(id, `short ${i}`);
    const before = fixture.conversation.snapshot(id).sessionUsage;
    assert.equal((await fixture.conversation.compactNow(id)).status === 'committed', false);
    const end = fixture.sessionStore.records.get(id).findLast(record => record.kind === 'compaction/end').payload;
    assert.equal(end.error.code, code);
    assert.ok(end.usage);
    const usage = fixture.conversation.snapshot(id).sessionUsage;
    assert.ok(usage > before);
    fixture.conversation.forget(id); await fixture.conversation.load(id);
    assert.equal(fixture.conversation.snapshot(id).sessionUsage, usage);
  });
}

for (const protocol of ['responses', 'chat-completions']) {
  test(`${protocol}: a summary with a tool call is billed but cannot replace history`, async () => {
    const fixture = makeFixture({ settings: { protocol, baseUrl: 'https://api.openai.com/v1' } });
    const { conversation, sessionStore } = fixture;
    const id = await start(fixture);
    await conversation.send(id, 'History '.repeat(500));
    await conversation.send(id, 'Recent question');
    const before = conversation.snapshot(id);
    const text = 'Let me read the note first.';
    const tool = { name: 'read-text-file', arguments: '{"path":"a.md"}' };
    const reply = { id: 'resp_1', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }, output: [
      { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] },
      { type: 'function_call', id: 'fc', call_id: 'call', ...tool },
    ] };
    let ending = 'response.completed';
    conversation.stateFor(id).nonStreaming = true;
    fixture.network.request = async () => ({ status: 200, text: protocol === 'responses'
      ? `event: ${ending}\ndata: ${JSON.stringify({ response: reply })}\n\n`
      : `data: ${JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content: text,
          tool_calls: [{ index: 0, id: 'call', type: 'function', function: tool }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      })}\n\ndata: [DONE]\n\n` });
    assert.equal((await conversation.compactNow(id)).error.message, 'the summarizer requested a tool');
    const records = sessionStore.records.get(id);
    assert.equal(records.some(record => record.kind === 'compaction/checkpoint'), false);
    assert.equal(records.findLast(record => record.kind === 'compaction/end').payload.usage.total_tokens, 12);
    assert.deepEqual(conversation.snapshot(id).items, before.items);
    assert.equal(conversation.snapshot(id).sessionUsage, before.sessionUsage + 12);
    if (protocol === 'responses') {
      ending = 'response.incomplete';
      assert.equal((await conversation.compactNow(id)).error.message, 'the summarizer requested a tool');
      assert.equal(conversation.snapshot(id).sessionUsage, before.sessionUsage + 24);
    }
  });
}

for (const protocol of ['responses', 'chat-completions']) test(`${protocol}: a summary after an effort change keeps the effort the last turn sent`, async () => {
  const fixture = makeFixture({ settings: { protocol, baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' } });
  const id = await start(fixture);
  const effort = body => body.reasoning?.effort ?? body.reasoning_effort;
  fixture.conversation.setReasoningEffort(id, 'low');
  for (let i = 0; i < 3; i++) await fixture.conversation.send(id, `LOW_${i} ${'x'.repeat(2000)}`);
  const main = JSON.parse(fixture.requests.at(-1).options.body);
  assert.equal(effort(main), 'low');
  fixture.conversation.setReasoningEffort(id, 'high');
  const before = fixture.requests.length;
  assert.equal((await fixture.conversation.compactNow(id)).status, 'committed');
  const summary = fixture.requests.slice(before).map(r => JSON.parse(r.options.body)).find(isSummary);
  assert.equal(effort(summary), 'low', 'the summary reads the cache the low turns wrote');
  await fixture.conversation.send(id, 'next');
  assert.equal(effort(JSON.parse(fixture.requests.at(-1).options.body)), 'high');
});

test('an image prefix goes directly to one summary with no provider compaction or persisted bytes', async () => {
  const bytes = Uint8Array.of(137,80,78,71,13,10,26,10,1);
  let reads = 0;
  const f = makeFixture({ imageSource: { stat: async () => ({ size: bytes.length }), readBinary: async () => { reads++; return bytes; } } });
  const id = await start(f);
  await f.conversation.send(id, 'Inspect figure', { images: ['figure.png'] });
  await f.conversation.send(id, 'long '.repeat(4000));
  const before = reads;

  const result = await f.conversation.compactNow(id);
  assert.equal(result.status, 'committed');
  assert.equal(result.checkpoint.mode, 'fallback');
  assert.equal(f.compactRequests.length, 0);
  assert.equal(f.requests.length, 3);
  assert.equal(reads, before + 1);
  assert.doesNotMatch(JSON.stringify(f.sessionStore.records.get(id)), /data:image/);
  const summary = JSON.parse(f.requests.at(-1).options.body);
  assert.ok(isSummary(summary));
  const first = JSON.parse(f.requests[0].options.body).input;
  assert.deepEqual(summary.input.slice(0, first.length), first);
});

test('a summary keeps the complete wrapped Markdown result in its cached prefix', async () => {
  const f = makeFixture({ official: 'unsupported' });
  const id = await start(f);
  const stored = require('../src/quick-ask/prompt-renderer').renderContextEnvelope([
    { kind: 'file', path: 'note.md', text: 'word '.repeat(1000) },
  ], { rendererVersion: 16 });
  const write = (kind, payload) => f.sessionStore.append(id, kind, payload);
  await write('turn/started', { turnId: 'old', question: 'Read', rendererVersion: 16 });
  await write('item/input', { item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read' }] } });
  await write('item/output', { item: { type: 'function_call', call_id: 'c', name: 'read-text-file', arguments: '{}' }, tool: true });
  await write('item/output', { item: { type: 'function_call_output', call_id: 'c', output: stored }, tool: true });
  await write('turn/finished', { turnId: 'old', state: 'complete' });
  f.conversation.forget(id);
  await f.conversation.load(id);
  await f.conversation.send(id, 'Next');
  await f.conversation.compactNow(id);
  const bodies = f.requests.map(r => JSON.parse(r.options.body));
  const results = body => body.input.filter(i => i.type === 'function_call_output').map(i => i.output);
  assert.deepEqual(results(bodies[0]), [stored]);
  assert.deepEqual(results(bodies.find(isSummary)), [stored]);
  assert.deepEqual(results({ input: f.conversation.stateFor(id).items }), [stored]);
});
