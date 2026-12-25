// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { switchEntries, switchesByTurn } = require('../src/quick-ask/session-switch');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');

const connection = (model, extra = {}) => ({ baseUrl: 'https://a.example', secretId: 'key-a', model, providerProfileName: 'Lab',
  systemProfileId: 'default', systemProfileName: null, systemPrompt: '', ...extra });
const started = (turnId, config, reasoningEffort = 'high', processVersion) => ({ kind: 'turn/started',
  payload: { turnId, config, reasoningEffort, ...(processVersion ? { processVersion } : {}) } });
const question = text => ({ kind: 'item/input', payload: { item: { type: 'message', content: [{ text }] } } });
const finished = { kind: 'turn/finished', payload: { state: 'complete', text: 'ok' } };

test('a model change is marked with the model and the effort that the turn sent', () => {
  assert.deepEqual(switchEntries({ config: connection('a') }, { config: connection('b'), reasoningEffort: 'low' }, 't2'), [
    { kind: 'switch', change: 'model', turnId: 't2', model: 'b', effort: 'low', connection: 'Lab' },
  ]);
});

test('a same-named model on another connection counts as a model change', () => {
  const entries = switchEntries({ config: connection('a') }, { config: connection('a', { baseUrl: 'https://b.example', providerProfileName: 'Other' }) });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].connection, 'Other');
});

test('an effort-only change is not marked, and nothing is marked without a previous turn', () => {
  assert.deepEqual(switchEntries({ config: connection('a'), reasoningEffort: 'high' }, { config: connection('a'), reasoningEffort: 'low' }), []);
  assert.deepEqual(switchEntries(null, { config: connection('a') }), []);
  assert.deepEqual(switchEntries(undefined, undefined), []);
});

test('model and role changes in the same turn produce one line each, model first', () => {
  const entries = switchEntries({ config: connection('a') },
    { config: connection('b', { systemProfileId: 'study-quiz', systemProfileName: 'Study Quiz', systemPrompt: 'quiz' }), reasoningEffort: 'high' });
  assert.deepEqual(entries.map(entry => entry.change), ['model', 'role']);
  assert.deepEqual(entries[1], { kind: 'switch', change: 'role', profileId: 'study-quiz', profileName: 'Study Quiz' });
});

test('switching away and back before sending leaves no marker', () => {
  const map = switchesByTurn([started('t1', connection('a')), started('t2', connection('a')), started('t3', connection('b'))]);
  assert.deepEqual([...map.keys()], ['t3']);
});

test('a withdrawn turn is skipped, so its marker goes with it', () => {
  const records = [started('t1', connection('a')), started('t2', connection('b')),
    { kind: 'session/withdrawn', payload: { turnId: 't2' } }, started('t3', connection('a'))];
  assert.deepEqual([...switchesByTurn(records).keys()], []);
});

test('replayed history shows the marker above the question that used the change', () => {
  for (const processVersion of [undefined, 1]) {
    const messages = conversationFromRecords([
      started('t1', connection('a'), 'high', processVersion), question('First'), finished,
      started('t2', connection('b'), 'medium', processVersion), question('Second'), finished,
    ]);
    const at = messages.findIndex(entry => entry.kind === 'switch');
    assert.equal(messages.filter(entry => entry.kind === 'switch').length, 1, `processVersion ${processVersion}`);
    assert.equal(messages[at].model, 'b');
    assert.equal(messages[at].effort, 'medium');
    assert.equal(messages[at + 1].role, 'user');
    assert.equal(messages[at + 1].text, 'Second');
  }
});

test('a change of protocol alone records the protocol, which a model or connection change does not', () => {
  const before = connection('a');
  assert.equal(switchEntries({ config: before }, { config: connection('a', { protocol: 'chat-completions' }) })[0].protocol, 'chat-completions');
  for (const after of [connection('b', { protocol: 'chat-completions' }),
    connection('a', { protocol: 'chat-completions', providerProfileName: 'Other' }), connection('a', { baseUrl: 'https://b.example' })])
    assert.equal(Object.hasOwn(switchEntries({ config: before }, { config: after })[0], 'protocol'), false);
});
