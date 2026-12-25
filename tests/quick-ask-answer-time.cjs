// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAnswerTimes, answerTimeLabel, durationLabel } = require('../src/quick-ask/answer-time');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
const { t } = require('../src/quick-ask/i18n');

const translator = language => (key, values) => t(language, key, values);

test('the label adds only as much date as the reader needs', () => {
  const now = new Date(2026, 11, 25, 0, 10);
  const label = (language, ...date) => answerTimeLabel(new Date(...date), now, language, translator(language));
  assert.deepEqual([[2026, 11, 25, 0, 5], [2026, 11, 24, 23, 59], [2026, 11, 20, 14, 32], [2025, 11, 25, 14, 32]].map(date => label('zh-CN', ...date)),
    ['00:05', '昨天 23:59', '12月20日 14:32', '2025年12月25日 14:32']);
  assert.deepEqual([[2026, 11, 25, 0, 5], [2026, 11, 24, 23, 59], [2026, 11, 20, 14, 32], [2025, 11, 25, 14, 32]].map(date => label('en', ...date)),
    ['00:05', 'Yesterday 23:59', 'Dec 20, 14:32', 'Dec 25, 2025, 14:32']);
});

test('a duration shows its two largest units and never zero', () => {
  assert.deepEqual([200, 4400, 65000, 3725000].map(value => durationLabel(value, translator('en'))), ['1 s', '4 s', '1 min 5 s', '1 h 2 min']);
  assert.equal(durationLabel(65000, translator('zh-CN')), '1 分 5 秒');
});

test('labels change at midnight and reset stops the timer', () => {
  let now = new Date(2026, 11, 25, 23, 50).getTime(), pending = null;
  const elements = [];
  const times = createAnswerTimes({
    ui: { createEl: () => { const element = {}; elements.push(element); return element; }, setText: (element, text) => { element.text = text; }, setTooltip: (element, text) => { element.tooltip = text; } },
    scheduler: { now: () => now, delay: (ms, run) => { pending = { ms, run }; return pending; }, cancelDelay: handle => { if (handle === pending) pending = null; } },
    translate: translator('en'), language: () => 'en',
  });
  times.render({}, { startedAt: new Date(2026, 11, 25, 23, 40).toISOString(), finishedAt: new Date(2026, 11, 25, 23, 42).toISOString() });
  times.render({}, { finishedAt: new Date(2026, 11, 24, 8, 0).toISOString() });
  assert.deepEqual(elements.map(element => element.text), ['23:42', 'Yesterday 08:00']);
  assert.deepEqual(elements.map(element => element.tooltip), ['Took 2 min 0 s', undefined]);
  assert.equal(pending.ms, 10 * 60 * 1000);
  now += pending.ms;
  pending.run();
  assert.deepEqual(elements.map(element => element.text), ['Yesterday 23:42', 'Dec 24, 08:00']);
  assert.equal(pending.ms, 24 * 60 * 60 * 1000);
  times.reset();
  assert.equal(pending, null);
});

test('a reopened answer keeps its recorded times, and an interrupted one claims none', () => {
  const at = { started: '2026-12-25T06:31:05.000Z', finished: '2026-12-25T06:32:10.000Z' };
  for (const processVersion of [undefined, 1]) for (const state of ['complete', 'stopped', 'interrupted']) {
    const messages = conversationFromRecords([
      { kind: 'turn/started', at: at.started, payload: { turnId: 'one', ...(processVersion && { processVersion }) } },
      { kind: 'item/input', at: at.started, payload: { item: { type: 'message', role: 'user', content: [{ text: 'Question' }] } } },
      { kind: 'item/output', at: at.finished, payload: { item: { type: 'message', role: 'assistant', content: [{ text: 'Answer' }] } } },
      { kind: 'turn/finished', at: at.finished, payload: { turnId: 'one', state, text: 'Answer' } },
    ]);
    const { startedAt, finishedAt } = messages.find(entry => entry.role === 'assistant');
    assert.deepEqual([startedAt, finishedAt], state === 'interrupted' ? [undefined, undefined] : [at.started, at.finished]);
    assert.equal(messages.find(entry => entry.role === 'user').finishedAt, undefined);
  }
});
