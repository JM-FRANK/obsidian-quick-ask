// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { matchPdfPages } = require('../src/quick-ask/pdf-search');
const { createPdfTools } = require('../src/quick-ask/pdf-tools');
const { estimateText } = require('../src/quick-ask/tokens');

function match(pattern, ...texts) {
  return matchPdfPages({ pattern, pages: texts.map((text, i) => ({ number: i + 1, text })) });
}

test('one multilingual search finds page 31 and rare hits survive both excerpt limits', () => {
  const pages = Array(222).fill('Other');
  pages.fill('备用', 0, 201);
  pages[30] += ' '.repeat(100) + 'The torque wrench is in cabinet 9.';
  const result = match('扳手|扭矩|工具|spanner|wrench|torque', ...pages);
  assert.equal(result.matches, 1);
  assert.match(result.lines[1], /^p\. 31: .*torque wrench is in cabinet 9\./);
  const { matches, lines } = match('备用|wrench', ...pages);
  assert.equal(matches, 201);
  assert.equal(lines.length, 21);
  assert.equal(lines[0], 'Pages per matched text: wrench 1, 备用 201.');
  const rare = lines.find(line => line.startsWith('p. 31:'));
  assert.match(rare, /wrench/);
  assert.doesNotMatch(rare, /备用/);
});

test('matches use Unicode, line anchors and literal spaces, never crossing pages', () => {
  const page = '扳手\n\nSpAnNeR';
  assert.equal(match('扳手', page).matches, 1);
  assert.equal(match('^spanner$', page).matches, 1);
  assert.equal(match('^\\p{Script=Han}+$', page).matches, 1);
  assert.equal(match('扳手.*spanner', page).matches, 0);
  assert.equal(match('扳手 spanner', page, '扳手 new spanner').matches, 0);
  assert.equal(match('扳手\\s+spanner', page, '扳手\n', 'Spanner').lines[0], 'Pages per matched text: 扳手 SpAnNeR 1.');
  for (const pattern of ['', '^|$', '(?=.)', 'missing']) assert.deepEqual(match(pattern, page), { matches: 0, lines: [] });
  assert.equal(match('(?=𝑥)|扳手', '𝑥扳手').lines[0], 'Pages per matched text: 扳手 1.');
});

test('counts use full matches once per page, preserving the first spelling and limiting only displayed labels', () => {
  assert.equal(match('wrench|扳手', 'Wrench WRENCH 扳手', 'wrench').lines[0], 'Pages per matched text: 扳手 1, Wrench 2.');
  const label = '𝑥'.repeat(60);
  assert.equal(match('.+', label + 'a', label + 'b').lines[0], 'Pages per matched text: ' + label + ' 1, ' + label + ' 1.');
  assert.equal(match('\\w+', 'a b c d e f g h i j k', 'a').lines[0],
    'Pages per matched text: b 1, c 1, d 1, e 1, f 1, g 1, h 1, i 1, j 1, k 1.');
});

test('one text broken over lines or written with another case or lookalike letter counts as one', () => {
  assert.equal(match('torque\\s+wrench', 'torque wrench', 'Torque\n\nwrench', 'torque  wrench').lines[0],
    'Pages per matched text: torque wrench 3.');
  // U+00B5 and U+03BC.
  assert.equal(match('\u03bcm|nm', '5 \u00b5m', '5 \u03bcm', 'nm').lines[0], 'Pages per matched text: nm 1, \u00b5m 2.');
  // The regex keeps the Turkish dotless i apart, so do the counts.
  assert.equal(match('dış|diş', 'dış', 'dış', 'diş').lines[0], 'Pages per matched text: diş 1, dış 2.');
});

test('a match as long as a paragraph is cut in the excerpt', () => {
  const { matches, lines } = match('error.*', 'a'.repeat(100) + 'error ' + 'b'.repeat(5000));
  assert.equal(matches, 1);
  assert.equal(lines[1], 'p. 1: ' + 'a'.repeat(80) + 'error ' + 'b'.repeat(274));
});

function fixture(t) {
  const path = 'book.pdf';
  const workers = [], reads = [];
  const files = {
    async open() {
      return { totalPages: 1, release() {},
        async readPage(number) { reads.push(number); return { kind: 'text', text: 'a'.repeat(48) }; } };
    },
    createSearchWorker(source) {
      const thread = new Worker(
        "const { parentPort } = require('node:worker_threads');" +
        "const self = { postMessage: value => parentPort.postMessage(value) };" + source +
        "parentPort.on('message', data => self.onmessage({ data }));", { eval: true });
      thread.on('message', data => thread.onmessage?.({ data }));
      thread.on('error', error => thread.onerror?.(error));
      t.mock.method(thread, 'terminate');
      t.after(() => thread.terminate.mock.calls[0]?.result ?? thread.terminate());
      workers.push(thread);
      return thread;
    },
  };
  const tools = createPdfTools({ files, allowlist: [path] });
  t.after(() => tools.release());
  const search = (pattern, signal, fits = () => true) =>
    tools.execute({ name: 'search-pdf', arguments: { path, pattern } }, {}, fits, signal);
  return { workers, reads, search, files };
}

test('validation and the worker accept redundant punctuation escapes without losing Unicode semantics', async t => {
  const { search, files } = fixture(t);
  files.open = async () => ({ totalPages: 1, release() {},
    readPage: async () => ({ kind: 'text', text: 'A-文%:.' }) });
  assert.equal((await search('(?i)^a\\-\\p{Script=Han}\\%\\:\\.$')).matches, 1);
  assert.equal(match('[a\\-z]', 'm').matches, 0);
  assert.equal(match('[a\\-z]', '-').matches, 1);
  assert.equal(match('\\\\-', '\\-', '-').matches, 1);
  assert.equal((await search('(?i)\\%\\p{Bad}')).ok, false);
  for (const ch of `,=!"#&'<>@_~;\` ，-%:`) assert.equal(match('^\\' + ch + '$', ch).matches, 1, ch);
  assert.equal(match('[\\w\\,\\-]+$', 'a,-').matches, 1);
  assert.throws(() => match('\\h', 'h'), /Invalid escape/);
});

test('invalid Unicode patterns report the engine reason once before reading pages', async t => {
  const { search, reads, workers } = fixture(t);
  const result = await search('\\q');
  assert.equal(result.ok, false);
  assert.match(result.output, /^Invalid regular expression: .*Invalid escape$/);
  assert.equal(result.output.split('Invalid regular expression:').length, 2);
  assert.deepEqual(reads, []);
  assert.deepEqual(workers, []);
});

test('a runaway match times out off-thread and the next search reuses the same page', async t => {
  const { search, workers, reads } = fixture(t);
  const start = performance.now();
  let responsive = false;
  setTimeout(() => { responsive = true; }, 50);
  const result = await search('(.+)+#');
  const elapsed = performance.now() - start;
  assert.equal(responsive, true);
  assert.equal(result.output, 'Search timed out. Use a simpler pattern.');
  assert.ok(elapsed >= 1900 && elapsed < 4000, String(elapsed));
  assert.equal(workers[0].terminate.mock.callCount(), 1);
  assert.equal((await search('a')).matches, 1);
  assert.deepEqual(reads, [1]);
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminate.mock.callCount(), 1);
});

test('Stop terminates the active worker without waiting for the timeout or discarding the book', async t => {
  const { search, workers, reads } = fixture(t);
  const controller = new AbortController();
  const pending = search('(.+)+#', controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers.length, 1);
  const start = performance.now();
  controller.abort();
  assert.equal((await pending).output, 'Cancelled');
  assert.ok(performance.now() - start < 500);
  assert.equal(workers[0].terminate.mock.callCount(), 1);
  assert.equal((await search('^')).output, '<quick_ask_context>\n0 matches.\n</quick_ask_context>');
  assert.deepEqual(reads, [1]);
});

test('worker errors and failed posts terminate the worker and leave the cache usable', async t => {
  const { search, files, reads } = fixture(t);
  t.mock.method(console, 'error', () => {});
  const create = t.mock.method(files, 'createSearchWorker');
  for (const failure of ['onerror', 'onmessageerror', 'postMessage']) {
    const worker = { terminate: t.mock.fn(), postMessage() {
      if (failure === 'postMessage') throw new Error('post failed');
      this[failure]({ message: 'failed' });
    } };
    create.mock.mockImplementationOnce(() => worker);
    assert.equal((await search('a')).ok, false);
    assert.equal(worker.terminate.mock.callCount(), 1);
  }
  assert.equal((await search('a')).ok, true);
  assert.deepEqual(reads, [1]);
});

test('the context estimate includes the counts line and the complete excerpt', async t => {
  const { search } = fixture(t);
  const output = '<quick_ask_context>\n1 match.\nPages per matched text: a 1.\np. 1: ' + 'a'.repeat(48) + '\n</quick_ask_context>';
  const costs = [];
  const result = await search('a', undefined, (path, tokens = 0) => {
    costs.push(tokens);
    return tokens < estimateText(output);
  });
  assert.equal(result.status, 'context');
  assert.deepEqual(costs, [0, estimateText(output)]);
});
