// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { QuickAskSessionStore, parseLog, isSupportedSession } = require('../src/quick-ask/sessions');
const { createConversation } = require('../src/quick-ask/conversation');
const { createContextTracker } = require('../src/quick-ask/tracking');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
const { effectiveRecords, latestTurn, modelChoices, selectionLabel, portableItems, restoredDraft } = require('../src/quick-ask/session-editing');
const { sessionConfigSnapshot } = require('../src/quick-ask/settings');
const { serializeLog, buildExport, parseExport } = require('../src/quick-ask/portability');
const config = { baseUrl: 'https://first.test/v1', secretId: 'key', model: 'one', protocol: 'responses', systemPrompt: 'Role A', contextWindowTokens: 200000 };
const draft = text => ({ version: 1, composer: text, pending: { files: [], selections: [] }, images: [] });
const answer = (protocol, text = 'Answer') => {
  const message = { role: 'assistant', content: text };
  const data = protocol === 'responses' ? [
    ['response.created', { response: { id: 'response' } }],
    ['response.output_text.delta', { delta: text }],
    ['response.completed', { response: { id: 'response', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }],
  ] : [['message', { id: 'chat', choices: [{ index: 0, delta: message, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }]];
  const wire = protocol === 'responses' ? data.map(([event, value]) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`).join('')
    : `data: ${JSON.stringify(data[0][1])}\n\ndata: [DONE]\n\n`;
  return { ok: true, status: 200, headers: { get: () => null }, body: (async function* () { yield new TextEncoder().encode(wire); })() };
};
async function setup(protocol = 'responses') {
  const files = new Map(), notes = new Map([['a.md', 'original']]);
  let failWrite = false, failProcess = false, gate = null, reply = null;
  const adapter = {
    read: async path => files.get(path), write: async (path, text) => { if (failWrite) throw Error('write failed'); files.set(path, text); },
    append: async (path, text) => files.set(path, files.get(path) + text),
    process: async (path, update) => { const next = update(files.get(path)); if (failWrite || failProcess) throw Error('atomic save failed'); files.set(path, next); return next; },
    exists: async path => files.has(path), mkdir: async () => {}, remove: async path => files.delete(path),
    list: async () => ({ files: [...files.keys()].filter(path => path.endsWith('.jsonl')), folders: [] }),
  };
  const scheduler = { now: () => Date.now(), delay: (ms, fn) => setTimeout(fn, ms), cancelDelay: clearTimeout,
    frame: fn => setTimeout(fn, 0), cancelFrame: clearTimeout };
  const store = new QuickAskSessionStore({ pluginData: { pluginDirectory: 'plugin', dataAdapter: adapter }, scheduler });
  const requests = [], trackers = new Map();
  const vault = { readText: async path => notes.get(path) ?? null, normalizePath: path => path };
  const environment = { vault, scheduler, secrets: { resolve: name => name ? 'test-key' : null },
    images: { readForSend: async paths => paths.map(path => ({ path, url: 'data:image/png;base64,test', size: 4 })) },
    network: { fetch: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); if (gate) await gate; return reply?.() ?? answer(protocol); } } };
  const settings = { quickAsk: { ...config, protocol } };
  const makeRuntime = () => createConversation({ sessionStore: store, environment, getSettings: () => settings,
    trackerFor: id => {
      if (!trackers.has(id)) trackers.set(id, createContextTracker({ vault, scheduler, onEvent: () => {} }));
      return trackers.get(id);
    } });
  const runtime = makeRuntime();
  const { id } = await store.createSession({ config: { ...config, protocol } });
  await runtime.load(id);
  return { runtime, store, id, files, adapter, notes, requests, trackers, settings, makeRuntime,
    failWrite: value => { failWrite = value; }, failProcess: value => { failProcess = value; }, gate: value => { gate = value; }, reply: value => { reply = value; } };
}

const webSearchCall = protocol => {
  const call = { name: 'web_search', arguments: '{"query":"public query"}' };
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  const wire = protocol === 'responses'
    ? [['response.created', { response: { id: 'call' } }],
      ['response.completed', { response: { id: 'call', output: [{ type: 'function_call', id: 'search', call_id: 'search', ...call }], usage } }]]
      .map(([event, value]) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`).join('')
    : `data: ${JSON.stringify({ id: 'call', choices: [{ index: 0, finish_reason: 'tool_calls',
      delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'search', type: 'function', function: call }] } }] })}\n\ndata: [DONE]\n\n`;
  return { ok: true, status: 200, headers: { get: () => null }, body: (async function* () { yield new TextEncoder().encode(wire); })() };
};
// How a request offers web search: 'hosted' in mixed mode, 'function' in independent mode.
const searchTool = body => body.tools.some(tool => tool.type === 'web_search' || tool.google_search) ? 'hosted'
  : body.tools.some(tool => (tool.function?.name ?? tool.name) === 'web_search') ? 'function' : 'none';
async function searchSetup(protocol, snapshot = {}) {
  const h = await setup(protocol);
  const profile = (id, baseUrl, searchMode) => ({ id, name: id, baseUrl, secretId: 'key', searchMode,
    models: [{ id: 'gemini-3.8-flash', protocol }], selectedModelId: 'gemini-3.8-flash' });
  const [first, second] = [profile('first', 'https://first.test/v1', 'mixed'), profile('second', 'https://second.test/v1', 'mixed')];
  Object.assign(h.settings.quickAsk, { model: 'gemini-3.8-flash', webSearch: { provider: 'server' },
    providerProfiles: [first, second], activeProviderProfileId: 'first' });
  const { id } = await h.store.createSession({ config: { ...sessionConfigSnapshot(h.settings.quickAsk), ...snapshot } });
  await h.runtime.load(id);
  const ask = async (webSearch = true) => {
    const start = h.requests.length;
    assert.equal((await h.runtime.send(id, 'Question', { webSearch })).status, 'complete');
    return h.requests.slice(start);
  };
  const role = name => h.runtime.configure(id, { systemPrompt: `Role ${name}`, systemProfileId: name, systemProfileName: name });
  return { ...h, id, first, second, ask, role, offered: async () => searchTool((await ask())[0].body),
    reload: async () => { h.runtime.forget(id); await h.runtime.load(id); } };
}

for (const protocol of ['responses', 'chat-completions']) {
  test(`${protocol}: a role change keeps following the connection's search mode, also after reload`, async () => {
    const h = await searchSetup(protocol);
    assert.equal(await h.offered(), 'hosted');
    h.first.searchMode = 'independent';
    assert.equal(await h.offered(), 'function');
    assert.equal((await h.role('B')).status, 'committed');
    assert.equal(await h.offered(), 'function', 'the role change did not touch the search mode');
    h.first.searchMode = 'mixed';
    assert.equal(await h.offered(), 'hosted');
    await h.reload();
    assert.equal(await h.offered(), 'hosted');
    h.first.searchMode = 'independent';
    assert.equal(await h.offered(), 'function', 'an edit saved earlier needs no log rewrite');
  });

  test(`${protocol}: a session moved to another connection follows that connection's search mode`, async () => {
    const h = await searchSetup(protocol);
    const target = modelChoices(h.settings.quickAsk, protocol).find(choice => choice.profileId === 'second').config;
    assert.equal((await h.runtime.configure(h.id, target)).status, 'committed');
    h.first.searchMode = 'independent';
    assert.equal(await h.offered(), 'hosted', 'the connection it left no longer matters');
    h.second.searchMode = 'independent';
    assert.equal(await h.offered(), 'function');
    await h.reload();
    h.second.searchMode = 'mixed';
    assert.equal(await h.offered(), 'hosted');
    const { baseUrl, secretId, model } = h.runtime.stateFor(h.id).config;
    assert.deepEqual({ baseUrl, secretId, model }, { baseUrl: 'https://second.test/v1', secretId: 'key', model: 'gemini-3.8-flash' });
    assert.ok(h.requests.at(-1).url.startsWith('https://second.test/v1/'));
  });

  test(`${protocol}: an edited session without a unique matching connection keeps its saved search mode`, async () => {
    const h = await searchSetup(protocol, { providerSearchMode: 'independent' });
    assert.equal((await h.role('B')).status, 'committed');
    h.first.baseUrl = 'https://moved.test/v1';
    assert.equal(await h.offered(), 'function', 'the profile now points elsewhere');

    // Sessions from before profiles carry no profile ID and match by address and key.
    const legacy = await searchSetup(protocol, { providerProfileId: undefined, providerSearchMode: 'independent' });
    assert.equal((await legacy.role('B')).status, 'committed');
    assert.equal(await legacy.offered(), 'hosted');
    legacy.second.baseUrl = legacy.first.baseUrl;
    assert.equal(await legacy.offered(), 'function', 'two connections match');
  });

  test(`${protocol}: an edited session keeps its search route during a turn and never searches while off`, async () => {
    const h = await searchSetup(protocol);
    h.first.searchMode = 'independent';
    assert.equal((await h.role('B')).status, 'committed');
    const script = [() => webSearchCall(protocol), () => { h.first.searchMode = 'mixed'; return answer(protocol, 'Found'); }];
    h.reply(() => script.shift()?.());
    const [main, search, continuation, ...rest] = (await h.ask()).map(request => request.body);
    assert.equal(rest.length, 0);
    assert.equal(searchTool(main), 'function');
    assert.equal(searchTool(search), 'hosted');
    assert.equal(JSON.stringify(search).includes('Role B'), false, 'the search request carries only the query');
    assert.equal(searchTool(continuation), 'function');
    assert.equal(await h.offered(), 'hosted', 'the next question uses the new mode');

    h.first.searchMode = 'independent';
    script.push(() => webSearchCall(protocol));
    const off = await h.ask(false);
    assert.equal(off.length, 2, 'the call is answered without a search request');
    assert.ok(off.every(request => searchTool(request.body) === 'function'));
  });
}

test('switching to an official model without Off validates the saved effort before sending', async () => {
  const h = await setup();
  h.runtime.setReasoningEffort(h.id, 'none');
  assert.equal((await h.runtime.send(h.id, 'Think off')).status, 'complete');
  assert.equal(h.requests.at(-1).body.reasoning.effort, 'none');

  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' })).status, 'committed');
  assert.equal(h.runtime.availableReasoningEfforts(h.id).includes('none'), false);
  assert.equal(h.runtime.reasoningEffort(h.id), 'high');
  assert.equal((await h.runtime.send(h.id, 'Continue', { reasoning: 'none' })).status, 'complete');
  assert.equal(h.requests.at(-1).body.reasoning.effort, 'high');

  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro' })).status, 'committed');
  assert.equal(h.runtime.availableReasoningEfforts(h.id).includes('none'), true);
  assert.equal((await h.runtime.send(h.id, 'No reasoning', { reasoning: 'none' })).status, 'complete');
  assert.equal(h.requests.at(-1).body.reasoning.effort, 'none');
});

test('alternating GPT-6 connections judge the effort by the updates each one receives', async () => {
  const h = await setup();
  h.settings.quickAsk.effortUpdates = true;
  const updates = body => body.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning.effort);
  const ask = async (model, question, effort) => {
    assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.openai.com/v1', model })).status, 'committed');
    h.runtime.setReasoningEffort(h.id, effort);
    assert.equal((await h.runtime.send(h.id, question)).status, 'complete');
    return h.requests.at(-1).body;
  };
  await ask('gpt-6.2-astra', 'a1', 'low');
  assert.deepEqual(updates(await ask('gpt-6.2-astra', 'a2', 'high')), ['high']);
  await ask('gpt-6.2-sol', 's1', 'high');
  assert.deepEqual(updates(await ask('gpt-6.2-sol', 's2', 'low')), ['low']);
  // Sol's low update is dropped for Astra, whose own latest update is high.
  const last = await ask('gpt-6.2-astra', 'a3', 'low');
  assert.equal(last.reasoning.effort, 'low');
  assert.deepEqual(updates(last), ['high', 'low']);
});

test('official GPT-6 effort changes append configuration updates and keep the request-level effort', async () => {
  const h = await setup();
  h.settings.quickAsk.effortUpdates = true;
  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' })).status, 'committed');
  const updates = body => body.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning.effort);
  const ask = async (question, effort) => {
    h.runtime.setReasoningEffort(h.id, effort);
    assert.equal((await h.runtime.send(h.id, question)).status, 'complete');
    return h.requests.at(-1).body;
  };
  const first = await ask('one', 'high');
  const second = await ask('two', 'low');
  const third = await ask('three', 'low');
  const fourth = await ask('four', 'high');
  for (const body of [first, second, third, fourth]) assert.deepEqual(body.reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual([first, second, third, fourth].map(updates), [[], ['low'], ['low'], ['low', 'high']]);
  // The update sits before the turn's user messages, and every request
  // extends the previous one.
  const lead = second.input.findIndex(item => item.type === 'configuration_update');
  assert.equal(second.input[lead + 1].role, 'user');
  assert.ok(second.input.slice(lead + 1).every(item => item.type !== 'message' || item.role === 'user'));
  for (const [earlier, later] of [[first, second], [second, third], [third, fourth]]) {
    assert.deepEqual(later.input.slice(0, earlier.input.length), earlier.input);
  }
  // The anchor and the updates survive a reload.
  h.runtime.forget(h.id); await h.runtime.load(h.id);
  const fifth = await ask('five', 'low');
  assert.equal(fifth.reasoning.effort, 'high');
  assert.deepEqual(updates(fifth), ['low', 'high', 'low']);
  // Another model starts its own prefix: updates are dropped and the
  // request-level value is the current effort.
  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-astra' })).status, 'committed');
  const astra = await ask('six', 'low');
  assert.equal(astra.reasoning.effort, 'low');
  assert.deepEqual(updates(astra), []);
  // Providers without the capability change the request-level value.
  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' })).status, 'committed');
  const deepseek = await ask('seven', 'max');
  assert.equal(deepseek.reasoning.effort, 'max');
  assert.deepEqual(updates(deepseek), []);
});

test('official DeepSeek models offer only the levels they run and move saved Medium or XHigh to High', async () => {
  const h = await setup();
  h.runtime.setReasoningEffort(h.id, 'xhigh');
  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' })).status, 'committed');
  assert.deepEqual(h.runtime.availableReasoningEfforts(h.id), ['none', 'low', 'high', 'max']);
  assert.equal(h.runtime.reasoningEffort(h.id), 'high');
  assert.equal((await h.runtime.send(h.id, 'Think', { reasoning: 'medium' })).status, 'complete');
  assert.equal(h.requests.at(-1).body.reasoning.effort, 'high');
  // A compatible relay keeps every level until its capabilities are known.
  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://relay.example/v1', model: 'deepseek-flash' })).status, 'committed');
  assert.deepEqual(h.runtime.availableReasoningEfforts(h.id), ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
});

for (const protocol of ['responses', 'chat-completions']) {
  test(`${protocol}: configuration changes invalidate occupancy calibration until the next provider reply`, async () => {
    const h = await setup(protocol);
    let runtime = h.runtime;
    assert.equal((await runtime.send(h.id, 'Start')).status, 'complete');
    for (const patch of [{ systemPrompt: 'Role B' }, { model: 'two' }]) {
      assert.equal(runtime.snapshot(h.id).occupancy.source, 'provider');
      const requests = h.requests.length;
      assert.equal((await runtime.configure(h.id, patch)).status, 'committed');
      const changed = runtime.snapshot(h.id).occupancy;
      assert.equal(runtime.stateFor(h.id).occupancyAnchor, null);
      assert.equal(changed.source, undefined, 'the previous request cannot calibrate the changed configuration');
      assert.equal(changed.estimated, true);
      assert.equal(h.requests.length, requests, 'configuration does not call the provider');
      const raw = h.files.get(h.store.adapterPathFor(h.id));
      const reopened = h.makeRuntime();
      await reopened.load(h.id);
      assert.deepEqual(reopened.snapshot(h.id).occupancy, changed);
      assert.equal(reopened.stateFor(h.id).occupancyAnchor, null);
      assert.equal(h.files.get(h.store.adapterPathFor(h.id)), raw, 'replay does not rewrite the upgraded log');
      assert.equal(h.requests.length, requests, 'reopening remains offline');
      assert.equal((await reopened.send(h.id, 'Continue')).status, 'complete');
      assert.equal(reopened.stateFor(h.id).occupancyAnchor.version, 1);
      assert.equal(reopened.snapshot(h.id).occupancy.source, 'provider');
      runtime.forget(h.id);
      runtime = reopened;
    }
    runtime.forget(h.id);
  });

  test(`${protocol}: configuration, retry, withdrawal and reload preserve billing and current choice`, async () => {
    const h = await setup(protocol);
    const original = draft('first [[a.md]]');
    original.pending = { files: ['a.md'], selections: [{ path: 'a.md', text: 'original', startLine: 1 }] };
    original.images = ['figure.png'];
    assert.equal((await h.runtime.send(h.id, 'first', { editDraft: original, images: original.images,
      additions: [{ kind: 'file', path: 'a.md', text: 'original' }] })).status, 'complete');
    const usage = h.runtime.snapshot(h.id).sessionUsage;
    assert.equal(usage, 12);
    const before = h.requests.length;
    assert.equal((await h.runtime.configure(h.id, { systemPrompt: 'Role B', systemProfileId: 'b', systemProfileName: 'B' })).status, 'committed');
    assert.equal((await h.runtime.configure(h.id, { model: 'two', baseUrl: 'https://second.test/v1' })).status, 'committed');
    assert.equal(h.requests.length, before, 'switching makes no provider request');
    const replay = await h.store.readLog(h.id);
    assert.equal(replay.version, protocol === 'responses' ? 3 : 4);
    assert.equal(isSupportedSession(replay), true);
    assert.equal((await h.runtime.withdraw(h.id)).status, 'committed');
    const state = h.runtime.snapshot(h.id);
    assert.equal(state.sessionUsage, usage);
    assert.equal(state.config.model, 'two');
    assert.equal(state.config.systemPrompt, 'Role B');
    assert.equal(state.items.length, 0);
    assert.deepEqual(state.restoredDraft, original);
    assert.deepEqual(h.trackers.get(h.id).allowlist(), []);
    assert.equal(h.trackers.get(h.id).trackedFiles().length, 0);
    assert.equal(state.occupancy.estimated, true);
    const raw = await h.store.readLog(h.id);
    assert.equal(conversationFromRecords(raw.records).filter(item => item.role).length, 0);
    assert.deepEqual(restoredDraft(raw.records), original);
    const reopened = h.makeRuntime();
    await reopened.load(h.id);
    assert.deepEqual(reopened.snapshot(h.id).restoredDraft, original);
    assert.equal(reopened.snapshot(h.id).sessionUsage, usage);
    assert.equal((await reopened.send(h.id, 'edited', { editDraft: draft('edited') })).status, 'complete');
    const request = h.requests.at(-1);
    assert.match(request.url, /second\.test/);
    assert.equal(request.body.model, 'two');
    assert.match(JSON.stringify(request.body), /Role B/);
    assert.doesNotMatch(JSON.stringify(request.body), /first|original/);
    assert.equal(reopened.snapshot(h.id).sessionUsage, 24);
    assert.equal((await reopened.withdraw(h.id, { hasDraft: true })).status, 'draft');
    assert.equal((await reopened.withdraw(h.id)).status, 'committed');
    assert.equal((await reopened.withdraw(h.id)).status, 'failed', 'already withdrawn turns do not return');
    h.runtime.forget(h.id); reopened.forget(h.id);
  });

  test(`${protocol}: repeated withdrawal, old drafts disabled and failed upgrade leaves source untouched`, async () => {
    const h = await setup(protocol);
    await h.runtime.send(h.id, 'legacy');
    const legacy = h.files.get(h.store.adapterPathFor(h.id));
    assert.equal((await h.runtime.withdraw(h.id)).status, 'failed');
    assert.equal(h.files.get(h.store.adapterPathFor(h.id)), legacy);
    await h.runtime.send(h.id, 'second', { editDraft: draft('second') });
    await h.runtime.send(h.id, 'third', { editDraft: draft('third') });
    const before = h.files.get(h.store.adapterPathFor(h.id));
    h.failWrite(true);
    assert.equal((await h.runtime.configure(h.id, { systemPrompt: 'bad' })).status, 'failed');
    h.failWrite(false); h.failProcess(true);
    assert.equal((await h.runtime.configure(h.id, { systemPrompt: 'bad' })).status, 'failed');
    assert.equal(h.runtime.snapshot(h.id).config.systemPrompt, 'Role A');
    assert.equal(h.files.get(h.store.adapterPathFor(h.id)), before);
    assert.equal([...h.files.keys()].some(path => path.endsWith('.editing')), false);
    h.failProcess(false);
    await h.runtime.withdraw(h.id);
    await h.runtime.withdraw(h.id);
    assert.equal(h.runtime.snapshot(h.id).items.length, 3);
    assert.equal(h.runtime.snapshot(h.id).sessionUsage, 36);
    assert.equal((await h.runtime.withdraw(h.id)).status, 'failed');
    assert.equal(latestTurn((await h.store.readLog(h.id)).records).payload.question, 'legacy');
    h.runtime.forget(h.id);
  });

  test(`${protocol}: busy turns reject edits; cross-protocol switches fail without changing the log`, async () => {
    const h = await setup(protocol);
    const before = h.files.get(h.store.adapterPathFor(h.id));
    const other = protocol === 'responses' ? 'chat-completions' : 'responses';
    assert.equal((await h.runtime.configure(h.id, { protocol: other })).error.code, 'HISTORY_INCOMPATIBLE');
    assert.equal(h.files.get(h.store.adapterPathFor(h.id)), before);
    let release;
    h.gate(new Promise(resolve => { release = resolve; }));
    const sending = h.runtime.send(h.id, 'running', { editDraft: draft('running') });
    assert.equal((await h.runtime.withdraw(h.id)).status, 'busy');
    assert.equal((await h.runtime.configure(h.id, { model: 'two' })).status, 'busy');
    release();
    await sending;
    h.runtime.forget(h.id);
  });
}

test('withdrawal removes its compaction and tools but retains independent Vault lifecycle facts', () => {
  const records = [
    ['turn/started', { turnId: 'one' }], ['item/input', {}], ['turn/finished', { turnId: 'one' }],
    ['turn/started', { turnId: 'two' }], ['compaction/start', {}], ['compaction/checkpoint', {}], ['compaction/end', { ok: true }],
    ['context/tool-baseline', { path: 'a.md' }], ['turn/tool-started', { turnId: 'two' }], ['item/output', {}], ['turn/finished', { turnId: 'two' }],
    ['compaction/start', {}], ['compaction/checkpoint', {}], ['compaction/end', { ok: true }],
    ['context/file-renamed', { oldPath: 'a.md', newPath: 'b.md' }], ['context/file-deleted', { path: 'b.md' }],
    ['session/configured', { config: { model: 'new' } }], ['session/withdrawn', { turnId: 'two' }],
  ].map(([kind, payload], seq) => ({ seq, kind, payload }));
  const projected = effectiveRecords(records);
  assert.equal(projected.filter(r => r.kind.startsWith('compaction/')).length, 0);
  assert.equal(projected.filter(r => r.kind.startsWith('context/')).length, 2);
  assert.equal(projected.filter(r => r.kind === 'item/output').length, 0);
  assert.equal(projected.filter(r => r.kind === 'session/configured').length, 1);
  assert.deepEqual(effectiveRecords(projected), projected);
});

test('portable projection strips signatures and opaque state, preserves paired tools, rejects unmatched calls', () => {
  const response = [{ type: 'reasoning', encrypted_content: 'secret' },
    { type: 'function_call', id: 'fc', call_id: 'call', name: 'get-image', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call', output: 'image' },
    { type: 'message', id: 'native-id', role: 'assistant', content: [{ type: 'output_text', text: 'readable', annotations: [] }] }];
  const copied = [];
  const portable = portableItems(response, 'responses', (from, to) => copied.push([from, to]));
  assert.equal(portable.length, 3);
  assert.equal(copied[1][0], response[2]);
  assert.equal(portable[2].id, undefined);
  assert.equal(response[0].encrypted_content, 'secret', 'canonical history is untouched');
  assert.throws(() => portableItems(response.slice(0, 2), 'responses'), /HISTORY_INCOMPATIBLE/);
  assert.deepEqual(portableItems([{ type: 'unknown' }], 'responses'), []);
  const chat = portableItems([{ role: 'assistant', content: 'answer', reasoning_content: 'thinking', extra_content: { google: { signature: 'signed' } } }], 'chat-completions');
  assert.deepEqual(chat, [{ role: 'assistant', content: 'answer' }]);
});

test('model selection is same-protocol, uses duplicate-name prefixes and supports future display policies', () => {
  const profile = (id, protocol = 'responses') => ({ id, name: id, baseUrl: `https://${id}.test`, models: [{ id: 'same', protocol }], selectedModelId: 'same' });
  const choices = modelChoices({ providerProfiles: [profile('A'), profile('B'), profile('C', 'chat-completions')] }, 'responses');
  assert.deepEqual(choices.map(c => c.label), ['A · same', 'B · same']);
  assert.equal(modelChoices({ providerProfiles: [profile('A')] }, 'responses')[0].label, 'same');
  assert.equal(selectionLabel('model', 'High'), 'High');
  assert.equal(selectionLabel('model', 'High', 'both'), 'model · High');
  assert.equal(selectionLabel('model', 'High', 'model'), 'model');
});

test('new snapshots preserve role identity and old sessions still parse without any rewrite', async () => {
  const saved = sessionConfigSnapshot({ ...config, systemProfiles: [{ id: 'custom', name: 'Named role', prompt: 'Role A' }], activeSystemProfileId: 'custom' });
  assert.equal(saved.systemProfileId, 'custom');
  const h = await setup();
  const raw = h.files.get(h.store.adapterPathFor(h.id));
  assert.equal(parseLog(raw).version, 1);
  await h.runtime.load(h.id);
  assert.equal(h.files.get(h.store.adapterPathFor(h.id)), raw);
  h.runtime.forget(h.id);
});

test('edited sessions round-trip through export, preserved copy and import with withdrawal metadata', async () => {
  const h = await setup();
  await h.runtime.send(h.id, 'question', { editDraft: draft('question') });
  await h.runtime.configure(h.id, { systemPrompt: 'Changed', systemProfileId: 'saved', systemProfileName: 'Saved name' });
  await h.runtime.withdraw(h.id);
  const parsed = await h.store.readLog(h.id);
  const text = serializeLog(parsed.header, parsed.records);
  assert.equal(isSupportedSession(parseLog(text)), true);
  const exported = buildExport({ settings: h.settings.quickAsk, sessions: [{ id: h.id, header: parsed.header, records: parsed.records }] });
  const incoming = parseExport(JSON.stringify(exported));
  assert.equal(incoming.ok, true);
  const session = incoming.export.sessions[0];
  await h.store.importSession({ id: 'imported', header: session.header, records: session.records, title: 'Imported' });
  await h.runtime.load('imported');
  assert.equal(h.runtime.snapshot('imported').config.systemPrompt, 'Changed');
  assert.equal(h.runtime.snapshot('imported').items.length, 0);
  assert.equal(h.runtime.snapshot('imported').sessionUsage, 12);
  assert.deepEqual(h.runtime.snapshot('imported').restoredDraft, draft('question'));
  h.runtime.forget(h.id); h.runtime.forget('imported');
});

for (const protocol of ['responses', 'chat-completions']) {
  test(`${protocol}: withdrawal restores the preceding checkpoint and a readable summary survives a model switch`, async () => {
    const h = await setup(protocol);
    await h.runtime.send(h.id, 'prefix question', { editDraft: draft('prefix question') });
    const checkpoint = async label => {
      await h.store.append(h.id, 'compaction/start', { range: { from: 0, to: 2 } });
      await h.store.append(h.id, 'compaction/checkpoint', { range: { from: 0, to: 2 }, checkpoint: { framed: label } });
      await h.store.append(h.id, 'compaction/end', { ok: true });
    };
    await checkpoint('EARLIER SUMMARY');
    await h.runtime.load(h.id);
    await h.runtime.send(h.id, 'tail question', { editDraft: draft('tail question') });
    await checkpoint('WITHDRAWN SUMMARY');
    await h.runtime.load(h.id);
    assert.equal(h.runtime.snapshot(h.id).compaction.active, true);
    await h.runtime.withdraw(h.id);
    assert.equal(h.runtime.stateFor(h.id).compactedSurface.checkpoint.framed, 'EARLIER SUMMARY');
    assert.equal(h.runtime.snapshot(h.id).items.length, 3);
    const stored = await h.store.readLog(h.id);
    assert.equal(conversationFromRecords(stored.records).filter(item => item.kind === 'compaction').length, 1);
    const previous = h.runtime.snapshot(h.id).config;
    const calls = h.requests.length;
    assert.equal((await h.runtime.configure(h.id, { model: 'new-model' })).status, 'committed');
    // A framed summary is ordinary text, so the new model keeps using it.
    assert.equal(h.runtime.snapshot(h.id).compaction.active, true);
    assert.equal(h.requests.length, calls);
    assert.equal(h.runtime.snapshot(h.id).items.length, 3, 'canonical history stays complete');
    await h.runtime.send(h.id, 'new question', { editDraft: draft('new question') });
    const body = JSON.stringify(h.requests.at(-1).body);
    assert.match(body, /EARLIER SUMMARY/);
    assert.doesNotMatch(body, /prefix question|tail question|WITHDRAWN SUMMARY/);
    assert.equal(previous.model, 'one');
    h.runtime.forget(h.id);
  });

  test(`${protocol}: selecting another model and back sends the original history and checkpoint`, async () => {
    const h = await setup(protocol);
    await h.runtime.send(h.id, 'first question');
    // A provider reasoning item and an opaque checkpoint belong to model one.
    const state = h.runtime.stateFor(h.id);
    const reasoning = protocol === 'responses'
      ? { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-one' }
      : { role: 'assistant', content: 'Thought answer', reasoning_content: 'private chain' };
    await h.store.append(h.id, 'turn/started', { turnId: 'extra', config: { ...state.config }, question: 'second question', additions: [], rendererVersion: 10 });
    await h.store.append(h.id, 'turn/accepted', { turnId: 'extra' });
    await h.store.append(h.id, 'item/input', { items: [protocol === 'responses' ? { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second question' }] } : { role: 'user', content: 'second question' }] });
    await h.store.append(h.id, 'item/output', { item: reasoning });
    await h.store.append(h.id, 'turn/finished', { turnId: 'extra', state: 'complete', text: 'Thought answer' });
    await h.runtime.load(h.id);
    await h.runtime.send(h.id, 'direct', { editDraft: draft('direct') });
    const direct = h.requests.at(-1).body;
    await h.runtime.withdraw(h.id);
    assert.equal((await h.runtime.configure(h.id, { model: 'two' })).status, 'committed');
    assert.equal((await h.runtime.configure(h.id, { model: 'one' })).status, 'committed');
    await h.runtime.send(h.id, 'direct', { editDraft: draft('direct') });
    assert.deepEqual(h.requests.at(-1).body, direct, 'no request was made in between, so model one sees the same request');
    assert.match(JSON.stringify(direct), /opaque-one|private chain/);
    // Model two drops the other model's provider-specific parts.
    await h.runtime.withdraw(h.id);
    assert.equal((await h.runtime.configure(h.id, { model: 'two' })).status, 'committed');
    await h.runtime.send(h.id, 'on two', { editDraft: draft('on two') });
    assert.doesNotMatch(JSON.stringify(h.requests.at(-1).body), /opaque-one|private chain/);
    h.runtime.forget(h.id);
  });

  test(`${protocol}: an opaque checkpoint applies only to the connection that produced it`, async () => {
    const h = await setup(protocol);
    await h.runtime.send(h.id, 'prefix question');
    await h.store.append(h.id, 'compaction/start', { range: { from: 0, to: 2 } });
    await h.store.append(h.id, 'compaction/checkpoint', { range: { from: 0, to: 2 }, checkpoint: {}, providerOutput: [{ type: 'compaction', encrypted_content: 'OPAQUE-ONE' }] });
    await h.store.append(h.id, 'compaction/end', { ok: true });
    await h.runtime.load(h.id);
    assert.equal(h.runtime.snapshot(h.id).compaction.active, true);
    assert.equal((await h.runtime.configure(h.id, { model: 'two' })).status, 'committed');
    assert.equal(h.runtime.snapshot(h.id).compaction.active, false);
    await h.runtime.send(h.id, 'on two', { editDraft: draft('on two') });
    const two = JSON.stringify(h.requests.at(-1).body);
    assert.match(two, /prefix question/);
    assert.doesNotMatch(two, /OPAQUE-ONE/);
    await h.runtime.withdraw(h.id);
    assert.equal((await h.runtime.configure(h.id, { model: 'one' })).status, 'committed');
    assert.equal(h.runtime.snapshot(h.id).compaction.active, true);
    await h.runtime.send(h.id, 'back on one', { editDraft: draft('back on one') });
    const one = JSON.stringify(h.requests.at(-1).body);
    assert.match(one, /OPAQUE-ONE/);
    assert.doesNotMatch(one, /prefix question/);
    h.runtime.forget(h.id);
  });

  test(`${protocol}: stopped and failed turns can be withdrawn; retries use the selected configuration`, async () => {
    const h = await setup(protocol);
    let release;
    h.gate(new Promise(resolve => { release = resolve; }));
    const sending = h.runtime.send(h.id, 'stop this', { editDraft: draft('stop this') });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests.length, 1, 'stop after the durable turn and provider request begin');
    await h.runtime.stop(h.id);
    release();
    assert.equal((await sending).status, 'stopped');
    h.gate(null);
    assert.equal((await h.runtime.withdraw(h.id)).status, 'committed');
    // Seed a durably failed, unaccepted submission as recovered from a crash.
    await h.store.append(h.id, 'turn/started', { turnId: 'failed', question: 'retry me', additions: [], editDraft: draft('retry me'), config: { ...config, protocol } });
    await h.store.append(h.id, 'turn/finished', { turnId: 'failed', state: 'failed', text: '', error: { code: 'AUTH', message: 'Failed' } });
    await h.runtime.load(h.id);
    await h.runtime.configure(h.id, { model: 'retry-model', systemPrompt: 'Retry role' });
    await h.runtime.send(h.id, 'retry me', { editDraft: draft('retry me') });
    const body = h.requests.at(-1).body;
    assert.equal(body.model, 'retry-model');
    assert.match(JSON.stringify(body), /Retry role/);
    await h.runtime.withdraw(h.id);
    assert.equal((await h.runtime.withdraw(h.id)).status, 'committed', 'failed original remains eligible');
    assert.equal(h.runtime.snapshot(h.id).items.length, 0);
    h.runtime.forget(h.id);
  });
}

test('an unmatched provider call still prevents changing the durable selection', async () => {
  const h = await setup();
  await h.runtime.send(h.id, 'question', { editDraft: draft('question') });
  await h.store.append(h.id, 'item/output', { item: { type: 'function_call', call_id: 'orphan' } });
  await h.runtime.load(h.id);
  const before = h.files.get(h.store.adapterPathFor(h.id));
  assert.equal((await h.runtime.configure(h.id, { model: 'other' })).error.code, 'HISTORY_INCOMPATIBLE');
  assert.equal(h.runtime.snapshot(h.id).config.model, 'one');
  assert.equal(h.files.get(h.store.adapterPathFor(h.id)), before);
  h.runtime.forget(h.id);
});

test('withdrawn image-tool permissions and baselines disappear; migrated tool image references still materialize', async () => {
  const h = await setup();
  await h.runtime.send(h.id, 'look', { editDraft: draft('look'), additions: [{ kind: 'file', path: 'a.md', text: 'original' }] });
  await h.store.append(h.id, 'item/output', { item: { type: 'function_call', call_id: 'image-call', name: 'get-image', arguments: '{"path":"figure.png"}' } });
  await h.store.append(h.id, 'item/output', { tool: true, item: { type: 'function_call_output', call_id: 'image-call', output: 'image result' }, imagePaths: ['figure.png'] });
  await h.store.append(h.id, 'context/tool-baseline', { path: 'a.md', text: 'tool baseline' });
  await h.runtime.load(h.id);
  assert.equal(h.runtime.stateFor(h.id).authorizedImagePaths.has('figure.png'), true);
  assert.equal((await h.runtime.configure(h.id, { model: 'vision-two' })).status, 'committed');
  await h.runtime.send(h.id, 'follow up', { editDraft: draft('follow up') });
  assert.match(JSON.stringify(h.requests.at(-1).body), /data:image\/png/);
  await h.runtime.withdraw(h.id);
  await h.runtime.withdraw(h.id);
  assert.equal(h.runtime.stateFor(h.id).authorizedImagePaths.size, 0);
  assert.deepEqual(h.trackers.get(h.id).allowlist(), []);
  assert.deepEqual(h.trackers.get(h.id).trackedFiles(), []);
  h.runtime.forget(h.id);
});

test('new sessions inherit only the selected role snapshot and keep the global default model', () => {
  const { inheritSessionRole } = require('../src/quick-ask/session-editing');
  const defaults = { ...config, systemProfileId: 'global', systemProfileName: 'Global' };
  const current = { ...config, model: 'session-model', baseUrl: 'https://session.test', systemPrompt: 'Current prompt', systemProfileId: 'current', systemProfileName: 'Current' };
  const created = inheritSessionRole(defaults, current);
  assert.equal(created.model, defaults.model);
  assert.equal(created.baseUrl, defaults.baseUrl);
  assert.equal(created.systemPrompt, 'Current prompt');
  assert.equal(created.systemProfileId, 'current');
  assert.equal(created.systemProfileName, 'Current');
  assert.deepEqual(inheritSessionRole(defaults, null), defaults);
  assert.equal(defaults.systemProfileId, 'global');
});

test('editing configuration cannot erase a file change observed before tracker replay', async () => {
  const h = await setup();
  await h.runtime.send(h.id, 'read file', { editDraft: draft('read file'), additions: [{ kind: 'file', path: 'a.md', text: 'original' }] });
  h.notes.set('a.md', 'UPDATED AFTER FIRST SEND');
  h.trackers.get(h.id).modifiedFile('a.md');
  await h.runtime.configure(h.id, { systemPrompt: 'New role' });
  await h.runtime.send(h.id, 'follow up', { editDraft: draft('follow up') });
  assert.match(JSON.stringify(h.requests.at(-1).body), /UPDATED AFTER FIRST SEND/);
  h.runtime.forget(h.id);
});

test('physical billing retains old usage attempts and reported compaction charges after withdrawal', () => {
  const { sessionUsage } = require('../src/quick-ask/session-editing');
  const sample = { source: 'terminal', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
  const records = [
    { kind: 'turn/started', payload: { turnId: 'billed' } },
    { kind: 'turn/usage', payload: sample }, { kind: 'turn/usage', payload: sample },
    { kind: 'compaction/checkpoint', payload: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
    { kind: 'turn/finished', payload: { turnId: 'billed' } },
    { kind: 'session/withdrawn', payload: { turnId: 'billed' } },
  ];
  assert.equal(sessionUsage(records).total(), 31);
  assert.equal(sessionUsage(effectiveRecords(records)).total(), 0);
});

test('the atomic edit callback rejects an intervening external write without overwriting it', async () => {
  const h = await setup();
  const original = h.adapter.process;
  const path = h.store.adapterPathFor(h.id);
  h.adapter.process = async (file, update) => {
    const parsed = parseLog(h.files.get(path));
    h.files.set(path, h.files.get(path) + JSON.stringify({ seq: parsed.nextSeq, kind: 'session/renamed', at: '2026-10-24T00:00:00Z', payload: { title: 'external title' } }) + '\n');
    return original(file, update);
  };
  assert.equal((await h.runtime.configure(h.id, { systemPrompt: 'do not commit' })).status, 'failed');
  const parsed = await h.store.readLog(h.id);
  assert.equal(parsed.title, 'external title');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.records.some(record => record.kind === 'session/configured'), false);
  assert.equal(h.runtime.snapshot(h.id).config.systemPrompt, 'Role A');
  h.runtime.forget(h.id);
});

test('a post-commit read failure blocks stale sends until reloading the durable configuration', async () => {
  const h = await setup();
  const originalProcess = h.adapter.process, originalRead = h.store.readLog.bind(h.store);
  h.adapter.process = async (...args) => {
    const value = await originalProcess(...args);
    let failed = false;
    h.store.readLog = async id => {
      if (!failed) { failed = true; throw Error('temporary read failure'); }
      return originalRead(id);
    };
    return value;
  };
  assert.equal((await h.runtime.configure(h.id, { systemPrompt: 'Saved despite read failure' })).error.code, 'SESSION_RELOAD');
  assert.equal((await h.runtime.send(h.id, 'blocked')).error.code, 'SESSION_RELOAD');
  assert.equal(h.requests.length, 0);
  h.store.readLog = originalRead;
  await h.runtime.load(h.id);
  assert.equal(h.runtime.snapshot(h.id).config.systemPrompt, 'Saved despite read failure');
  assert.equal(h.runtime.canEdit(h.id), true);
  h.runtime.forget(h.id);
});

test('pending draft protection distinguishes tracked rows from unsent files, selections and images', () => {
  const { hasPendingDraft } = require('../src/quick-ask/session-editing');
  const value = { composer: '', pending: { files: [{ path: 'a.md' }], selections: [] }, images: [] };
  assert.equal(hasPendingDraft(value, [{ path: 'a.md', status: 'unchanged' }]), false);
  assert.equal(hasPendingDraft(value, []), true, 'restored but untracked file rows are pending attachments');
  assert.equal(hasPendingDraft(value, [{ path: 'a.md', status: 'staged' }]), true);
  assert.equal(hasPendingDraft({ ...value, composer: 'new draft' }, [{ path: 'a.md', status: 'unchanged' }]), true);
  assert.equal(hasPendingDraft({ composer: '', pending: { files: [], selections: [{ text: 'quote' }] }, images: [] }), true);
  assert.equal(hasPendingDraft({ composer: '', pending: { files: [], selections: [], images: ['image.png'] }, images: [] }), true);
});

test('withdraw ignores only the current command draft when checking for unsent drafts', () => {
  const { QuickAskView, openViews } = require('../src/quick-ask/view');
  const getSettings = () => ({});
  let pending = draft('/undo');
  const view = Object.assign(Object.create(QuickAskView.prototype), {
    activeSessionId: 'session', getSettings, sessionActions: { busy: false },
    runtime: { canEdit: () => true, snapshot: () => ({ editableTurn: { payload: { editDraft: draft('previous question') } } }) },
    captureDraft: () => ({ ...pending }), currentTracker: () => null,
  });
  assert.equal(view.canWithdraw('/undo'), true);
  assert.equal(view.hasUnsentDraft(), true, 'only the submitted command draft can be ignored');
  pending = draft('/rewind');
  assert.equal(view.canWithdraw('/rewind'), true);
  pending = draft('new draft\n/undo');
  assert.equal(view.canWithdraw('/undo'), false, 'a changed draft stays protected');
  pending = { ...draft('/undo'), images: ['image.png'] };
  assert.equal(view.canWithdraw('/undo'), false);
  pending = draft('/rewind');
  const other = { activeSessionId: view.activeSessionId, getSettings, hasUnsentDraft: () => true };
  openViews.add(other);
  try { assert.equal(view.canWithdraw('/rewind'), false, 'a draft in a second view is still protected'); }
  finally { openViews.delete(other); }
  view.sessionActions.busy = true;
  assert.equal(view.canWithdraw('/rewind'), false);
});

test('submitting a standalone composer command uses the local action and preserves pending context', async () => {
  const { QuickAskView } = require('../src/quick-ask/view');
  let text;
  const actions = [];
  const pending = { selections: [{ text: 'quote' }] };
  const view = Object.assign(Object.create(QuickAskView.prototype), {
    activeSessionId: 'session', sessionActions: { busy: false }, pending,
    runtime: { snapshot: () => ({ status: 'idle' }) },
    composer: { getDraft: () => text, clear: () => { text = ''; } },
    withdrawLastTurn: command => actions.push(['undo', command]),
    compactContext: () => actions.push(['compact', text]),
    setWebSearch: enabled => actions.push(['web_search', enabled, text]),
  });
  for (const command of ['/undo', '/rewind', '/compact', '/web_search']) {
    text = command;
    await view.send();
  }
  assert.deepEqual(actions, [['undo', '/undo'], ['undo', '/rewind'], ['compact', ''], ['web_search', true, '']]);
  assert.equal(view.pending, pending);
});

test('legacy role labels require one exact prompt match and never override saved role identities', () => {
  const { legacyRoleProfile } = require('../src/quick-ask/session-editing');
  const saved = { systemPrompt: 'Role A', activeSystemProfileId: 'named', initialProfilesVersion: 1,
    systemProfiles: [{ id: 'default', name: null, prompt: '' }, { id: 'named', name: 'Named role', prompt: 'Role A' }] };
  const legacy = { systemPrompt: 'Role A' };
  assert.deepEqual(legacyRoleProfile(legacy, saved), { id: 'named', name: 'Named role' });
  assert.equal(legacyRoleProfile({ systemPrompt: 'Role A ' }, saved), null, 'no whitespace normalization');
  assert.equal(legacyRoleProfile({ systemPrompt: 'Missing role' }, saved), null);
  assert.equal(legacyRoleProfile({}, saved), null, 'missing prompt must not match an empty preset');
  assert.equal(legacyRoleProfile(null, saved), null);
  assert.equal(legacyRoleProfile(legacy, { ...saved, systemProfiles: [...saved.systemProfiles, { id: 'duplicate', name: 'Another role', prompt: 'Role A' }] }), null);
  assert.equal(legacyRoleProfile({ ...legacy, systemProfileId: 'deleted-role' }, saved), null);
  assert.equal(legacyRoleProfile({ ...legacy, systemProfileName: 'Original name' }, saved), null);
  assert.deepEqual(legacy, { systemPrompt: 'Role A' }, 'display inference never mutates the saved configuration');
});

test('legacy role inference is cached for rendering, uses final replayed config, and leaves logs and requests untouched', async () => {
  const h = await setup();
  h.settings.quickAsk = { ...h.settings.quickAsk, activeSystemProfileId: 'named', initialProfilesVersion: 1,
    systemProfiles: [{ id: 'default', name: null, prompt: '' }, { id: 'named', name: 'Named role', prompt: 'Role A' }] };
  const path = h.store.adapterPathFor(h.id), original = h.files.get(path);
  await h.runtime.load(h.id);
  const display = h.runtime.snapshot(h.id).roleDisplayProfile;
  assert.deepEqual(display, { id: 'named', name: 'Named role' });
  h.settings.quickAsk.systemProfiles[1].name = 'Edited catalog name';
  for (let i = 0; i < 100; i++) assert.equal(h.runtime.snapshot(h.id).roleDisplayProfile, display);
  assert.equal(h.runtime.snapshot(h.id).config.systemProfileId, undefined);
  assert.equal(h.runtime.snapshot(h.id).config.systemPrompt, 'Role A');
  assert.equal(h.files.get(path), original);
  assert.equal(h.requests.length, 0);
  await h.runtime.configure(h.id, { systemProfileId: 'chosen', systemProfileName: 'Explicit name', systemPrompt: 'Role A' });
  assert.equal(h.runtime.snapshot(h.id).roleDisplayProfile, null, 'explicit replayed identity takes precedence over the initial header');
  assert.equal(h.runtime.snapshot(h.id).config.systemProfileName, 'Explicit name');
  h.runtime.forget(h.id);
});

test('GPT-6 effort changes stay request-level until the one-way setting is on', async () => {
  const h = await setup();
  assert.equal((await h.runtime.configure(h.id, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' })).status, 'committed');
  const updates = body => body.input.filter(item => item.type === 'configuration_update').map(item => item.reasoning.effort);
  const ask = async (question, effort) => {
    h.runtime.setReasoningEffort(h.id, effort);
    assert.equal((await h.runtime.send(h.id, question)).status, 'complete');
    return h.requests.at(-1).body;
  };
  // Off by default: Quick Ask 1.1.0 can still switch models in this session.
  const off = [await ask('one', 'high'), await ask('two', 'low')];
  assert.deepEqual(off.map(body => body.reasoning.effort), ['high', 'low']);
  assert.deepEqual(off.map(updates), [[], []]);
  h.settings.quickAsk.effortUpdates = true;
  const on = await ask('three', 'high');
  assert.equal(on.reasoning.effort, 'low');
  assert.deepEqual(updates(on), ['high']);
  // A reset setting must not let a stale update override the chosen effort:
  // while the request still carries this connection's update, updates go on.
  h.settings.quickAsk.effortUpdates = false;
  const after = await ask('four', 'low');
  assert.equal(after.reasoning.effort, 'low');
  assert.deepEqual(updates(after), ['high', 'low']);
});

for (const protocol of ['responses', 'chat-completions']) {
  test(protocol + ' replays future items only to their original connection and preserves raw records', async () => {
    const h = await setup(protocol);
    const { runtime, store, id } = h;
    const { projectConversationMessages } = require('../src/quick-ask/selection-conversation-source');
    const { userMessage, assistantMessage } = require('../src/quick-ask/protocol').protocolFor({ protocol });
    const unknown = { type: 'future', role: 'assistant', content: 'not a message', reasoning_content: 'hidden',
      tool_calls: [{ id: 'fake', function: { name: 'get-image' } }], extra_content: { google: { nativeContent: { parts: [] } } } };
    const question = userMessage('Question');
    await store.append(id, 'turn/started', { turnId: 'one', future: 9 });
    await store.append(id, 'item/input', { items: [question, { type: 'future-input' }], images: ['photo.png'] });
    await store.append(id, 'future/action', { turnId: 'one', attemptId: 'other', source: 'terminal', text: 'ignored', usage: { total_tokens: 80 } });
    await store.append(id, 'item/output', { item: unknown });
    await store.append(id, 'item/output', { item: assistantMessage('Answer') });
    await store.append(id, 'turn/usage', { turnId: 'one', source: 'terminal', usage: { total_tokens: 12 } });
    await store.append(id, 'turn/finished', { turnId: 'one' });
    const parsed = await store.readLog(id);
    await runtime.load(id);
    assert.deepEqual(conversationFromRecords(parsed.records), [
      { role: 'user', messageKey: 'one:user', text: 'Question', images: ['photo.png'] },
      // The reopened answer shows its own usage; the unknown record's 80 tokens stay out.
      { role: 'assistant', messageKey: 'one:assistant', text: 'Answer', usage: { attempts: 1, input: 0, output: 0, total: 12 },
        startedAt: parsed.records[0].at, finishedAt: parsed.records.at(-1).at },
    ]);
    assert.deepEqual(projectConversationMessages(parsed.records).map(row => row.text), ['Question', 'Answer']);
    assert.equal(runtime.snapshot(id).sessionUsage, 12);
    assert.ok(runtime.snapshot(id).items.some(item => item.type === 'future-input'));
    async function ask(model, expected) {
      if (model) assert.equal((await runtime.configure(id, { model })).status, 'committed');
      assert.equal((await runtime.send(id, 'continue')).status, 'complete');
      const { input, messages } = h.requests.at(-1).body;
      assert.deepEqual((input ?? messages).filter(item => item.type?.startsWith('future')), expected);
    }
    await ask(null, [{ type: 'future-input' }, unknown]);
    await ask('two', []);
    await ask('one', [{ type: 'future-input' }, unknown]);
    const log = await store.readLog(id);
    assert.equal(log.records[0].payload.future, 9);
    assert.equal(log.records[2].kind, 'future/action');
    assert.deepEqual(log.records.slice(0, parsed.records.length), parsed.records);
    const exported = buildExport({ sessions: [{ id, ...log }] });
    assert.deepEqual(exported.sessions[0].records, log.records);
    assert.deepEqual(parseLog(serializeLog(log.header, log.records)).records, log.records);
    runtime.forget(id);
  });
}

test('a kept opaque item does not interrupt a real pair or impersonate a tool result', () => {
  const pair = [{ type: 'function_call', call_id: 'a' }, { type: 'function_call_output', call_id: 'a' }];
  const future = { type: 'future', role: 'tool', tool_call_id: 'a' };
  const items = [pair[0], future, pair[1]];
  assert.deepEqual(portableItems(items, 'responses', undefined, () => true), items);
  assert.equal(require('../src/quick-ask/protocol').isToolOutput(future), false);
  assert.throws(() => portableItems(items.slice(0, 2), 'responses', undefined, () => true), /HISTORY_INCOMPATIBLE/);
  assert.deepEqual(portableItems([{ role: 'future', content: 'hidden' }], 'chat-completions'), []);
});

for (const protocol of ['responses', 'chat-completions']) {
  test(`${protocol}: a switched session accepts a provider that repeats its call ids`, async () => {
    const h = await searchSetup(protocol);
    await h.ask(false);
    assert.equal((await h.runtime.configure(h.id, { providerProfileId: 'second', baseUrl: h.second.baseUrl })).status, 'committed');
    const script = [];
    h.reply(() => script.shift()?.());
    // Each question calls twice, and every response numbers its call 'search'.
    for (let question = 0; question < 2; question++) {
      script.push(() => webSearchCall(protocol), () => webSearchCall(protocol));
      assert.equal((await h.ask(false)).length, 3);
      await h.reload();
    }
    const { input, messages } = h.requests.at(-1).body;
    const outputs = (input ?? messages).filter(item => item.type === 'function_call_output' || item.role === 'tool');
    assert.equal(outputs.length, 4);
    const before = h.files.get(h.store.adapterPathFor(h.id));
    const edit = await h.runtime.configure(h.id, { providerProfileId: 'first', baseUrl: h.first.baseUrl });
    assert.equal(edit.error.code, 'HISTORY_INCOMPATIBLE', '1.1.2 could not open the session after another switch');
    assert.equal(h.files.get(h.store.adapterPathFor(h.id)), before);
    h.reply(() => answer(protocol, 'Short summary'));
    h.runtime.stateFor(h.id).officialUnsupported = true;
    assert.equal((await h.runtime.compactNow(h.id)).status, 'committed');
    await h.reload();
    await h.ask(false);
  });
}

test('a call id can repeat only after its result', () => {
  const pair = [{ type: 'function_call', call_id: 'a' }, { type: 'function_call_output', call_id: 'a' }];
  assert.equal(portableItems([...pair, ...pair], 'responses').length, 4);
  assert.throws(() => portableItems([...pair, ...pair], 'responses', undefined, undefined, true), /HISTORY_INCOMPATIBLE/);
  assert.throws(() => portableItems([pair[0], ...pair, pair[1]], 'responses'), /HISTORY_INCOMPATIBLE/);
});

function declare(h, ...records) {
  const path = h.store.adapterPathFor(h.id);
  let seq = parseLog(h.files.get(path)).nextSeq;
  for (const [kind, payload] of records) {
    h.files.set(path, h.files.get(path) + JSON.stringify({ seq: seq++, kind, payload }) + '\n');
  }
}

const { protocolFor, isToolOutput, callsFromItem } = require('../src/quick-ask/protocol');
const { estimateItems } = require('../src/quick-ask/tokens');
const unexecuted = 'Tool call not executed because the response did not complete a tool request.';
const fileCall = (id, path, name = 'get-full-file') => ({
  type: 'function_call', id: 'fc_' + path, call_id: id, name, arguments: JSON.stringify({ path }),
});
const outputFor = (call, output) => ({ type: 'function_call_output', call_id: call.call_id, output });
const toolItems = items => items.filter(item => callsFromItem(item).length || isToolOutput(item));
const requestItems = h => h.requests.at(-1).body.input ?? h.requests.at(-1).body.messages;
async function toolSession(protocol, switched) {
  const h = await setup(protocol);
  await h.runtime.send(h.id, 'First');
  if (switched) assert.equal((await h.runtime.configure(h.id, { model: 'two' })).status, 'committed');
  return h;
}

const known = fileCall('read', 'a.md'), unknown = fileCall('other', 'b.md', 'unknown');
const between = protocolFor(config).assistantMessage('Reading the file');
for (const [scenario, event, output, expected] of [
  ['incomplete', 'response.incomplete', [known], [known, outputFor(known, unexecuted)]],
  ['failed', 'response.failed', [known], [known, outputFor(known, unexecuted)]],
  ['unknown', 'response.completed', [unknown], [unknown, outputFor(unknown, unexecuted)]],
  ['mixed', 'response.completed', [known, unknown], [known, unknown, outputFor(unknown, unexecuted), outputFor(known, '1 | original')]],
  ['trailing text', 'response.completed', [known, between], [known, between, outputFor(known, '1 | original')]],
]) {
  test(`Responses: ${scenario} tool output survives continuation and reload with and without a switch`, async () => {
    for (const switched of [false, true]) {
      const h = await toolSession('responses', switched);
      const { runtime, id, store } = h;
      const response = { id: 'batch', output, status: event.slice(9),
        ...(event === 'response.failed' && { error: { code: 'server_error', message: 'failed' } }) };
      const wire = 'event: response.created\ndata: {"response":{"id":"batch"}}\n\n' +
        `event: ${event}\ndata: ${JSON.stringify({ response })}\n\n`;
      h.reply(() => {
        h.reply(null);
        return { status: 200, body: (async function* () { yield new TextEncoder().encode(wire); })() };
      });
      // A snapshot can price a partial batch between two durable appends.
      const append = store.append.bind(store);
      store.append = async (...args) => {
        if (args[2]?.item?.type === 'function_call') runtime.snapshot(id);
        return append(...args);
      };
      const result = await runtime.send(id, 'Read', { additions: [{ kind: 'file', path: 'a.md', text: 'original' }] });
      assert.equal(result.status, event === 'response.completed' ? 'complete' : response.status);
      const { records } = await store.readLog(id);
      const recorded = records.filter(r => r.kind === 'item/output').map(r => r.payload.item);
      const start = recorded.findIndex(item => item.type === 'function_call');
      assert.deepEqual(recorded.slice(start, start + expected.length), expected);
      if (scenario !== 'trailing text') portableItems(recorded, 'responses', undefined, undefined, true);
      if (scenario === 'mixed' || scenario === 'trailing text') {
        assert.deepEqual(requestItems(h).slice(-expected.length), expected);
        assert.deepEqual(runtime.stateFor(id).turn.toolContinuation.filter(isToolOutput), expected.filter(isToolOutput));
      }
      const live = runtime.snapshot(id);
      assert.equal(live.price.components.history, estimateItems(live.items));
      runtime.forget(id);
      const { parsed } = await runtime.load(id);
      if (event !== 'response.completed') {
        const process = conversationFromRecords(parsed.records).find(row => row.kind === 'process');
        assert.equal(process.steps.find(step => step.callId === known.call_id).call.status, 'cancelled');
      }
      assert.equal((await runtime.send(id, 'Next')).status, 'complete');
      assert.deepEqual(toolItems(requestItems(h)), toolItems(expected));
      if (scenario === 'trailing text') {
        assert.equal((await runtime.configure(id, { model: 'three' })).error.code, 'HISTORY_INCOMPATIBLE');
        const chat = [{ role: 'assistant', tool_calls: [{ id: 'read', function: { name: known.name, arguments: known.arguments } }] },
          { role: 'assistant', content: 'Reading' }, { role: 'tool', tool_call_id: 'read', content: 'file contents' }];
        assert.throws(() => portableItems(chat, 'chat-completions'), /HISTORY_INCOMPATIBLE/);
      }
    }
  });
}

for (const protocol of ['responses', 'chat-completions']) {
  const { userMessage, assistantMessage } = protocolFor({ protocol });
  const calls = (...items) => protocol === 'responses' ? items : [{ role: 'assistant', content: null,
    tool_calls: items.map(item => ({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } })) }];
  const result = (call, text) => protocol === 'responses' ? outputFor(call, text) : { role: 'tool', tool_call_id: call.call_id, content: text };
  const outputRecords = items => items.map(item => ['item/output', { item, tool: true }]);
  const started = turnId => [['turn/started', { turnId, question: turnId }], ['item/input', { items: [userMessage(turnId)] }]];
  const first = fileCall('first', 'first.md'), lost = fileCall('shared', 'lost.md'), later = fileCall('shared', 'later.md');
  const real = result(first, 'first result'), missing = result(lost, unexecuted);
  for (const switched of [false, true]) {
    test(`${protocol}: recovery closes a partially written tool batch once (switched=${switched})`, async () => {
      const h = await toolSession(protocol, switched);
      const { runtime, id, store } = h;
      const batch = [...calls(first, lost), real];
      declare(h, ...started('crash'), ...outputRecords(batch));
      runtime.forget(id);
      assert.equal((await runtime.recover(id)).status, 'interrupted');
      assert.deepEqual(toolItems(runtime.snapshot(id).items), [...batch, missing]);
      assert.equal((await runtime.recover(id)).status, 'clean');
      runtime.forget(id);
      const { parsed } = await runtime.load(id);
      assert.deepEqual(parsed.records.slice(-2).map(r => r.payload.item ?? r.payload.state), [missing, 'interrupted']);
      const restored = runtime.snapshot(id).toolGroups.flatMap(group => group.calls);
      assert.equal(restored.find(call => call.callId === lost.call_id).status, 'cancelled');
      assert.equal(restored.find(call => call.callId === first.call_id).status, 'complete');
      assert.equal((await runtime.send(id, 'Next')).status, 'complete');
      assert.deepEqual(toolItems(requestItems(h)), [...batch, missing]);
      assert.equal((await store.readLog(id)).records.filter(r => r.payload.state === 'interrupted').length, 1);
    });

    test(`${protocol}: replay and compaction repair only the earlier use of an id (switched=${switched})`, async () => {
      const h = await toolSession(protocol, switched);
      const { runtime, id, store, files } = h;
      const path = store.adapterPathFor(id);
      const next = [...calls(later), result(later, 'later result')];
      declare(h, ...started('old'), ...outputRecords(calls(first, lost)), ...outputRecords([real]),
        ['turn/finished', { turnId: 'old', state: 'failed' }], ...started('new'),
        ...outputRecords([...next, assistantMessage('long answer '.repeat(300))]), ['turn/finished', { turnId: 'new', state: 'complete' }]);
      const before = files.get(path);
      runtime.forget(id);
      await runtime.load(id);
      const snapshot = runtime.snapshot(id);
      assert.deepEqual(toolItems(snapshot.items), [...calls(first, lost), real, ...next]);
      assert.equal(snapshot.price.components.history, estimateItems([...snapshot.items, missing]));
      assert.equal((await runtime.configure(id, { model: 'three' })).error.code, 'HISTORY_INCOMPATIBLE');
      assert.equal(files.get(path), before);
      const projected = [...calls(first, lost), missing, real, ...next];
      assert.equal((await runtime.send(id, 'Keep this turn')).status, 'complete');
      assert.deepEqual(toolItems(requestItems(h)), projected);
      runtime.stateFor(id).officialUnsupported = true;
      assert.equal((await runtime.compactNow(id)).status, 'committed');
      assert.deepEqual(toolItems(requestItems(h)), projected);
      assert.ok(files.get(path).startsWith(before));
      runtime.forget(id);
      const { state } = await runtime.load(id);
      assert.deepEqual(state.compactedItems, state.items.slice(snapshot.items.length));
      assert.equal((await runtime.send(id, 'After compaction')).status, 'complete');
      assert.deepEqual(toolItems(requestItems(h)), []);
    });
  }
}

test('recovery leaves a call followed by text alone on disk and repairs it only for replay', async () => {
  const h = await toolSession('responses', true);
  const { runtime, id, store } = h;
  const last = fileCall('last', 'last.md');
  declare(h, ['turn/started', { turnId: 'cut' }], ['item/output', { item: known }], ['item/output', { item: between }],
    ['item/output', { item: last }]);
  assert.equal((await runtime.recover(id)).status, 'interrupted');
  assert.deepEqual((await store.readLog(id)).records.slice(-5).map(r => r.payload.item ?? r.payload.state),
    [known, between, last, outputFor(last, unexecuted), 'interrupted']);
  assert.equal((await runtime.send(id, 'Continue')).status, 'complete');
  const items = requestItems(h);
  const index = items.findIndex(item => item.type === 'function_call');
  assert.deepEqual(items.slice(index, index + 5), [known, outputFor(known, unexecuted), between, last, outputFor(last, unexecuted)]);
});

test('recovery never appends a second result after another batch reused the missing id', async () => {
  const h = await toolSession('responses', true);
  const { runtime, id } = h;
  const reused = fileCall('read', 'second.md'), sibling = fileCall('other', 'sibling.md');
  const batch = [known, sibling, outputFor(sibling, 'sibling contents'), reused, outputFor(reused, 'second contents')];
  declare(h, ['turn/started', { turnId: 'crash' }], ...batch.map(item => ['item/output', { item, tool: true }]));
  assert.equal((await runtime.recover(id)).status, 'interrupted');
  runtime.forget(id);
  await runtime.load(id);
  assert.deepEqual(toolItems(runtime.snapshot(id).items), batch);
  assert.equal((await runtime.send(id, 'Continue')).status, 'complete');
  assert.deepEqual(toolItems(requestItems(h)), [known, outputFor(known, unexecuted), ...batch.slice(1)]);
});

const features = ['session/features', { features: ['branch', 'tool-v2'], minVersion: '1.2.0' }];

test('read-only storage rejects every log write before tail repair and still allows export, import and deletion', async () => {
  const h = await setup();
  const { store, id, files } = h;
  await store.rename(id, 'Original');
  declare(h, features, ['session/features', { features: ['third'], minVersion: '1.3.0' }]);
  const path = store.adapterPathFor(id);
  files.set(path, files.get(path) + '{"torn":');
  const before = files.get(path);
  const log = await store.readLog(id);
  assert.equal(isSupportedSession(log), true);
  assert.deepEqual(log.unknownFeatures, [
    { name: 'branch', minVersion: '1.2.0' }, { name: 'tool-v2', minVersion: '1.2.0' }, { name: 'third', minVersion: '1.3.0' },
  ]);
  for (const kind of require('../src/quick-ask/sessions').KNOWN_RECORD_KINDS) {
    await assert.rejects(store.append(id, kind, {}), /read-only/, kind);
  }
  await assert.rejects(store.rename(id, 'New'), /read-only/);
  let processed = false;
  const process = h.adapter.process;
  h.adapter.process = (...args) => { processed = true; return process(...args); };
  for (const kind of ['session/withdrawn', 'session/configured']) await assert.rejects(store.commitEdit(id, kind, {}));
  assert.equal(processed, false);
  assert.equal(files.get(path), before);
  assert.equal((await store.rebuildIndex()).sessions[0].title, 'Original');
  const exported = buildExport({ sessions: [{ id, ...log }] });
  await store.importSession({ ...exported.sessions[0], id: 'copy', title: 'New' });
  assert.deepEqual((await store.readLog('copy')).records, log.records);
  await store.delete(id);
  assert.equal(files.has(path), false);
});

test('read-only runtime refuses sending, draft controls, editing, compaction and tracking before side effects', async () => {
  const h = await setup();
  const { runtime, store, id, requests } = h;
  await runtime.send(id, 'old', { editDraft: draft('old'), additions: [{ kind: 'file', path: 'a.md', text: 'original' }] });
  declare(h, features);
  const { state } = await runtime.load(id);
  assert.equal(runtime.snapshot(id).readOnly, true);
  assert.equal(runtime.canEdit(id), false);
  const log = (await store.readLog(id)).validText;
  requests.length = 0;
  const writes = [];
  store.append = store.commitEdit = (...args) => { writes.push(args); throw Error('unexpected write'); };
  assert.equal(runtime.reserveSend(id), null);
  assert.equal((await runtime.send(id, 'new')).status, 'read-only');
  assert.equal((await runtime.withdraw(id)).status, 'read-only');
  for (const patch of [{ systemPrompt: 'other' }, { model: 'two' }, { baseUrl: 'https://other.test' }])
    assert.equal((await runtime.configure(id, patch)).status, 'read-only');
  const task = state.task;
  assert.equal((await runtime.compactNow(id)).status, 'read-only');
  assert.equal(state.task, task);
  assert.equal((await runtime.compactSession(state)).status, 'read-only');
  assert.equal((await runtime.pricePendingRequest(state, { question: 'new' })).blocked, true);
  const search = runtime.searchEnabled(id), effort = runtime.reasoningEffort(id), revision = runtime.searchRevision(id);
  await runtime.setSearchEnabled(id, !search);
  runtime.setReasoningEffort(id, 'low');
  assert.equal(runtime.searchEnabled(id), search);
  assert.equal(runtime.searchRevision(id), revision);
  assert.equal(runtime.reasoningEffort(id), effort);
  const tracker = h.trackers.get(id);
  const tracked = tracker.trackedFiles();
  assert.equal(tracked[0].path, 'a.md');
  assert.equal(await tracker.mutationsForSend(), false);
  tracker.modifiedFile('a.md');
  tracker.reconcile([{ path: 'a.md', text: '**original**' }]);
  tracker.applyFullFileResult('a.md', 'changed');
  tracker.renamedFile('a.md', 'b.md');
  tracker.deletedFile('a.md');
  tracker.removedFile('a.md');
  tracker.stageFile('c.md', 'staged');
  tracker.acceptTurn([{ kind: 'file', path: 'new.md', text: 'new' }]);
  assert.deepEqual(tracker.trackedFiles(), tracked);
  assert.deepEqual(tracker.allowlist(), ['a.md']);
  assert.deepEqual(writes, []);
  assert.deepEqual(requests, []);
  assert.equal((await store.readLog(id)).validText, log);
  runtime.forget(id);
});

test('a synced declaration blocks edits and recovery even with unfinished provider and compaction records', async () => {
  const h = await setup();
  const { runtime, store, id } = h;
  declare(h, features);
  assert.equal((await runtime.configure(id, { systemPrompt: 'changed' })).status, 'read-only');
  declare(h, ['turn/started', { turnId: 'open' }], ['turn/response-created', { turnId: 'open', responseId: 'remote' }],
    ['compaction/start', {}]);
  const { records } = await store.readLog(id);
  let retrieved = false;
  store.append = () => assert.fail('recovery must not append');
  assert.equal((await runtime.recover(id, { retrieve() { retrieved = true; } })).status, 'read-only');
  await runtime.closeInterruptedCompaction(id, records);
  assert.equal(retrieved, false);
  assert.equal(runtime.runningTurns(), 0);
  assert.equal((await store.readLog(id)).records.length, records.length);
});

test('a declared future tool format opens for display even if the old request projection would reject it', async () => {
  const h = await setup();
  declare(h, features, ['item/output', { item: { type: 'function_call', call_id: 'one' } }],
    ['item/output', { item: { type: 'future_result' } }],
    ['session/configured', { portable: true, config: { ...config, model: 'other' } }]);
  await h.runtime.load(h.id);
  assert.equal(h.runtime.snapshot(h.id).readOnly, true);
});

test('a foreign opaque item cannot signal an earlier summary or shift the retained compaction tail', async () => {
  const { runtime, store, id, requests } = await setup('chat-completions');
  const { userMessage, assistantMessage } = require('../src/quick-ask/protocol').protocolFor({ protocol: 'chat-completions' });
  await store.append(id, 'item/input', { item: userMessage('old '.repeat(500)) });
  await store.append(id, 'item/output', { item: { type: 'future', content: '<compacted-summary>opaque' } });
  await store.append(id, 'item/output', { item: assistantMessage('old answer') });
  assert.equal((await runtime.configure(id, { model: 'two' })).status, 'committed');
  await store.append(id, 'item/input', { item: userMessage('recent') });
  const { state } = await runtime.load(id);
  const result = await runtime.compactSession(state, { fallbackOnly: true });
  assert.equal(result.status, 'committed');
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body.messages), /opaque|An earlier compacted summary/);
  assert.deepEqual((await runtime.load(id)).state.compactedItems, [userMessage('recent')]);
  runtime.forget(id);
});

test('edited sessions price the next question with the current model window, including after reload', async () => {
  const h = await searchSetup('chat-completions');
  const target = modelChoices(h.settings.quickAsk, 'chat-completions').find(choice => choice.profileId === 'second');
  assert.equal((await h.runtime.configure(h.id, target.config)).status, 'committed');
  const model = h.second.models[0];
  model.protocol = 'responses';
  model.contextWindowTokens = 17000;
  const ask = () => h.runtime.send(h.id, 'question '.repeat(2000));
  assert.equal((await ask()).status, 'capacity');
  await h.reload();
  assert.equal((await ask()).status, 'capacity');
  assert.equal(h.requests.length, 0);
  model.contextWindowTokens = 64000;
  assert.equal((await ask()).status, 'complete');
  assert.equal(h.requests[0].url, 'https://second.test/v1/chat/completions');
  assert.equal(h.runtime.snapshot(h.id).turnConfig.contextWindowTokens, 64000);
  assert.equal(h.runtime.snapshot(h.id).config.contextWindowTokens, 200000);
  model.contextWindowTokens = null;
  assert.equal(h.runtime.snapshot(h.id).price.components.reserve, 0);
  await h.reload();
  assert.equal((await ask()).status, 'complete');
  assert.equal(h.runtime.snapshot(h.id).turnConfig.contextWindowTokens, null);
});

test('a cleared window stays fixed from staging through the tool continuation', async () => {
  const h = await searchSetup('responses');
  const model = h.first.models[0];
  model.contextWindowTokens = null;
  const reservation = h.runtime.reserveSend(h.id);
  model.contextWindowTokens = 64000;
  const reserves = [];
  h.reply(() => {
    reserves.push(h.runtime.snapshot(h.id).price.components.reserve);
    return reserves.length === 1 ? webSearchCall('responses') : answer('responses');
  });
  try {
    assert.equal((await h.runtime.send(h.id, 'Question', { reservation, webSearch: false })).status, 'complete');
  } finally {
    reservation.release();
  }
  assert.deepEqual(reserves, [0, 0]);
  assert.equal(h.runtime.snapshot(h.id).price.components.reserve, 16384);
  assert.equal((await h.runtime.send(h.id, 'Next')).status, 'complete');
  const { records } = await h.store.readLog(h.id);
  assert.deepEqual(records.filter(r => r.kind === 'turn/started').map(r => r.payload.config.contextWindowTokens), [null, 64000]);
});
