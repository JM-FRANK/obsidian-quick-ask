// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { QuickAskSessionStore, replayRecords, parseLog } = require('../src/quick-ask/sessions');
const { createConversation } = require('../src/quick-ask/conversation');
const { buildExport, parseExport, createPreservedCopy } = require('../src/quick-ask/portability');

const mixed = 'mixed-protocols-v1';
const protocols = { R: 'responses', C: 'chat-completions', M: 'anthropic-messages' };
const endpoint = { R: '/responses', C: '/chat/completions', M: '/messages' };
const connection = (p, key = 'a') => ({ protocol: protocols[p], baseUrl: 'https://' + key + '.test/v1',
  secretId: 'key-' + key, model: 'model-' + key, contextWindowTokens: 200000 });
const name = 'get-full-file', input = { path: 'a.md' }, args = JSON.stringify(input);
const image = 'data:image/png;base64,YWJj';
const data = value => 'data: ' + JSON.stringify(value) + '\n\n';

// Script one generation at a time. Only the real tool executor can supply the note.
const read = { id: 'call_read', name, input };
function reply(p, text, { calls = [], thought, refusal = false, usage } = {}) {
  const tool = calls.length > 0;
  const id = 'call_read';
  if (p === 'R') {
    const output = [];
    if (thought) output.push({ type: 'reasoning', id: 'rs', encrypted_content: 'cipher-' + thought,
      summary: [{ type: 'summary_text', text: thought }] });
    if (text) output.push({ type: 'message', role: 'assistant', phase: tool ? 'commentary' : 'final_answer',
      content: [refusal ? { type: 'refusal', refusal: text } : { type: 'output_text', text }] });
    calls.forEach((call, i) => output.push({ type: 'function_call', id: 'fc_' + i, call_id: call.id,
      name: call.name, arguments: call.arguments ?? JSON.stringify(call.input) }));
    return data({ type: 'response.created', response: { id } }) + data({ type: 'response.completed', response: { id, output, usage } });
  }
  if (p === 'C') {
    const delta = { role: 'assistant', ...(refusal ? { refusal: text } : { content: text }), reasoning_content: thought };
    if (tool) delta.tool_calls = calls.map((call, index) => ({ index, type: 'function', id: call.id,
      function: { name: call.name, arguments: call.arguments ?? JSON.stringify(call.input) } }));
    return data({ usage, choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] }) + 'data: [DONE]\n\n';
  }
  const blocks = [];
  if (thought) blocks.push({ type: 'thinking', thinking: thought, signature: 'signed-' + thought });
  if (text) blocks.push({ type: 'text', text });
  for (const call of calls) blocks.push({ type: 'tool_use', ...call });
  return data({ type: 'message_start', message: { id } })
    + blocks.map((content_block, index) => data({ type: 'content_block_start', index, content_block })
      + data({ type: 'content_block_stop', index })).join('')
    + data({ type: 'message_delta', usage, delta: { stop_reason: refusal ? 'refusal' : tool ? 'tool_use' : 'end_turn',
      stop_details: refusal ? { explanation: 'DisplayOnly' } : undefined } }) + data({ type: 'message_stop' });
}

async function fixture(p) {
  const files = new Map(), writes = [], requests = [], queue = [];
  const config = connection(p);
  const f = { writes, requests, queue, settings: { ...config } };
  function save(path, raw) {
    if (path.endsWith('.jsonl')) {
      writes.push(raw);
      if (f.fail) throw Error('offline write failed');
    }
    files.set(path, raw);
  }
  const dataAdapter = {
    exists: async path => files.has(path), mkdir: async () => {}, read: async path => files.get(path),
    list: async () => ({ files: [...files.keys()].filter(path => path.endsWith('.jsonl')) }),
    write: save, append: (path, text) => save(path, files.get(path) + text),
    process: (path, update) => save(path, update(files.get(path))),
  };
  const scheduler = { now: () => 1, delay: (ms, fn) => setTimeout(fn, ms), cancelDelay: clearTimeout,
    frame: fn => setTimeout(fn, 0), cancelFrame: clearTimeout };
  const store = new QuickAskSessionStore({ pluginData: { dataAdapter }, scheduler });
  const { id } = await store.createSession({ config });
  const path = store.adapterPathFor(id);
  const environment = { scheduler, secrets: { resolve: key => key },
    vault: { normalizePath: s => s, readText: async path => path === input.path ? 'NoteResult' : null },
    images: { readForSend: async paths => f.missing ? [] : paths.map(path => ({ path, sha256: 'a'.repeat(64), size: 3, url: image })) },
    network: { AbortController, async fetch(url, { body }) {
      requests.push({ url, body: JSON.parse(body) });
      const next = queue.shift();
      return typeof next === 'string' ? { status: 200, body: [next] } : next;
    } } };
  f.network = environment.network;
  const runtime = createConversation({ environment, sessionStore: store, getSettings: () => ({ quickAsk: f.settings }),
    tracker: { allowlist: () => [input.path], trackedFiles: () => [], acceptTurn() {}, rejectTurn() {}, mutationsForSend: () => [] } });
  async function reopen(key = id) {
    runtime.forget(key);
    await runtime.load(key);
  }
  await reopen();
  async function change(target) {
    const result = await runtime.configure(id, target);
    assert.equal(result.status, 'committed', 'configure: ' + (result.error?.code ?? result.status));
  }
  async function ask(target, question = 'NextQuestion', options = {}, key = id) {
    const wire = Object.keys(protocols).find(k => protocols[k] === target.protocol);
    const start = requests.length;
    const batches = options.batches ?? (options.tool ? [[read]] : []);
    for (const calls of batches) queue.push(reply(wire, 'ProgressText', { calls, thought: 'FirstThought' }));
    queue.push(reply(wire, options.text ?? 'FinalText', { thought: options.thought, refusal: options.refusal, usage: options.usage }));
    const result = await runtime.send(key, question, { images: options.images ?? (batches.length ? ['a.png'] : []), editDraft: options.draft });
    assert.equal(result.status, wire === 'M' && options.refusal ? 'incomplete' : 'complete', JSON.stringify(result.error));
    if (wire === 'M' && options.refusal) assert.equal(result.refusalExplanation, 'DisplayOnly');
    assert.equal(requests.length - start, batches.length + 1);
    for (const { url, body } of requests.slice(start)) {
      assert.equal(url, target.baseUrl + endpoint[wire]);
      assert.equal(body.model, target.model);
    }
    return requests[start].body;
  }
  async function first() {
    await ask(config, 'FirstQuestion', { tool: true });
    const continuation = requests.at(-1).body;
    assert.deepEqual(history(p, continuation, true).slice(-5), [...toolPrefix, 'NoteResult']);
    return nativePrefix(continuation);
  }
  return Object.assign(f, { runtime, store, id, ask, change, reopen, first, log: () => store.readLog(id),
    raw: () => files.get(path), replace: lines => files.set(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n') });
}

// Compare the original question through the tool result, excluding the
// moving Messages cache breakpoint and the request's instructions.
function nativePrefix(body) {
  const items = body.input ?? body.messages;
  const at = marker => items.findIndex(i => JSON.stringify(i).includes(marker));
  return JSON.stringify(items.slice(at('FirstQuestion'), at('NoteResult') + 1),
    (key, value) => key === 'cache_control' ? undefined : value);
}

// Read the actual wire format independently of the production projections.
function history(p, body, native = false) {
  const items = p === 'R' ? body.input : body.messages;
  assert.ok(Array.isArray(items));
  assert.equal(p === 'R' ? body.messages : body.input, undefined);
  const raw = JSON.stringify(body);
  assert.doesNotMatch(raw, /"anthropic_[^"]*"|DisplayOnly|refusalExplanation|SecondThought/);
  if (p !== 'R') assert.doesNotMatch(raw, /"output_text"/);
  if (!native) {
    assert.doesNotMatch(raw, /FirstThought|encrypted_content|signature|reasoning_content|"type":"(reasoning|thinking|redacted_thinking)"/);
    assert.doesNotMatch(JSON.stringify(items), /"(thinking|reasoning|replay|origin)":/);
  }
  const events = [];
  let pending;
  function call(id, tool, params) {
    assert.equal(pending, undefined);
    assert.ok(typeof id === 'string' && id.length);
    assert.equal(tool, name);
    assert.deepEqual(p === 'M' ? params : JSON.parse(params), input);
    pending = id;
    events.push('call');
  }
  function result(id, value) {
    assert.ok(pending);
    assert.equal(id, pending);
    assert.equal(events.at(-1), 'call');
    pending = undefined;
    assert.equal(typeof value, 'string');
    events.push(...(value.match(/NoteResult|TOOL_OUTCOME_UNKNOWN/g) ?? []));
  }
  function picture(role, url) {
    assert.equal(role, 'user');
    assert.equal(url, image);
    events.push('image');
  }
  for (const item of items) {
    const { type, role, content } = item;
    if (p === 'R') {
      if (native && type === 'reasoning') continue;
      if (type === 'function_call') { call(item.call_id, item.name, item.arguments); continue; }
      if (type === 'function_call_output') { result(item.call_id, item.output); continue; }
      assert.equal(type, 'message');
    } else assert.equal(type, undefined);
    if (p === 'C' && role === 'tool') { result(item.tool_call_id, content); continue; }
    assert.ok((p === 'M' ? ['user', 'assistant'] : ['user', 'assistant', 'system', 'developer']).includes(role));
    if (p !== 'C') assert.ok(Array.isArray(content));
    if (pending) assert.equal(p === 'M' && content[0]?.type, 'tool_result');
    const text = value => {
      assert.equal(typeof value, 'string');
      for (const [marker] of value.matchAll(/\b\w+Question|\b\w+Text|ReadableSummary/g)) events.push(role + ':' + marker);
    };
    if (typeof content === 'string') text(content);
    else for (const block of content ?? []) {
      const t = block.type;
      if (p === 'R' && t === 'input_image') picture(role, block.image_url);
      else if (p === 'C' && t === 'image_url') picture(role, block.image_url.url);
      else if (p === 'M' && t === 'image') {
        assert.equal(block.source.type, 'base64');
        picture(role, 'data:' + block.source.media_type + ';base64,' + block.source.data);
      } else if (p === 'M' && t === 'tool_use') {
        assert.equal(role, 'assistant');
        call(block.id, block.name, block.input);
      } else if (p === 'M' && t === 'tool_result') {
        assert.equal(role, 'user');
        assert.equal(block, content[0]);
        result(block.tool_use_id, block.content);
      } else if (p === 'M' && native && t === 'thinking') continue;
      else if (p !== 'M' && t === 'refusal') text(block.refusal);
      else {
        assert.equal(t, p === 'R' ? role === 'assistant' ? 'output_text' : 'input_text' : 'text');
        text(block.text);
      }
    }
    if (item.refusal) {
      assert.equal(p, 'C');
      text(item.refusal);
    }
    if (item.tool_calls) {
      assert.equal(p, 'C');
      assert.equal(role, 'assistant');
      for (const tool of item.tool_calls) {
        assert.equal(tool.type, 'function');
        call(tool.id, tool.function.name, tool.function.arguments);
      }
    }
  }
  assert.equal(pending, undefined);
  return events;
}

const toolPrefix = ['user:FirstQuestion', 'image', 'assistant:ProgressText', 'call'];
const firstTurn = [...toolPrefix, 'NoteResult', 'assistant:FinalText'];
const next = 'user:NextQuestion';
function checkFirst(p, body, native = false, tail = [next]) {
  assert.deepEqual(history(p, body, native), [...firstTurn, ...tail]);
  for (const token of ['FirstQuestion', 'YWJj', 'NoteResult', 'FinalText'])
    assert.equal(JSON.stringify(body).split(token).length - 1, 1, token);
  if (!native) return;
  const items = body.input ?? body.messages;
  if (p === 'R') {
    const reasoning = items.find(i => i.type === 'reasoning');
    assert.equal(reasoning.encrypted_content, 'cipher-FirstThought');
    assert.equal(reasoning.summary[0].text, 'FirstThought');
    assert.deepEqual(items.filter(i => i.role === 'assistant').slice(0, 2).map(i => i.phase), ['commentary', 'final_answer']);
  } else {
    const assistant = items.find(i => i.role === 'assistant');
    if (p === 'C') assert.equal(assistant.reasoning_content, 'FirstThought');
    else assert.deepEqual(assistant.content[0], { type: 'thinking', thinking: 'FirstThought', signature: 'signed-FirstThought' });
  }
}

for (const a of Object.keys(protocols)) {
  for (const b of Object.keys(protocols)) {
    const same = a === b, route = a + ' → ' + b;
    const target = connection(b, 'b');
    for (const onlyProtocol of same ? [false] : [false, true]) {
      test(route + (onlyProtocol ? ' changes only protocol' : ' converts the full turn'), async () => {
        const f = await fixture(a);
        await f.first();
        const to = onlyProtocol ? connection(b) : target;
        await f.change(onlyProtocol ? { protocol: to.protocol } : to);
        checkFirst(b, await f.ask(to));
      });
    }
    test(route + ' → ' + a + ' restores native replay live and reopened', async () => {
      const f = await fixture(a);
      const prefix = await f.first();
      await f.change(target);
      checkFirst(b, await f.ask(target, 'SecondQuestion', { text: 'SecondText', thought: 'SecondThought' }), false, ['user:SecondQuestion']);
      await f.change(connection(a));
      const tail = ['user:SecondQuestion', 'assistant:SecondText', next];
      const live = await f.ask(connection(a), 'NextQuestion', { text: 'ThirdText' });
      checkFirst(a, live, true, tail);
      assert.equal(nativePrefix(live), prefix);
      await f.reopen();
      const reopened = await f.ask(connection(a), 'ReopenedQuestion');
      checkFirst(a, reopened, true, [...tail, 'assistant:ThirdText', 'user:ReopenedQuestion']);
      assert.equal(nativePrefix(reopened), prefix);
    });
  }
}

// An edit raises the header's schema and leaves everything else in place.
function assertKept(raw, before) {
  const cut = before.indexOf('\n'), header = JSON.parse(before.slice(0, cut));
  const edited = { responses: 3, 'chat-completions': 4, 'anthropic-messages': 5 }[header.config.protocol ?? 'responses'];
  assert.deepEqual(JSON.parse(raw.slice(0, raw.indexOf('\n'))), { ...header, schemaVersion: edited });
  assert.ok(raw.slice(raw.indexOf('\n')).startsWith(before.slice(cut)));
}

const declaresMixed = r => r.kind === 'session/features' && r.payload.features.includes(mixed);
for (const [a, b] of [['R', 'C'], ['C', 'M'], ['M', 'R']]) {
  test(a + ' → ' + b + ' commits one declaration with the first edit and keeps the initial configuration', async () => {
    const f = await fixture(a);
    await f.ask(connection(a));
    const before = f.raw();
    assert.ok(!before.includes(mixed));
    f.writes.length = 0;
    await f.change({ protocol: protocols[b] });
    assert.deepEqual(f.writes, [f.raw()]);
    assertKept(f.raw(), before);
    const suffix = f.raw().slice(before.length).trim().split('\n').map(JSON.parse);
    const declaration = suffix.find(declaresMixed);
    assert.ok(declaration?.payload.minVersion);
    assert.ok(declaration.seq < suffix.at(-1).seq);
    assert.equal(suffix.at(-1).kind, 'session/configured');
    assert.equal(suffix.at(-1).payload.config.protocol, protocols[b]);
    assert.equal(suffix.at(-1).payload.portable, true);
    await f.reopen();
    await f.change(connection(a));
    assert.equal((await f.log()).records.filter(declaresMixed).length, 1);
    assertKept(f.raw(), before);
  });

  for (const target of [a, b]) {
    const route = a + ' → ' + target, same = target === a, to = connection(target, 'b');
    test(route + ' failed edit leaves the log and native connection usable', async () => {
      const f = await fixture(a);
      await f.first();
      const before = f.raw();
      f.fail = true;
      f.writes.length = 0;
      const result = await f.runtime.configure(f.id, to);
      f.fail = false;
      assert.equal(result.status, 'failed');
      assert.equal(f.raw(), before);
      const attempted = f.writes.slice();
      checkFirst(a, await f.ask(connection(a)), true);
      assert.equal(attempted.length, 1, 'no configuration write attempted: ' + result.error?.code);
      assert.ok(attempted[0].includes('session/configured'));
      assert.equal(attempted[0].includes(mixed), !same);
    });

    test(route + ' recovers a missing result before continuing', async () => {
      const f = await fixture(a);
      await f.first();
      const { header, records } = await f.log();
      const cut = records.findIndex(r => r.payload.event?.kind === 'result');
      assert.ok(cut > 0);
      f.replace([header, ...records.slice(0, cut)]);
      f.runtime.forget(f.id);
      assert.equal((await f.runtime.recover(f.id)).status, 'interrupted');
      await f.change(to);
      // Also exercise a delayed repair on the new connection, as when a
      // synced copy has the interrupted turn and switch but lacks the result.
      const log = await f.log();
      const remaining = log.records.filter(r => r.payload.event?.kind !== 'result');
      assert.equal(remaining.length, log.records.length - 1);
      f.replace([log.header, ...remaining.map((record, seq) => ({ ...record, seq }))]);
      await f.runtime.recover(f.id);
      assert.equal((await f.log()).records.find(r => r.payload.recovered).payload.event.origin.protocol, protocols[a]);
      await f.reopen();
      assert.deepEqual(history(target, await f.ask(to)), [...toolPrefix, 'TOOL_OUTCOME_UNKNOWN', next]);
    });

    test(route + ' preserves written refusal without provider explanation', async () => {
      const f = await fixture(a);
      await f.ask(connection(a), 'RefusedQuestion', { text: 'RefusedText', refusal: true });
      await f.change(to);
      assert.deepEqual(history(target, await f.ask(to)), ['user:RefusedQuestion', 'assistant:RefusedText', next]);
    });

    test(route + ' reloads, continues and round-trips the next request', async () => {
      const f = await fixture(a);
      await f.first();
      await f.change(to);
      await f.reopen();
      checkFirst(target, await f.ask(to, 'SecondQuestion', { text: 'SecondText' }), false, ['user:SecondQuestion']);
      const backup = buildExport({ sessions: [{ id: f.id, ...await f.log() }] });
      const parsed = parseExport(JSON.stringify(backup));
      assert.ok(parsed.ok);
      await f.store.importSession({ ...parsed.export.sessions[0], id: 'copy', title: 'Imported' });
      await f.reopen('copy');
      const original = await f.ask(to);
      checkFirst(target, original, false, ['user:SecondQuestion', 'assistant:SecondText', next]);
      assert.deepEqual(await f.ask(to, 'NextQuestion', {}, 'copy'), original);
    });

    for (const readable of [true, false]) {
      test(route + (readable ? ' uses a readable summary' : ' replaces a private checkpoint with full history'), async () => {
        const f = await fixture(a);
        await f.first();
        const range = { from: 0, to: f.runtime.snapshot(f.id).items.length - 1 };
        // Inject the stored checkpoint, even on protocols without a remote compact endpoint.
        const payload = readable ? { checkpoint: { framed: 'ReadableSummary' } }
          : { checkpoint: {}, providerOutput: [{ type: 'compaction', encrypted_content: 'PrivateCheckpoint' }] };
        await f.store.append(f.id, 'compaction/start', { range });
        await f.store.append(f.id, 'compaction/checkpoint', { range, ...payload });
        await f.store.append(f.id, 'compaction/end', { ok: true });
        await f.reopen();
        assert.equal(f.runtime.snapshot(f.id).compaction.active, true);
        if (readable) await f.ask(connection(a), 'TailQuestion', { text: 'TailText' });
        await f.change(to);
        const body = await f.ask(to);
        assert.doesNotMatch(JSON.stringify(body), /PrivateCheckpoint/);
        if (readable) assert.deepEqual(history(target, body), ['user:ReadableSummary', 'user:TailQuestion', 'assistant:TailText', next]);
        else checkFirst(target, body);
      });
    }
  }

  test(a + ' same-protocol logs keep their original records and features', async () => {
    const f = await fixture(a);
    await f.ask(connection(a));
    const before = await f.log();
    const features = a === 'M' ? ['neutral-history-v1', 'anthropic-messages-v1'] : ['neutral-history-v1'];
    assert.deepEqual(before.records.filter(r => r.kind === 'session/features').map(r => r.payload.features), [features]);
    await f.change(connection(a, 'b'));
    const after = await f.log();
    assert.deepEqual(after.records.slice(0, -1), before.records);
    assert.equal(after.records.at(-1).kind, 'session/configured');
    assert.deepEqual(after.header, { ...before.header, schemaVersion: { R: 3, C: 4, M: 5 }[a] });
    await f.reopen();
    assert.equal(f.raw(), after.validText);
  });
}

test('R → R replays the original turn source before and after the first protocol switch', async () => {
  const f = await fixture('R');
  const prefix = await f.first();
  const { header, records } = await f.log();
  // The old writer allowed a turn and its events to agree on another model.
  header.config.model = 'different-model';
  f.replace([header, ...records]);
  const before = f.raw();
  await f.reopen();
  checkFirst('R', await f.ask(header.config, 'SecondQuestion', { text: 'SecondText' }), false, ['user:SecondQuestion']);
  await f.change(connection('C'));
  await f.reopen();
  assertKept(f.raw(), before);
  await f.change(connection('R'));
  const body = await f.ask(connection('R'));
  checkFirst('R', body, true, ['user:SecondQuestion', 'assistant:SecondText', next]);
  assert.equal(nativePrefix(body), prefix);
});

for (const p of ['R', 'C']) {
  for (const mismatch of p === 'R' ? ['event origin'] : ['turn config', 'event origin']) {
    const wrongTurn = mismatch === 'turn config';
    test('R → ' + p + ' refuses a contradictory ' + mismatch, async () => {
      const f = await fixture('R');
      await f.ask(connection('R'), 'FirstQuestion');
      await f.change(connection(p, 'b'));
      await f.ask(connection(p, 'b'));
      await f.reopen();
      const { header, records } = await f.log();
      if (wrongTurn) {
        // The turn and its events agree with each other, but the edit never selected that connection.
        const edit = records.find(r => r.kind === 'session/configured').payload.config;
        edit.protocol = protocols.R;
      } else {
        records.findLast(r => r.kind === 'history/input').payload.event.origin.protocol = protocols[p === 'R' ? 'C' : 'R'];
      }
      f.replace([header, ...records]);
      await assert.rejects(f.reopen(), { code: 'HISTORY_INCOMPATIBLE' });
    });
  }
}

test('damaged JSON arguments block conversion and identify the second turn', async () => {
  const f = await fixture('R');
  await f.ask(connection('R'), 'WarmupQuestion');
  await f.first();
  const { header, records } = await f.log();
  const turn = records.findLast(r => r.kind === 'turn/started').payload;
  const call = records.flatMap(r => r.payload.event?.blocks ?? []).find(b => b.kind === 'call');
  assert.equal(call.args, args);
  call.args = '{"path":';
  f.replace([header, ...records]);
  await f.reopen();
  const before = f.raw(), config = f.runtime.snapshot(f.id).config;
  const result = await f.runtime.configure(f.id, connection('M', 'b'));
  assert.equal(result.status, 'failed');
  assert.equal(f.raw(), before);
  assert.deepEqual(f.runtime.snapshot(f.id).config, config);
  assert.deepEqual(result.error, { code: 'HISTORY_INCOMPATIBLE', turnId: turn.turnId, turnNumber: 2 });
});

for (const [a, b] of [['R', 'C'], ['C', 'R']]) {
  test(a + ' legacy prefix switches atomically and appends on ' + b + ' live and reopened', async () => {
    const f = await fixture(a);
    const { header } = await f.log();
    if (a === 'R') delete header.config.protocol;
    const item = a === 'R' ? { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'legacy' }] }
      : { role: 'user', content: 'legacy' };
    const legacy = { ...header.config };
    delete legacy.protocol;
    f.replace([header,
      { seq: 0, kind: 'turn/started', payload: { turnId: 'old', config: legacy } },
      { seq: 1, kind: 'item/input', payload: { item } },
      { seq: 2, kind: 'turn/finished', payload: { turnId: 'old', state: 'complete' } }]);
    await f.reopen();
    const before = f.raw();
    f.writes.length = 0;
    await f.change(connection(b));
    assert.deepEqual(f.writes, [f.raw()]);
    assertKept(f.raw(), before);
    const { records } = await f.log();
    assert.equal(records.at(-1).kind, 'session/configured');
    assert.deepEqual(records.filter(r => r.kind === 'session/features').flatMap(r => r.payload.features),
      ['neutral-history-v1', mixed]);
    await f.ask(connection(b), 'FirstQuestion');
    await f.reopen();
    await f.ask(connection(b), 'SecondQuestion');
    assert.deepEqual((await f.log()).records.filter(r => r.kind === 'history/input').map(r => r.payload.event.origin.protocol),
      [protocols[b], protocols[b]]);
    assertKept(f.raw(), before);
  });
}

test('a switch cannot precede its declaration, even if declared later', async () => {
  const f = await fixture('R');
  const { header, records } = await f.log();
  const edit = { seq: 1, kind: 'session/configured', payload: { config: connection('C'), portable: true } };
  const late = { seq: 2, kind: 'session/features', payload: { features: [mixed], minVersion: '1.2.0' } };
  for (const suffix of [[edit], [edit, late]]) {
    f.replace([header, ...records, ...suffix]);
    await assert.rejects(f.reopen(), { code: 'HISTORY_INCOMPATIBLE' });
    await assert.rejects(f.store.rename(f.id, 'blocked'));
  }
});

test('mixed sessions reject unknown protocols and validate discard and compaction against the active connection', async () => {
  const f = await fixture('R');
  await f.change(connection('M'));
  const { protocol, baseUrl, model, secretId } = connection('M');
  const discard = { origin: { protocol, baseUrl, model, secretId } };
  await assert.rejects(f.store.append(f.id, 'session/thinking-discarded', {}));
  await f.store.append(f.id, 'session/thinking-discarded', discard);
  await f.store.append(f.id, 'compaction/start', { range: { from: 0, to: -1 } });
  await f.store.append(f.id, 'compaction/end', { ok: false });
  await f.reopen();
  const { header, records } = await f.log();
  const start = records.find(r => r.kind === 'compaction/start');
  assert.equal(start.payload.producer.protocol, protocols.M);
  await f.change(connection('R'));
  const before = f.raw();
  await assert.rejects(f.store.append(f.id, 'session/thinking-discarded', {}));
  await assert.rejects(f.store.append(f.id, 'session/thinking-discarded', discard));
  assert.equal((await f.runtime.configure(f.id, { protocol: 'unknown' })).status, 'failed');
  assert.equal(f.raw(), before);
  start.payload.producer.protocol = protocols.R;
  f.replace([header, ...records]);
  await assert.rejects(f.reopen(), { code: 'HISTORY_INCOMPATIBLE' });
  const edit = records.find(r => r.kind === 'session/configured');
  edit.payload.config.protocol = 'unknown';
  f.replace([header, ...records.slice(0, edit.seq + 1)]);
  await assert.rejects(f.reopen(), { code: 'HISTORY_INCOMPATIBLE' });
});

test('protocol alone changes identity and switch markers, absent means Responses', () => {
  const { changedConnection, connectionKey } = require('../src/quick-ask/session-editing');
  const { switchEntries } = require('../src/quick-ask/session-switch');
  const old = connection('R');
  delete old.protocol;
  for (const p of ['R', 'C', 'M']) {
    const config = connection(p);
    assert.equal(changedConnection(old, config), p !== 'R');
    assert.equal(connectionKey(old) === connectionKey(config), p === 'R');
    assert.equal(switchEntries({ config: old }, { config }).length, p === 'R' ? 0 : 1);
  }
});

test('removing a model keeps the profile search mode and hidden efforts for existing sessions', () => {
  const { providerSearchMode } = require('../src/quick-ask/provider-profiles');
  const { providerReasoningEfforts } = require('../src/quick-ask/provider-adapter');
  const config = { ...connection('R'), providerProfileId: 'one' };
  const saved = { providerProfiles: [{ id: 'one', baseUrl: config.baseUrl, secretId: config.secretId,
    searchMode: 'independent', hiddenReasoningEfforts: ['low'], models: [{ id: 'other', protocol: protocols.C }] }] };
  assert.equal(providerSearchMode(config, saved), 'independent');
  assert.ok(!providerReasoningEfforts(config, saved).includes('low'));
});

test('unknown event kinds are skipped even when they use a different origin format', async () => {
  const f = await fixture('R');
  const { header, records, nextSeq } = await f.log();
  const event = { kind: 'future', origin: { provider: 'future' } };
  f.replace([header, ...records, { seq: nextSeq, kind: 'history/output', payload: { event } }]);
  const before = f.raw();
  await f.reopen();
  assert.deepEqual(history('R', await f.ask(connection('R'))), [next]);
  assert.ok(f.raw().startsWith(before));
});

test('a stale turn cannot be appended after a switch, even at the same endpoint', async () => {
  const f = await fixture('R');
  await f.change(connection('C'));
  const before = f.raw();
  for (const kind of ['turn/started', 'turn/finished']) {
    for (const config of [connection('R'), { ...connection('C'), model: 'different-model' }]) {
      await assert.rejects(f.store.append(f.id, kind, { turnId: 'old', config }), { code: 'HISTORY_INCOMPATIBLE' });
      assert.equal(f.raw(), before);
    }
  }
});

function toolBatches(p, body) {
  const items = body.input ?? body.messages;
  const batches = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let ids, results;
    if (p === 'R' && item.type === 'function_call') {
      ids = [item.call_id];
      while (items[i + 1]?.type === 'function_call') ids.push(items[++i].call_id);
      results = ids.map(id => {
        const result = items[++i];
        assert.equal(result.type, 'function_call_output');
        assert.equal(result.call_id, id);
        return result.output;
      });
    } else if (p === 'C' && item.tool_calls) {
      assert.equal(item.role, 'assistant');
      ids = item.tool_calls.map(c => c.id);
      results = ids.map(id => {
        const result = items[++i];
        assert.equal(result.role, 'tool');
        assert.equal(result.tool_call_id, id);
        return result.content;
      });
    } else if (p === 'M' && item.content.some(b => b.type === 'tool_use')) {
      assert.equal(item.role, 'assistant');
      ids = item.content.filter(b => b.type === 'tool_use').map(b => b.id);
      const result = items[++i];
      assert.equal(result.role, 'user');
      assert.deepEqual(result.content.map(b => b.tool_use_id), ids);
      results = result.content.map(b => b.content);
    } else continue;
    batches.push({ ids, results });
  }
  return batches;
}

for (const a of Object.keys(protocols)) for (const b of Object.keys(protocols)) {
  const from = connection(a), to = connection(b, 'b');
  test(a + ' → ' + b + ' pairs reused ids across batches, connections and a switch back', async () => {
    const f = await fixture(a);
    const twice = { batches: [[read], [read]] };
    await f.ask(from, 'FirstQuestion', twice);
    await f.change(to);
    const foreign = toolBatches(b, await f.ask(to, 'SecondQuestion', twice));
    function check(batches) {
      assert.equal(batches.length, 2);
      for (const { ids, results } of batches) {
        assert.equal(ids.length, 1);
        assert.match(ids[0], /^[A-Za-z0-9_-]{1,40}$/);
        assert.equal(ids[0] === read.id, a === b);
        assert.match(results[0], /NoteResult/);
      }
      if (a !== b) assert.notEqual(batches[0].ids[0], batches[1].ids[0]);
    }
    check(foreign);
    await f.change(from);
    await f.reopen();
    const back = toolBatches(a, await f.ask(from));
    assert.deepEqual(back.slice(0, 2).map(batch => batch.ids), [[read.id], [read.id]]);
    check(back.slice(2));
    if (a !== b) assert.equal(new Set([...foreign, ...back.slice(2)].flatMap(batch => batch.ids)).size, 4);
  });

  if (a === b) continue;
  test(a + ' → ' + b + ' parallel calls, tool images and byte-stable converted history', async () => {
    const f = await fixture(a);
    const long = 'x.y:' + 'z'.repeat(70);
    const picture = { id: a === 'M' ? 'picture' : long, name: 'get-image', input: { path: 'a.png', sourcePath: null } };
    await f.ask(from, 'FirstQuestion', { batches: [[picture, read]] });
    const before = f.raw();
    await f.change(to);
    const first = await f.ask(to, 'SecondQuestion', { text: 'SecondText' });
    const batches = toolBatches(b, first);
    assert.equal(batches.length, 1);
    const [{ ids, results }] = batches;
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    for (const id of ids) {
      assert.match(id, /^[A-Za-z0-9_-]{1,40}$/);
      assert.ok(![read.id, picture.id].includes(id));
    }
    assert.match(JSON.stringify(results[1]), /NoteResult/);
    assert.match(JSON.stringify(results[0]), /Image read/);
    if (b === 'R') assert.equal(results[0][1].image_url, image);
    if (b === 'M') assert.equal(results[0][1].source.data, 'YWJj');
    if (b === 'C') {
      const at = first.messages.findLastIndex(m => m.role === 'tool');
      assert.equal(first.messages[at + 1].content[1].image_url.url, image);
    }
    assert.equal(JSON.stringify(first).split('YWJj').length, 3);
    assertKept(f.raw(), before);
    assert.ok(before.includes(picture.id));
    const prefix = (first.input ?? first.messages).slice(0, -1);
    const compare = body => assert.equal(JSON.stringify((body.input ?? body.messages).slice(0, prefix.length)), JSON.stringify(prefix));
    compare(await f.ask(to, 'ThirdQuestion'));
    compare(await f.ask(to, 'FourthQuestion'));
    await f.reopen();
    compare(await f.ask(to, 'ReopenedQuestion'));
    const backup = buildExport({ sessions: [{ id: f.id, ...await f.log() }] });
    await f.store.importSession({ ...parseExport(JSON.stringify(backup)).export.sessions[0], id: 'copy', title: 'Copy' });
    await f.reopen('copy');
    compare(await f.ask(to, 'AfterImport', {}, 'copy'));
    assert.ok(!ids.some(id => f.raw().includes(id)));
  });
}

test('image omissions stay permanent when switching protocols', async () => {
  const f = await fixture('C');
  await f.first();
  f.missing = true;
  await f.change(connection('M'));
  assert.match(JSON.stringify(await f.ask(connection('M'))), /Image omitted/);
  f.missing = false;
  await f.change(connection('R'));
  await f.reopen();
  const body = JSON.stringify(await f.ask(connection('R')));
  assert.match(body, /Image omitted/);
  assert.doesNotMatch(body, /YWJj/);
});

for (const kind of ['opaque', 'unknownPart', 'future']) {
  test('a foreign ' + kind + ' refuses the switch at the visible turn and preserves the session', async () => {
    const f = await fixture('R');
    const draft = { version: 1, composer: 'Removed', pending: { files: [], selections: [] }, images: [] };
    await f.ask(connection('R'), 'Removed', { draft });
    assert.equal((await f.runtime.withdraw(f.id)).status, 'committed');
    await f.ask(connection('R'), 'Warmup');
    await f.first();
    const { header, records } = await f.log();
    const turnId = records.findLast(r => r.kind === 'turn/started').payload.turnId;
    const { blocks, origin } = records.findLast(r => r.kind === 'history/output').payload.event;
    const block = { kind, replay: { v: 1, origin, fields: { native: { type: 'unfamiliar', text: 'important' } } } };
    if (kind === 'unknownPart') blocks[0].parts.push(block);
    else blocks.push(block);
    f.replace([header, ...records]);
    await f.reopen();
    const before = f.raw(), config = f.runtime.snapshot(f.id).config;
    const result = await f.runtime.configure(f.id, connection('C'));
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.error, { code: 'HISTORY_INCOMPATIBLE', turnId, turnNumber: 2 });
    assert.equal(f.raw(), before);
    assert.deepEqual(f.runtime.snapshot(f.id).config, config);
  });
}

test('cutting the first batch of a turn does not renumber its second batch', async () => {
  const f = await fixture('C');
  await f.ask(connection('C'), 'FirstQuestion', { batches: [[read], [read]] });
  const to = f.runtime.snapshot(f.id).items.findIndex(item => item.role === 'tool');
  assert.ok(to > 0);
  await f.change(connection('M'));
  const batches = toolBatches('M', await f.ask(connection('M')));
  assert.equal(batches.length, 2);
  const range = { from: 0, to };
  await f.store.append(f.id, 'compaction/start', { range });
  await f.store.append(f.id, 'compaction/checkpoint', { range, checkpoint: { framed: 'ReadableSummary' } });
  await f.store.append(f.id, 'compaction/end', { ok: true });
  await f.reopen();
  const body = await f.ask(connection('M'));
  assert.match(JSON.stringify(body), /ReadableSummary/);
  assert.deepEqual(toolBatches('M', body), batches.slice(1));
});

test('Responses receives only recorded phases and keeps commentary separate', async () => {
  const f = await fixture('C');
  await f.ask(connection('C'), 'FirstQuestion');
  const { header, records } = await f.log();
  const { blocks, origin } = records.find(r => r.kind === 'history/output').payload.event;
  blocks.unshift({ kind: 'message', role: 'assistant', parts: [{ kind: 'text', text: 'ProgressText' }],
    replay: { v: 1, origin, fields: { phase: 'commentary' } } });
  f.replace([header, ...records]);
  await f.change(connection('R'));
  const body = await f.ask(connection('R'));
  const messages = body.input.filter(item => item.role === 'assistant');
  assert.deepEqual(messages.map(m => [m.content[0].text, m.phase]), [['ProgressText', 'commentary'], ['FinalText', undefined]]);
});

test('a tool name that Chat cannot express fails before the configuration edit', async () => {
  const f = await fixture('R');
  await f.first();
  const { header, records } = await f.log();
  const { turnId } = records.find(r => r.kind === 'turn/started').payload;
  records.flatMap(r => r.payload.event?.blocks ?? []).find(b => b.kind === 'call').name = 'invalid.name';
  f.replace([header, ...records]);
  const before = f.raw();
  const result = await f.runtime.configure(f.id, connection('C'));
  assert.deepEqual(result.error, { code: 'HISTORY_INCOMPATIBLE', turnId, turnNumber: 1 });
  assert.equal(f.raw(), before);
});

test('legacy model edits reject even completed id reuse within one turn until the log is upgraded', async () => {
  const f = await fixture('R');
  const { header } = await f.log();
  const call = { type: 'function_call', call_id: read.id, name, arguments: args };
  const result = { type: 'function_call_output', call_id: read.id, output: 'NoteResult' };
  f.replace([header, { seq: 0, kind: 'turn/started', payload: { turnId: 'old', config: header.config } },
    ...[call, result, call, result].map((item, i) => ({ seq: i + 1, kind: 'item/output', payload: { item, tool: true } })),
    { seq: 5, kind: 'turn/finished', payload: { turnId: 'old', state: 'complete' } }]);
  await f.reopen();
  const before = f.raw();
  const edit = await f.runtime.configure(f.id, { model: 'other' });
  assert.deepEqual(edit.error, { code: 'HISTORY_INCOMPATIBLE', turnId: 'old', turnNumber: 1 });
  assert.equal(f.raw(), before);
  // An old edit may have selected another model without asking on it.
  // Returning to the original model still has to check the entire log.
  const { records, nextSeq } = await f.log();
  f.replace([{ ...header, schemaVersion: 3 }, ...records, { seq: nextSeq, kind: 'session/configured',
    payload: { config: { ...header.config, model: 'other' }, portable: true } }]);
  await f.reopen();
  assert.deepEqual((await f.runtime.configure(f.id, header.config)).error, edit.error);
  await f.change(connection('C'));
  const batches = toolBatches('C', await f.ask(connection('C')));
  assert.equal(batches.length, 2);
  assert.notEqual(batches[0].ids[0], batches[1].ids[0]);
});

for (const p of ['M', 'C']) test('R → ' + p + ' moves trailing assistant text ahead of calls only in conversion', async () => {
  const f = await fixture('R');
  await f.first();
  const { header, records } = await f.log();
  const { blocks } = records.find(r => r.kind === 'history/output').payload.event;
  const message = blocks.splice(blocks.findIndex(b => b.kind === 'message'), 1)[0];
  blocks.push(message);
  for (const target of [connection('R', 'b'), connection(p)]) {
    message.role = 'user';
    f.replace([header, ...records]);
    assert.equal((await f.runtime.configure(f.id, target)).error.code, 'HISTORY_INCOMPATIBLE');
  }
  message.role = 'assistant';
  f.replace([header, ...records]);
  await f.change(connection(p));
  checkFirst(p, await f.ask(connection(p)));
  await f.change(connection('R'));
  await f.reopen();
  const { input } = await f.ask(connection('R'));
  const at = input.findIndex(i => i.type === 'function_call');
  assert.equal(input[at].call_id, read.id);
  assert.equal(input[at + 1].content[0].text, 'ProgressText');
  assert.equal(input[at + 2].call_id, read.id);
});

for (const p of ['R', 'M']) test(p + ' → Chat keeps text and parallel calls in one assistant message per batch', async () => {
  const f = await fixture(p);
  await f.ask(connection(p), 'FirstQuestion', { batches: [[read, { ...read, id: 'parallel' }], [read]] });
  await f.change(connection('C'));
  const body = await f.ask(connection('C'));
  assert.deepEqual(body.messages.filter(m => m.role === 'assistant').map(m => [m.content, m.tool_calls?.length]),
    [['ProgressText', 2], ['ProgressText', 1], ['FinalText', undefined]]);
  assert.equal(toolBatches('C', body).length, 2);
});

for (const [a, b] of [['C', 'M'], ['C', 'R'], ['R', 'C']]) {
  test(a + ' → ' + b + ' converts an empty argument string to an empty object', async () => {
    const f = await fixture(a);
    await f.ask(connection(a), 'FirstQuestion', { batches: [[{ ...read, arguments: '' }]] });
    const { records } = await f.log();
    assert.deepEqual(records.find(r => r.kind === 'turn/tool-started').payload.arguments, {});
    assert.ok(f.raw().includes('"args":""'));
    await f.change(connection(b));
    const body = await f.ask(connection(b));
    if (b === 'M') assert.deepEqual(body.messages.flatMap(m => m.content).find(c => c.type === 'tool_use').input, {});
    if (b === 'R') assert.equal(body.input.find(i => i.type === 'function_call').arguments, '{}');
    if (b === 'C') assert.equal(body.messages.find(m => m.tool_calls).tool_calls[0].function.arguments, '{}');
  });
}

const large = 'Details of the original question. '.repeat(110);
const draftFor = composer => ({ version: 1, composer, pending: { files: [], selections: [] }, images: [] });
const signatureError = { status: 400, text: async () => JSON.stringify({ type: 'error',
  error: { type: 'invalid_request_error', message: 'messages.1.content.0: The block is bound to a different conversation.' } }) };

async function rejectSignature(f, thought) {
  f.queue.push(signatureError, reply('M', 'AfterRetry', { thought }));
  const start = f.requests.length;
  const result = await f.runtime.send(f.id, 'RetryQuestion');
  assert.equal(result.status, 'complete', JSON.stringify(result.error));
  const [first, retry] = f.requests.slice(start);
  assert.match(JSON.stringify(first.body.messages), /"signature"/);
  assert.doesNotMatch(JSON.stringify(retry.body.messages), /"signature"/);
}

for (const other of ['C', 'M']) test('only the rejecting Messages connection loses earlier thinking alongside ' + other, async () => {
  const f = await fixture('M'), a = connection('M'), b = connection(other, 'b');
  await f.ask(a, 'A1', { thought: 'OldA' });
  await f.change(b);
  await f.ask(b, 'B1', { thought: 'OldB' });
  await f.change(a);
  await rejectSignature(f, 'NewA');
  for (const reload of [false, true]) {
    if (reload) await f.reopen();
    const body = JSON.stringify(await f.ask(a));
    assert.doesNotMatch(body, /OldA|OldB/);
    assert.match(body, /NewA/);
  }
  await f.change(b);
  await f.reopen();
  assert.match(JSON.stringify(await f.ask(b)), /OldB/);
  const { header, records } = await f.log();
  const record = records.find(r => r.kind === 'session/thinking-discarded');
  assert.deepEqual(record.payload.origin, records.find(r => r.kind === 'history/input').payload.event.origin);
  record.payload.origin.secretId = b.secretId;
  f.replace([header, ...records]);
  await assert.rejects(f.reopen(), { code: 'HISTORY_INCOMPATIBLE' });
});

for (const target of ['R', 'C', 'M']) for (const reload of [false, true]) {
  test('compact three protocols on ' + target + (reload ? ' after reopening' : ' immediately after switching'), async () => {
    const f = await fixture('C');
    const compact = [];
    f.network.request = async ({ url, body }) => {
      compact.push({ url, ...JSON.parse(body) });
      return { status: 200, json: { output: [{ type: 'compaction', encrypted_content: 'PrivateCut' }] } };
    };
    await f.ask(connection('C'), 'FirstQuestion ' + large, { batches: [[read], [read]], images: [] });
    await f.change(connection('R'));
    await f.ask(connection('R'), 'SecondQuestion', { batches: [[read]], images: [] });
    await f.change(connection('M'));
    await f.ask(connection('M'), 'ThirdQuestion', { batches: [[read]], images: [] });
    const end = f.runtime.snapshot(f.id).items.length - 1;
    await f.ask(connection('M'), 'TailQuestion', { text: 'TailText' });
    const to = connection(target, 'target');
    await f.change(to);
    if (reload) await f.reopen();
    if (target !== 'R') f.queue.push(reply(target, 'ReadableSummary'));
    const result = await f.runtime.compactNow(f.id);
    assert.equal(result.status, 'committed', JSON.stringify(result.error ?? result.reason));
    assert.equal(result.checkpoint.range.to, end);
    const body = target === 'R' ? compact[0] : f.requests.at(-1).body;
    if (target === 'R') assert.equal(body.url, to.baseUrl + '/responses/compact');
    assert.equal(toolBatches(target, body).length, 4);
    const raw = JSON.stringify(body);
    assert.match(raw, /FirstQuestion.*SecondQuestion.*ThirdQuestion/);
    assert.doesNotMatch(raw, /TailQuestion|FirstThought|anthropic_message|reasoning_content/);
    for (const reopen of [false, true]) {
      if (reopen) await f.reopen();
      const nextBody = JSON.stringify(await f.ask(to));
      assert.match(nextBody, target === 'R' ? /PrivateCut.*TailQuestion/ : /ReadableSummary.*TailQuestion/);
      assert.doesNotMatch(nextBody, /FirstQuestion|SecondQuestion|ThirdQuestion/);
    }
    await f.change(connection('C'));
    const other = JSON.stringify(await f.ask(connection('C'), 'MoreQuestion'));
    if (target === 'R') assert.match(other, /FirstQuestion.*SecondQuestion.*ThirdQuestion/);
    else assert.match(other, /ReadableSummary.*TailQuestion/);
    assert.doesNotMatch(other, /PrivateCut/);
  });
}

test('compact again on A after A-B-A, retaining the original source cut', async () => {
  const f = await fixture('C'), a = connection('C'), b = connection('R');
  await f.ask(a, 'FirstQuestion ' + large);
  await f.ask(a, 'SecondQuestion ' + large);
  f.queue.push(reply('C', 'SummaryOne'));
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.change(b);
  await f.ask(b, 'TailQuestion', { thought: 'PrivateR' });
  await f.change(a);
  f.queue.push(reply('C', 'SummaryTwo'));
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  const summary = JSON.stringify(f.requests.at(-1).body);
  assert.match(summary, /SummaryOne.*SecondQuestion/);
  assert.doesNotMatch(summary, /FirstQuestion|TailQuestion/);
  await f.reopen();
  const nextBody = JSON.stringify(await f.ask(a));
  assert.match(nextBody, /SummaryTwo.*TailQuestion/);
  assert.doesNotMatch(nextBody, /FirstQuestion|SecondQuestion|PrivateR/);
});

for (const b of ['C','M']) test('occupancy uses ' + b + ' request shapes and never reuses an earlier connection anchor', async () => {
  const { estimateItems } = require('../src/quick-ask/tokens');
  const f = await fixture('R'), a = connection('R'), target = connection(b);
  const snapshot = () => f.runtime.snapshot(f.id);
  const picture = { id: 'pic', name: 'get-image', input: { path: 'a.png', sourcePath: null } };
  await f.ask(a, 'FirstQuestion', { batches: [[picture, read]], usage: { input_tokens: 5000, output_tokens: 7, total_tokens: 5007 } });
  assert.equal(snapshot().occupancy.source, 'provider');
  await f.change(target);
  const { occupancy, price } = snapshot();
  assert.equal(occupancy.tokens, price.total - price.components.reserve);
  assert.equal(occupancy.source, undefined);
  assert.equal(snapshot().sessionUsage, 5007);
  const usage = b === 'M' ? { input_tokens: 800, output_tokens: 4 } : { prompt_tokens: 800, completion_tokens: 4, total_tokens: 804 };
  const body = await f.ask(target, 'NextQuestion', { usage });
  const history = body.messages.slice(b === 'C' ? 1 : 0, -1);
  assert.equal(price.components.tools, estimateItems(body.tools));
  assert.equal(price.components.history, estimateItems(history));
  assert.equal(snapshot().occupancy.source, 'provider');
  await f.change(a);
  await f.reopen();
  assert.equal(snapshot().occupancy.source, undefined);
  assert.equal(snapshot().sessionUsage, 5811);
});

test('effort and hosted search follow the chosen target, including the next request price', async () => {
  const { estimateItems } = require('../src/quick-ask/tokens');
  const f = await fixture('R');
  const a = { ...connection('R'), baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' };
  const m = { ...connection('M'), model: 'claude-opus-4-6', baseUrl: 'https://api.anthropic.com/v1' };
  Object.assign(f.settings, { effortUpdates: true, webSearch: { provider: 'server', defaultEnabled: true } });
  await f.change(a);
  f.runtime.setReasoningEffort(f.id, 'low');
  await f.ask(a);
  f.runtime.setReasoningEffort(f.id, 'xhigh');
  assert.match(JSON.stringify(await f.ask(a)), /configuration_update/);
  await f.change(m);
  await f.reopen();
  assert.equal(f.runtime.reasoningEffort(f.id), 'high');
  assert.equal(f.runtime.searchEnabled(f.id), true);
  assert.equal(f.runtime.nextSearchRoute(f.id).kind, 'provider-search');
  const messages = await f.ask(m);
  assert.equal(messages.output_config.effort, 'high');
  assert.doesNotMatch(JSON.stringify(messages), /configuration_update/);
  await f.runtime.setSearchEnabled(f.id, false);
  f.runtime.setReasoningEffort(f.id, 'medium');
  await f.change(a);
  assert.equal(f.runtime.nextSearchRoute(f.id).kind, 'off');
  assert.equal(f.runtime.reasoningEffort(f.id), 'medium');
  await f.runtime.setSearchEnabled(f.id, true);
  assert.equal(f.runtime.nextSearchRoute(f.id).kind, 'server');
  const price = (await f.runtime.pricePendingRequest(f.runtime.stateFor(f.id), { question: 'Price' })).price;
  const body = await f.ask(a, 'Price');
  assert.ok(body.tools.some(t => t.type === 'web_search'));
  assert.equal(price.components.tools, estimateItems(body.tools));
});

test('connection switches forget transport decisions and remote response state', async () => {
  const f = await fixture('R');
  await f.ask(connection('R'));
  const state = f.runtime.stateFor(f.id);
  Object.assign(state, { nonStreaming: true, inputTokensUnsupported: true, officialUnsupported: true,
    officialCapability: { key: 'old', supported: false }, exactInputTokens: 800 });
  await f.change(connection('C'));
  for (const reopen of [false, true]) {
    if (reopen) await f.reopen();
    const current = f.runtime.stateFor(f.id);
    for (const key of ['nonStreaming','inputTokensUnsupported','officialUnsupported','officialCapability','exactInputTokens'])
      assert.ok(!current[key], key);
    const body = await f.ask(connection('C'));
    assert.equal('previous_response_id' in body, false);
  }
});

for (const after of [false,true]) test('withdraw the last turn ' + (after ? 'on B' : 'on A after selecting B'), async () => {
  const f = await fixture('R'), a = connection('R'), b = connection('M');
  const draft = draftFor('Unsent');
  await f.ask(a, 'KeptQuestion', { text: 'KeptText' });
  if (after) await f.change(b);
  await f.ask(after ? b : a, draft.composer, { text: 'RemovedText', draft });
  if (!after) await f.change(b);
  assert.deepEqual(await f.runtime.withdraw(f.id), { status: 'committed', draft });
  await f.reopen();
  const state = f.runtime.snapshot(f.id);
  assert.deepEqual(state.restoredDraft, draft);
  assert.equal(state.config.protocol, b.protocol);
  assert.ok((await f.log()).records.some(declaresMixed));
  const body = JSON.stringify(await f.ask(b));
  assert.match(body, /KeptQuestion.*KeptText/);
  assert.doesNotMatch(body, /Unsent|RemovedText/);
});

test('export of a switched legacy session retains the point where mixed validation starts', async () => {
  const f = await fixture('R');
  const { header } = await f.log();
  const old = { ...header.config, model: 'legacy-model' };
  f.replace([header, { seq: 0, kind: 'turn/started', payload: { turnId: 'old', config: old } },
    { seq: 1, kind: 'item/input', payload: { item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'LegacyQuestion' }] } } },
    { seq: 2, kind: 'turn/finished', payload: { turnId: 'old', state: 'complete' } }]);
  await f.reopen();
  await f.change(connection('C'));
  const [session] = buildExport({ sessions: [{ id: f.id, ...await f.log() }] }).sessions;
  await f.store.importSession({ ...session, id: 'copy', title: 'Imported' });
  await f.reopen('copy');
  assert.match(JSON.stringify(await f.ask(connection('C'), 'Next', {}, 'copy')), /LegacyQuestion/);
});

for (const order of ['RCM', 'CMR', 'MRC']) test(order + ' mixed history, copies and import preserve the next Messages request', async () => {
  const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
  const { projectConversationMessages } = require('../src/quick-ask/selection-conversation-source');
  const f = await fixture(order[0]);
  for (const p of order) {
    if (p !== order[0]) await f.change(connection(p));
    await f.ask(connection(p), p + 'Question ' + large, { text: p + 'Answer', thought: p + 'Private' });
  }
  if (order.at(-1) !== 'M') await f.change(connection('M'));
  await rejectSignature(f, 'NewSignature');
  await f.ask(connection('M'), 'RetainedQuestion', { images: ['a.png'], text: 'RetainedAnswer' });
  f.queue.push(reply('M', 'SharedSummary'));
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.ask(connection('M'), 'DroppedQuestion', { draft: draftFor('DroppedQuestion') });
  assert.equal((await f.runtime.withdraw(f.id)).status, 'committed');
  const log = await f.log();
  const records = replayRecords(log);
  assert.equal(log.title, order[0] + 'Question');
  const answers = [...order].map(p => p + 'Answer').concat('AfterRetry', 'RetainedAnswer');
  for (const messages of [conversationFromRecords(records), projectConversationMessages(records)])
    assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.text), answers);
  let mirror;
  const copy = createPreservedCopy({ getSettings: () => ({ preservedCopy: { enabled: true, directory: 'backup' } }),
    vault: { readText: async () => null, writeText: async (_, value) => { mirror = value; } } });
  assert.equal((await copy.syncSession({ id: f.id, ...log })).status, 'synced');
  assert.equal(mirror, f.raw());
  const session = parseExport(JSON.stringify(buildExport({ sessions: [{ id: f.id, ...log }] }))).export.sessions[0];
  const original = await f.ask(connection('M'));
  assert.match(JSON.stringify(original), /SharedSummary.*RetainedQuestion.*YWJj/);
  assert.doesNotMatch(JSON.stringify(original), /DroppedQuestion/);
  for (const [id, source] of [['backup', parseLog(mirror)], ['import', session]]) {
    await f.store.importSession({ id, header: source.header, records: source.records, title: log.title });
    await f.reopen(id);
    assert.deepEqual(await f.ask(connection('M'), 'NextQuestion', {}, id), original);
  }
});

test('mixed compaction records source coordinates and the projected size without private items', async () => {
  const { measureItems } = require('../src/quick-ask/compaction');
  const f = await fixture('R');
  await f.ask(connection('R'), large, { thought: 'private '.repeat(200) });
  const source = f.runtime.snapshot(f.id).items;
  await f.ask(connection('R'), 'TailQuestion');
  await f.change(connection('C'));
  f.queue.push(reply('C', 'ReadableSummary'));
  const result = await f.runtime.compactNow(f.id);
  assert.equal(result.status, 'committed');
  assert.equal(result.checkpoint.range.to, source.length - 1);
  const { body } = f.requests.at(-1);
  assert.equal(result.checkpoint.estimatedBefore, measureItems(body.messages.slice(1, -1)));
  assert.equal(result.checkpoint.estimatedAfter, measureItems([{ role: 'user', content: result.checkpoint.checkpoint.framed }]));
  assert.doesNotMatch(JSON.stringify(body), /private private/);
});

test('a sidebar exploration reads mixed history on its bound connection and exports its answer', async () => {
  const { createSelectionExploration } = require('../src/quick-ask/selection-exploration');
  const { exportExplorationMarkdown } = require('../src/quick-ask/selection-note-export');
  const f = await fixture('R');
  for (const p of ['R','C','M']) {
    if (p !== 'R') await f.change(connection(p));
    await f.ask(connection(p), p + 'Question', { text: p + 'Answer', thought: p + 'Private' });
  }
  const messageKey = f.runtime.snapshot(f.id).turnId + ':assistant';
  const exploration = createSelectionExploration({ settings: f.settings, network: f.network,
    secrets: { resolve: () => 'key' }, scheduler: { delay: () => 1, cancelDelay() {} },
    sidebar: { sessionId: f.id, messageKey, text: 'MAnswer', connection: connection('M'),
      readRecords: async () => replayRecords(await f.log()) } });
  await f.change(connection('C'));
  const root = { id: 0, parentId: null, text: 'MAnswer', kind: 'selection' };
  f.queue.push(reply('M', 'Explanation'));
  const answer = await exploration.answer(root);
  assert.equal(answer.status, 'completed');
  const request = f.requests.at(-1);
  assert.equal(request.url, connection('M').baseUrl + '/messages');
  assert.match(JSON.stringify(request.body.messages), /RAnswer.*CAnswer.*MAnswer/);
  assert.doesNotMatch(JSON.stringify(request.body.messages), /Private|signature/);
  const note = exportExplorationMarkdown({ turns: [{ ...root, answer: answer.text, status: answer.status }],
    request: { view: 'answer', activeId: 0 }, rootOffset: 0 });
  assert.match(note, /MAnswer[\s\S]*Explanation/);
  exploration.close();
});

test('a second official compaction on A reuses its checkpoint and converts intervening B turns', async () => {
  const f = await fixture('R'), a = connection('R'), b = connection('C'), compact = [];
  f.network.request = async ({ body }) => {
    compact.push(JSON.parse(body));
    return { status: 200, json: { output: [{ type: 'compaction', encrypted_content: 'Checkpoint' + compact.length }] } };
  };
  await f.ask(a, 'OldQuestion ' + large);
  await f.ask(a, 'RecentQuestion ' + large);
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.change(b);
  assert.doesNotMatch(JSON.stringify(await f.ask(b, 'OtherQuestion', { batches: [[read]], images: [] })), /Checkpoint1/);
  await f.ask(b, 'TailQuestion');
  await f.change(a);
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  assert.match(JSON.stringify(compact[1]), /Checkpoint1.*RecentQuestion.*OtherQuestion/);
  assert.doesNotMatch(JSON.stringify(compact[1]), /OldQuestion|TailQuestion|FirstThought/);
  assert.equal(toolBatches('R', compact[1]).length, 1);
  await f.reopen();
  assert.match(JSON.stringify(await f.ask(a)), /Checkpoint2.*TailQuestion/);
});

test('a legacy Chat turn lacking a protocol never triggers remote Responses recovery', async () => {
  const f = await fixture('C');
  const config = connection('C');
  delete config.protocol;
  await f.store.append(f.id, 'turn/started', { turnId: 'legacy', config });
  await f.store.append(f.id, 'turn/response-created', { turnId: 'legacy', responseId: 'id' });
  const result = await f.runtime.recover(f.id, { retrieve: () => assert.fail('Chat has no stored Responses') });
  assert.equal(result.status, 'interrupted');
});

const oldCall = id => ({ type: 'function_call', call_id: id, name, arguments: args });
const oldResult = id => ({ type: 'function_call_output', call_id: id, output: 'result-' + id });
const comment = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'BetweenResults' }] };

// The 1.1.2 writer stored one item per line. Recovery inserts B's missing
// result before the commentary in replay, without moving any physical line.
async function oldResponses(items) {
  const f = await fixture('R');
  const { header } = await f.log();
  f.replace([header, { seq: 0, kind: 'turn/started', payload: { turnId: 'old', config: header.config } },
    { seq: 1, kind: 'item/input', payload: { items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: large }] }] } },
    ...items.map((item, i) => ({ seq: i + 2, kind: 'item/output', payload: { item, tool: true } })),
    { seq: items.length + 2, kind: 'turn/finished', payload: { turnId: 'old', state: 'interrupted' } }]);
  await f.runtime.recover(f.id);
  return f;
}

test('the same protocol reopens a switch with a new call between results', async () => {
  const items = [oldCall('A'), oldCall('B'), oldResult('B'), oldCall('C'), oldResult('A'), oldResult('C')];
  const f = await oldResponses(items);
  const target = connection('R', 'other');
  await f.change(target);
  await f.reopen();
  const body = await f.ask(target);
  assert.deepEqual(body.input.filter(item => item.call_id), items);
});

for (const p of ['C', 'M']) test('repaired Responses commentary follows the whole result batch on ' + p, async () => {
  const f = await oldResponses([oldCall('A'), oldCall('B'), comment, oldResult('A')]);
  const before = f.runtime.snapshot(f.id).items;
  assert.equal(before.at(-3).call_id, 'B');
  assert.deepEqual(before.at(-2), comment);
  const target = connection(p);
  await f.change(target);
  const { messages } = await f.ask(target);
  const i = messages.findIndex(m => m.tool_calls || m.content?.some?.(part => part.type === 'tool_use'));
  const calls = messages[i].tool_calls ?? messages[i].content;
  const results = p === 'C' ? messages.slice(i + 1, i + 3) : messages[i + 1].content;
  assert.equal(calls.length, 2);
  assert.deepEqual(results.map(r => r.tool_call_id ?? r.tool_use_id), [calls[1].id, calls[0].id]);
  assert.match(results[0].content, /TOOL_OUTCOME_UNKNOWN/);
  assert.equal(results[1].content, 'result-A');
  assert.match(JSON.stringify(messages[i + (p === 'C' ? 3 : 2)]), /BetweenResults/);
  await f.change(connection('R'));
  await f.reopen();
  assert.deepEqual(f.runtime.snapshot(f.id).items.slice(0, before.length), before);
});

test('repaired history can be compacted, exported and reopened without changing its boundary', async () => {
  const f = await oldResponses([oldCall('A'), oldCall('B'), comment, oldResult('A')]);
  await f.ask(connection('R'), 'TailQuestion');
  f.queue.push(reply('R', 'ReadableSummary'));
  const result = await f.runtime.compactSession(f.runtime.stateFor(f.id), { fallbackOnly: true });
  assert.equal(result.status, 'committed');
  const [copy] = buildExport({ sessions: [{ id: f.id, ...await f.log() }] }).sessions;
  await f.store.importSession({ ...copy, id: 'copy', title: 'copy' });
  await f.reopen('copy');
  const body = JSON.stringify(await f.ask(connection('R'), 'Again', {}, 'copy'));
  assert.match(body, /ReadableSummary.*TailQuestion/);
  assert.doesNotMatch(body, /BetweenResults/);
});

for (const id of ['repeat', '']) test('mixed native replay accepts odd Responses call id ' + JSON.stringify(id), async () => {
  const f = await fixture('C');
  await f.ask(connection('C'));
  await f.change(connection('R'));
  const calls = id ? [{ ...read, id }, { ...read, id }] : [{ ...read, id }];
  await f.ask(connection('R'), 'Odd', { batches: [calls], images: [] });
  await f.reopen();
  const body = await f.ask(connection('R'));
  assert.deepEqual(body.input.filter(i => i.type === 'function_call').map(i => i.call_id), calls.map(c => c.id));
  const before = f.raw();
  const turnId = (await f.log()).records.filter(r => r.kind === 'turn/started')[1].payload.turnId;
  const result = await f.runtime.configure(f.id, connection('C'));
  assert.deepEqual(result.error, { code: 'HISTORY_INCOMPATIBLE', turnId, turnNumber: 2 });
  assert.equal(f.raw(), before);
});

test('private reasoning cannot make an expanding Chat summary pass the shrink gate', async () => {
  const f = await fixture('R');
  await f.ask(connection('R'), 'ShortQuestion', { thought: 'private '.repeat(3000) });
  await f.ask(connection('R'), 'TailQuestion');
  await f.change(connection('C'));
  f.queue.push(reply('C', 'oversized '.repeat(200)));
  const result = await f.runtime.compactNow(f.id);
  assert.equal(result.reason, 'no-shrink');
  await f.reopen();
  assert.equal(f.runtime.snapshot(f.id).compaction.active, false);
  assert.match(JSON.stringify(await f.ask(connection('C'))), /ShortQuestion.*TailQuestion/);
});

test('a summary that would enlarge the Messages request is refused after a switch', async () => {
  const { measureItems } = require('../src/quick-ask/compaction');
  const outcomes = new Set();
  for (let words = 0; words <= 400; words += 10) {
    const f = await fixture('C');
    for (const n of [1, 2, 3, 4, 5, 6]) await f.ask(connection('C'), 'Question ' + n, { text: 'Answer ' + n });
    await f.change(connection('M'));
    const prefix = (await f.ask(connection('M'), 'TailQuestion')).messages;
    f.queue.push(reply('M', 'Summary ' + 'word '.repeat(words)));
    const result = await f.runtime.compactNow(f.id);
    outcomes.add(result.reason ?? result.status);
    if (result.status !== 'committed') { assert.equal(result.reason, 'no-shrink'); continue; }
    const { body } = f.requests.at(-1);
    const { framed } = result.checkpoint.checkpoint;
    const after = measureItems([{ role: 'user', content: [{ type: 'text', text: framed }] }]);
    const before = measureItems(prefix.slice(0, result.checkpoint.range.to + 1));
    assert.ok(body.messages.length > 1);
    assert.ok(after < before, words + ' words: ' + before + ' → ' + after);
  }
  assert.deepEqual([...outcomes].sort(), ['committed', 'no-shrink']);
});
