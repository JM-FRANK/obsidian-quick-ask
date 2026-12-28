// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { QuickAskSessionStore, replayRecords } = require('../src/quick-ask/sessions');
const { createConversation } = require('../src/quick-ask/conversation');
const { createContextTracker } = require('../src/quick-ask/tracking');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
const { buildExport, parseExport } = require('../src/quick-ask/portability');
const { cleanupImages } = require('../src/quick-ask/image-cleanup');
const { measureItems } = require('../src/quick-ask/compaction');
const { createPdfTools } = require('../src/quick-ask/pdf-tools');

const protocols = ['responses', 'chat-completions', 'anthropic-messages'];
const textModel = 'deepseek-v4-pro';
const hiddenPage = '[Page image not included: the model used for this question cannot view images.]';
const paper = 'papers/a&b.pdf';
const text = (number, text) => ({ number, kind: 'text', text });
const pdf = (pages, path = paper) => ({ path, totalPages: 200, content: 'pages', pages });
const outline = { path: 'book.pdf', totalPages: 500, content: 'outline', outline: 'Introduction p.1', pages: [] };
const draft = { version: 1, composer: 'Ask', pending: { files: [], selections: [] }, images: [] };
const history = body => body.input ?? body.messages;
const blocks = body => history(body).flatMap(item => typeof item.content === 'string'
  ? [{ type: 'text', text: item.content }] : item.content);
const images = body => blocks(body).filter(block => ['input_image', 'image_url', 'image'].includes(block.type));
const envelope = body => history(body).find(item => item.role === 'user' && JSON.stringify(item.content).includes('<quick_ask_context>'));
const frame = data => 'data: ' + JSON.stringify(data) + '\n\n';

function reply(url, inputTokens) {
  if (url.endsWith('/responses')) return frame({ type: 'response.created', response: { id: 'r' } })
    + frame({ type: 'response.output_text.delta', delta: 'Answer' })
    + frame({ type: 'response.completed', response: { id: 'r' } });
  if (url.endsWith('/chat/completions')) return frame({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' },
    finish_reason: 'stop' }], ...(inputTokens && { usage: { prompt_tokens: inputTokens, completion_tokens: 1 } }) }) + 'data: [DONE]\n\n';
  assert.ok(url.endsWith('/messages'));
  return frame({ type: 'message_start', message: { id: 'm' } })
    + frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Answer' } })
    + frame({ type: 'content_block_stop', index: 0 })
    + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + frame({ type: 'message_stop' });
}

async function fixture(protocol = 'responses', contextWindowTokens = 200000) {
  const files = new Map();
  const scheduler = { now: () => 1, delay: (ms, fn) => setTimeout(fn, ms), cancelDelay: clearTimeout,
    frame: fn => setTimeout(fn, 0), cancelFrame: clearTimeout };
  const requests = [], reads = [], writes = [];
  const adapter = {
    exists: async path => files.has(path), mkdir: async () => {}, read: async path => files.get(path),
    write: async (path, text) => files.set(path, text), append: async (path, text) => files.set(path, files.get(path) + text),
  };
  const store = new QuickAskSessionStore({ pluginData: { dataAdapter: adapter }, scheduler });
  adapter.remove = async path => files.delete(path);
  adapter.list = async dir => ({ files: [...files.keys()].filter(key => key.startsWith(dir + '/')) });
  adapter.process = async (path, fn) => {
    const value = fn(files.get(path));
    files.set(path, value);
    writes.push(value);
  };
  const config = { baseUrl: 'https://example.test/v1', secretId: 'test', model: 'gpt-5', protocol, contextWindowTokens };
  const { id } = await store.createSession({ config });
  const path = store.adapterPathFor(id);
  const attachment = { path: 'a.png', size: 3, sha256: 'f'.repeat(64), url: 'data:image/png;base64,YWJj' };
  function scan(number, split = false, path = paper, size = 3) {
    return { number, kind: 'image', images: (split ? ['top', 'bottom'] : [null]).map(part => {
      const suffix = number + (part ? '-' + part : '');
      const sha256 = (number * 3 + Number(part === 'bottom')).toString(16).padStart(64, '0');
      const storedPath = 'quick-ask/image-cache/' + sha256 + '.webp';
      const file = { path: storedPath, size, sha256, url: 'data:image/webp;base64,' + Buffer.from(suffix).toString('base64') };
      files.set(storedPath, file);
      return { part, image: { ...file, storedPath, path: path + '#page=' + suffix } };
    }) };
  }
  const environment = { scheduler, secrets: { resolve: () => 'test' },
    network: { AbortController, async fetch(url, { body }) {
      requests.push(JSON.parse(body));
      if (f.reject) {
        const error = JSON.stringify({ error: { message: f.reject } });
        return { status: 400, body: [error], text: async () => error };
      }
      if (f.nextReply) {
        const response = f.nextReply;
        delete f.nextReply;
        return { status: 200, body: [response] };
      }
      return { status: 200, body: [reply(url, f.inputTokens)] };
    } },
    images: { async readForSend(paths) {
      reads.push(...paths);
      return paths.map(path => path === attachment.path ? attachment : files.get(path)).filter(Boolean);
    } } };
  const f = { store, environment, settings: { ...config }, requests, reads, files, writes, id, scan, raw: () => files.get(path), log: () => store.readLog(id) };
  f.open = async (key = id) => {
    f.tracker = createContextTracker({ onEvent: ({ kind, ...payload }) => store.append(key, kind, payload) });
    f.runtime = createConversation({ sessionStore: store, environment, tracker: f.tracker, getContextBudget: f.budget, getSettings: () => ({ quickAsk: f.settings }) });
    const { parsed } = await f.runtime.load(key);
    f.ask = async (options = {}, question = 'Ask') => {
      const result = await f.runtime.send(key, question, options);
      assert.equal(result.status, 'complete', JSON.stringify(result.error ?? result));
      return requests.at(-1);
    };
    return parsed;
  };
  await f.open();
  return f;
}

for (const [index, protocol] of protocols.entries()) {
  test(protocol + ' sends PDF selection snapshots, counts the text and replays the same request bytes', async () => {
    const f = await fixture(protocol);
    const reads = [];
    f.environment.vault = { readText: path => reads.push(path) };
    const single = { path: paper, page: 9, text: '  left\nright  ' };
    const both = { path: paper, page: 9, endPage: 10, text: 'sup-4784\nported by' };
    const additions = [single, both].map(item => ({ kind: 'selection', ...item }));
    const pdfs = [{ ...pdf([], paper), content: 'outline', outline: null }];
    const estimate = additions => f.runtime.pricePendingRequest(f.runtime.stateFor(f.id), { question: 'Ask', additions, pdfs });
    assert.ok((await estimate(additions)).occupancy.tokens > (await estimate([])).occupancy.tokens);
    const body = await f.ask({ additions, pdfs });
    const expected = [
      '<quick_ask_context>',
      '<context_pdf path="papers/a&amp;b.pdf" total_pages="200" content="outline">',
      '<outline>', 'This PDF has no outline.', '</outline>', '</context_pdf>',
      '<context_selection path="papers/a&amp;b.pdf" page="9">', single.text, '</context_selection>',
      '<context_selection path="papers/a&amp;b.pdf" page="9-10">', both.text, '</context_selection>',
      '</quick_ask_context>',
    ].join('\n');
    assert.ok(blocks(body).some(block => block.text === expected));
    const { records } = await f.log();
    const start = records.find(record => record.kind === 'turn/started');
    assert.equal(start.payload.rendererVersion, 12);
    assert.deepEqual(start.payload.additions, additions);
    assert.deepEqual(records.filter(record => record.kind === 'context/selection-added').map(r => r.payload), [single, both]);
    assert.deepEqual(reads, []);
    const checkpoint = f.raw();
    const next = await f.ask({ additions: [additions[0]] }, 'Again');
    assert.equal(JSON.stringify(next).split('<context_pdf path=').length, 2);
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    const parsed = await f.open();
    assert.deepEqual(conversationFromRecords(parsed.records).find(entry => entry.role === 'user').selections, [single, both]);
    assert.equal(JSON.stringify(await f.ask({ additions: [additions[0]] }, 'Again')), JSON.stringify(next));
  });

  test(protocol + ' records missing page images once, even across switches and restart', async () => {
    const f = await fixture(protocol);
    const switchTo = async model => assert.equal((await f.runtime.configure(f.id, { model })).status, 'committed');
    const pdfs = [pdf([text(1, 'Keep this'), f.scan(2), f.scan(3, true)])];
    await switchTo(textModel + '-2026-12-27');
    const body = await f.ask({ pdfs });
    const wire = JSON.stringify(body);
    assert.doesNotMatch(wire, /get-image|data:image|<image ref=/);
    assert.match(wire, /Keep this/);
    assert.equal(wire.split(hiddenPage).length, 3);
    assert.ok(body.tools.some(tool => (tool.function ?? tool).name === 'read-pdf-pages'));
    assert.ok(body.tools.some(tool => (tool.function ?? tool).name === 'search-pdf'));
    const input = (await f.log()).records.find(r => r.kind === 'history/input').payload;
    assert.deepEqual(input.pdfs[0].pages.slice(1), [2, 3].map(number => ({ number, kind: 'image', images: [] })));
    assert.doesNotMatch(f.raw(), /retained-images-v1|storedPath|supportsImages/);
    await switchTo('gpt-4o');
    const checkpoint = f.raw();
    const next = await f.ask();
    assert.deepEqual(envelope(next), envelope(body));
    assert.equal(images(next).length, 0);
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    await f.open();
    assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
    assert.deepEqual(f.reads, []);
    const sent = await f.ask({ pdfs });
    assert.equal(images(sent).length, 3);
    assert.equal(JSON.stringify(sent).split(hiddenPage).length, 3);
    const before = f.raw();
    const refused = await f.runtime.configure(f.id, { model: textModel });
    assert.equal(refused.error.code, 'HISTORY_HAS_IMAGES');
    assert.equal(refused.error.turnNumber, 3);
    assert.equal(f.raw(), before);
  });

  test(protocol + ' projects one structured PDF input, keeps labels adjacent and replays identical bytes', async () => {
    const f = await fixture(protocol);
    const pdfs = [{ path: paper, totalPages: 4, content: 'full',
      pages: [f.scan(4), text(1, 'OnlyOnce'), f.scan(2, true), text(3, '')] },
      outline, { ...pdf([text(8, 'Eight'), text(6, 'Six'), text(7, 'Seven'), text(11, 'Eleven')], 'long.pdf'), outline: null }];
    const additions = [{ kind: 'file', path: 'note.md', text: 'Note' },
      { kind: 'selection', path: 'note.md', startLine: 1, startUnit: 1, text: 'Note' }];
    const body = await f.ask({ pdfs, images: ['a.png'], additions });
    const parts = envelope(body).content;
    const xml = parts[0].text;
    assert.match(xml, /<context_file .*<context_pdf path="papers\/a&amp;b.pdf" total_pages="4" content="full">.*<context_selection /s);
    assert.match(xml, /<page number="1">\nOnlyOnce\n<\/page>\n<page number="2">\n<image ref="p2-top"\/>\n<image ref="p2-bottom"\/>/);
    assert.doesNotMatch(xml, /<page number="3">/);
    assert.match(xml, /content="outline">\n<outline>\nIntroduction p.1/);
    assert.match(xml, /content="pages" included_pages="6-8,11">\n<outline>\nThis PDF has no outline\./);
    const checkParts = (body, i) => {
      const [xml, ...pairs] = envelope(body).content;
      assert.equal(xml.text, parts[0].text);
      assert.deepEqual(pairs.map(block => block.text ?? block.type),
        ['p2-top', 'p2-bottom', 'p4'].flatMap(ref => [paper + ' ' + ref, ['input_image', 'image_url', 'image'][i]]));
      assert.equal(images(body).length, 4);
    };
    checkParts(body, index);
    assert.equal(history(body).at(-1).content[0].text, 'Ask');
    assert.equal(history(body).at(-1).content.length, 2);
    const snapshot = f.runtime.snapshot(f.id);
    assert.deepEqual(snapshot.pdfs[0], { path: paper, content: 'full', pages: [1, 2, 3, 4], totalPages: 4 });
    assert.deepEqual([...f.runtime.stateFor(f.id).authorizedImagePaths], ['a.png']);
    const records = (await f.log()).records;
    const input = records.find(r => r.kind === 'history/input').payload;
    const start = records.find(r => r.kind === 'turn/started');
    assert.deepEqual(records[start.seq - 1].payload, { features: ['pdf-input-v1'], minVersion: '1.2.0' });
    assert.ok(f.writes.find(raw => raw.includes('pdf-input-v1')).includes('turn/started'));
    assert.deepEqual(start.payload.pdfs[0], { path: paper, content: 'full', pages: [1, 2, 3, 4] });
    assert.equal(input.event.blocks[input.pdfIndex].purpose, 'context');
    assert.doesNotMatch(JSON.stringify(input.event), /OnlyOnce|context_pdf/);
    assert.equal(f.raw().split('OnlyOnce').length, 2);
    assert.doesNotMatch(f.raw(), /data:image/);
    const checkpoint = f.raw();
    const next = await f.ask({}, 'Follow up');
    assert.equal(JSON.stringify(envelope(next)), JSON.stringify(envelope(body)));
    // Restart at the exact same boundary and submit the same next question.
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    const parsed = await f.open();
    assert.deepEqual(conversationFromRecords(parsed.records).find(entry => entry.role === 'user').pdfs, snapshot.pdfs);
    assert.deepEqual([...f.runtime.stateFor(f.id).authorizedImagePaths], ['a.png']);
    assert.deepEqual(f.runtime.snapshot(f.id).pdfs, snapshot.pdfs);
    const replay = await f.ask({}, 'Follow up');
    assert.equal(JSON.stringify(replay), JSON.stringify(next));
    assert.equal(JSON.stringify(envelope(replay)), JSON.stringify(envelope(body)));
    assert.ok(f.reads.every(path => !path.includes('#page=')));
    assert.equal((await f.runtime.configure(f.id, { model: 'gpt-4o' })).status, 'committed');
    checkParts(await f.ask(), index);
    const other = (index + 1) % protocols.length;
    assert.equal((await f.runtime.configure(f.id, { protocol: protocols[other] })).status, 'committed');
    checkParts(await f.ask(), other);
    assert.ok(checkpoint.includes('retained-images-v1'));
  });

  test(protocol + ' compacts earlier bodies once and leaves recent PDF messages verbatim', async () => {
    const f = await fixture(protocol, 70000);
    const scan = f.scan(2, false, 'book.pdf');
    await f.ask({ pdfs: [outline], additions: [{ kind: 'selection', path: outline.path, page: 9, text: 'OldQuote' }] });
    await f.ask({ pdfs: [pdf([text(1, 'OldBody ' + 'material '.repeat(18000)), scan], 'book.pdf')] });
    const recent = await f.ask({ pdfs: [pdf([text(1, 'RecentBody'), f.scan(3)])],
      additions: [{ kind: 'selection', path: paper, page: 1, endPage: 2, text: 'RecentQuote' }] });
    const expected = history(recent).find(item => JSON.stringify(item).includes('RecentBody'));
    await f.ask({}, 'Latest');
    assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
    assert.match(JSON.stringify(f.requests.at(-1)), /OldBody/);
    await f.open();
    const body = await f.ask();
    const wire = JSON.stringify(body);
    assert.doesNotMatch(wire, /OldBody|OldQuote/);
    assert.match(wire, /RecentQuote/);
    assert.equal(wire.split('content=\\"reference\\"').length, 2);
    assert.ok(wire.indexOf('</compacted-summary>') < wire.indexOf('<context_pdf path='));
    assert.match(wire, /Introduction p.1.*Call read-pdf-pages to read its pages again\./);
    assert.deepEqual(history(body).find(item => JSON.stringify(item).includes('RecentBody')), expected);
    assert.equal(images(body).length, 1);
    assert.equal(images(await f.ask({ pdfs: [pdf([scan], 'book.pdf')] })).length, 2);
  });
}

test('a small recent PDF stays with the latest question when the entire history fits the tail budget', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [pdf([text(1, 'earlier '.repeat(2000))])] });
  const recent = await f.ask({ pdfs: [pdf([text(1, 'Recent'), f.scan(2, true, 'new.pdf')], 'new.pdf')] });
  const find = body => history(body).find(item => JSON.stringify(item).includes('Recent'));
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.open();
  const next = await f.ask();
  assert.deepEqual(find(next), find(recent));
  assert.equal(images(next).length, 2);
});

test('the newest PDF stays with its question even when its scans exceed the tail budget', async () => {
  const f = await fixture('chat-completions', 40000);
  await f.ask({}, 'older '.repeat(2000));
  await f.ask({ pdfs: [pdf([f.scan(1), f.scan(2), f.scan(3)])] }, 'Latest');
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  assert.equal(images(await f.ask()).length, 3);
});

test('the shrink gate counts the PDF reference and outline that would follow the summary', async () => {
  const f = await fixture();
  const chapters = Array.from({ length: 120 }, (_, i) => 'Chapter ' + i + ' Topic p.' + (i + 1));
  await f.ask({ pdfs: [{ ...outline, outline: chapters.join('\n') }] });
  await f.ask({}, 'Recent');
  assert.deepEqual(await f.runtime.compactNow(f.id), { status: 'rejected', reason: 'no-shrink' });
  assert.equal((await f.log()).records.findLast(r => r.kind === 'compaction/end').payload.error.code, 'NO_SHRINK');
  await f.open();
  assert.match(JSON.stringify(await f.ask()), /Chapter 119 Topic p.120/);
});

test('compacted references follow the attached file through a move, removal and restart', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [outline, pdf([text(1, 'material '.repeat(2000))])] });
  await f.ask();
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  assert.ok(f.tracker.renamedFile('book.pdf', 'new.pdf'));
  assert.ok(f.tracker.deletedFile(paper));
  await f.store.tails.get(f.id);
  await f.open();
  const body = await f.ask();
  const reference = blocks(body).find(block => block.text?.includes('<context_pdf path=')).text;
  assert.match(reference, /<context_pdf path="new.pdf".*content="reference">/);
  assert.doesNotMatch(reference, /papers|book.pdf/);
  assert.match(JSON.stringify(body), /context_file_renamed.*context_file_deleted/);
});

test('a replacement page at the same path is sent once per version across restarts', async () => {
  const f = await fixture();
  const old = f.scan(1), replacement = f.scan(2);
  replacement.number = 1;
  replacement.images[0].image.path = old.images[0].image.path;
  const urls = [old, replacement].map(page => page.images[0].image.url);
  await f.ask({ pdfs: [pdf([old])] });
  for (const page of [replacement, replacement, old]) {
    await f.open();
    const body = await f.ask({ pdfs: [pdf([page])] });
    assert.deepEqual(images(body).map(block => block.image_url), urls);
  }
  const inputs = (await f.log()).records.filter(r => r.kind === 'history/input');
  assert.deepEqual(inputs.map(r => !!r.payload.pdfs[0].pages[0].images[0].referenceOnly), [false, false, true, true]);
});

test('a PDF path may contain a colon or backslash, as a note path can', async () => {
  const f = await fixture();
  const path = 'papers/Part 1: a\\b.pdf';
  const body = await f.ask({ pdfs: [pdf([text(1, 'Body'), f.scan(2, false, path)], path)] });
  await f.open();
  assert.deepEqual((await f.ask({}, 'Again')).input.slice(0, body.input.length), body.input);
  assert.equal(images(body).length, 1);
});

test('PDF images share both request limits, leave attachment slots alone and can be sent again after eviction', async () => {
  const f = await fixture('responses', 400000);
  const scans = Array.from({ length: 99 }, (_, i) => f.scan(i + 1));
  const first = await f.ask({ pdfs: [pdf(scans)], images: ['a.png'] });
  assert.equal(images(first).length, 100);
  const duplicate = await f.ask({ pdfs: [pdf([scans[0]])] });
  assert.equal(images(duplicate).length, 100);
  assert.deepEqual((await f.log()).records.findLast(r => r.kind === 'history/input').payload.pdfs[0].pages[0].images,
    [{ part: null, referenceOnly: true }]);
  await f.open();
  const limited = await f.ask({ pdfs: [pdf([f.scan(100)])] });
  assert.equal(images(limited).length, 75);
  const omitted = '[Image omitted: p1 was removed to stay within the request size limit. Call read-pdf-pages to view it again.]';
  assert.ok(blocks(limited).some(block => block.text === omitted));
  assert.equal((await f.log()).records.find(r => r.kind === 'session/images').payload.changes.length, 26);
  await f.open();
  const restored = await f.ask({ pdfs: [pdf([scans[0]])] });
  assert.equal(images(restored).length, 76);
  assert.equal(blocks(restored).filter(block => block.text === omitted).length, 1);
  assert.equal((await f.runtime.send(f.id, 'Too many', { pdfs: [pdf([...scans, f.scan(100), f.scan(101)])] })).error.code, 'IMAGE_TOTAL');
  const huge = Array.from({ length: 6 }, (_, i) => f.scan(i + 1, false, 'big.pdf', 6000000));
  assert.equal((await f.runtime.send(f.id, 'Too big', { pdfs: [pdf(huge, 'big.pdf')] })).error.code, 'IMAGE_TOTAL');
});

test('omitted PDF pages consume neither image limit and never evict or read stored images', async () => {
  const f = await fixture('chat-completions', 40000);
  await f.ask({ images: ['a.png'] });
  f.settings.providerProfiles = [{ id: 'default', baseUrl: f.settings.baseUrl, secretId: 'test',
    models: [{ id: 'gpt-5', contextWindowTokens: 40000, supportsImages: false }] }];
  const many = pdf(Array.from({ length: 101 }, (_, i) => f.scan(i + 2)));
  const large = pdf(Array.from({ length: 6 }, (_, i) => f.scan(i + 1, false, 'big.pdf', 6000000)), 'big.pdf');
  for (const input of [many, large]) {
    const body = await f.ask({ pdfs: [input] });
    assert.equal(images(body).length, 1);
    assert.doesNotMatch(JSON.stringify(body), /Image omitted|<image ref=/);
    await f.open();
  }
  const state = f.runtime.stateFor(f.id);
  assert.equal(state.imageHistory.pdfTokens(state.items), 0);
  assert.equal(state.imageHistory.keys(state.items).length, 1);
  assert.ok(f.runtime.snapshot(f.id).price.components.history < 10000);
  assert.ok(f.reads.every(path => path === 'a.png'));
  assert.doesNotMatch(f.raw(), /session\/images/);
  const pending = pdf(Array.from({ length: 10 }, (_, i) => ({ number: i + 103, kind: 'image', images: [] })));
  const blocked = await f.runtime.pricePendingRequest(state, {
    question: 'Read', additions: [], allowCompaction: false, pdfs: [pending, pdf([text(1, 'material '.repeat(50000))], 'other.pdf')],
  });
  assert.equal(blocked.status, 'capacity');
  assert.ok(blocked.contributors.find(entry => entry.path === paper).tokens < 2500);
});

test('compaction measures and sends the text-only prefix without reading either prefix or tail images', async () => {
  const f = await fixture();
  assert.equal((await f.runtime.configure(f.id, { model: textModel })).status, 'committed');
  await f.ask({ pdfs: [pdf([text(1, 'material '.repeat(2000)), f.scan(2, true)])] });
  await f.ask({ pdfs: [pdf([f.scan(3)])] });
  f.reads.length = 0;
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  const summary = f.requests.at(-1);
  assert.ok(JSON.stringify(summary).includes(hiddenPage));
  assert.equal(images(summary).length, 0);
  const end = (await f.log()).records.find(r => r.kind === 'compaction/end').payload;
  assert.equal(end.estimatedBefore, measureItems(summary.input.slice(1, -1)));
  assert.ok(JSON.stringify(await f.ask()).includes(hiddenPage));
  assert.deepEqual(f.reads, []);
  assert.doesNotMatch(f.raw(), /session\/images/);
});

const getImageReply = frame({ type: 'response.created', response: { id: 'r' } })
  + frame({ type: 'response.completed', response: { id: 'r', output: [{ type: 'function_call', id: 'fc',
    call_id: 'read', name: 'get-image', arguments: JSON.stringify({ path: 'a.png', sourcePath: null }) }] } });

test('a staged question freezes support through tools. Turning it off keeps all accepted images', async () => {
  const f = await fixture();
  const model = { id: f.settings.model, supportsImages: true };
  f.settings.providerProfiles = [{ id: 'p', baseUrl: f.settings.baseUrl, secretId: 'test', models: [model] }];
  const reservation = f.runtime.reserveSend(f.id);
  model.supportsImages = false;
  f.nextReply = getImageReply;
  const body = await f.ask({ reservation, images: ['a.png'], pdfs: [pdf([f.scan(1)])] });
  reservation.release();
  assert.ok(f.requests.every(request => request.tools.some(tool => tool.name === 'get-image')));
  assert.equal(body.input.find(item => item.type === 'function_call_output').output[1].image_url, 'data:image/png;base64,YWJj');
  await f.open();
  const before = f.raw();
  f.reads.length = 0;
  const denied = await f.runtime.send(f.id, 'Stop', { images: ['a.png'] });
  assert.deepEqual(denied, { status: 'failed', accepted: false, error: { code: 'IMAGE_UNSUPPORTED' } });
  assert.equal(f.raw(), before);
  assert.deepEqual(f.reads, []);
  f.nextReply = getImageReply;
  const next = await f.ask({ pdfs: [pdf([f.scan(2)])] });
  assert.ok(!next.tools.some(tool => tool.name === 'get-image'));
  assert.equal(JSON.stringify(next).split('data:image/').length, 4);
  assert.ok(JSON.stringify(next).includes(hiddenPage));
  assert.match(next.input.findLast(item => item.type === 'function_call_output').output, /Image unavailable/);
  assert.doesNotMatch(f.raw(), /supportsImages/);
});

test('an attachment prevents a model switch until withdrawal, eviction or compaction', async () => {
  for (const action of ['withdraw', 'evict', 'compact']) {
    const f = await fixture();
    await f.ask({ images: ['a.png'], editDraft: draft }, 'Material '.repeat(3000));
    const change = () => f.runtime.configure(f.id, { model: textModel, protocol: 'chat-completions' });
    const refused = await change();
    assert.equal(refused.error.code, 'HISTORY_HAS_IMAGES');
    assert.equal(refused.error.turnNumber, 1);
    if (action === 'withdraw') assert.equal((await f.runtime.withdraw(f.id)).status, 'committed');
    if (action === 'evict') {
      await f.store.append(f.id, 'session/images', { changes: [
        { target: JSON.stringify([refused.error.turnId, null, 0]), placeholder: 'Image omitted' },
      ] });
    }
    if (action === 'compact') {
      await f.ask();
      assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
    }
    assert.equal((await change()).status, 'committed', action);
    assert.equal(images(await f.ask()).length, 0);
  }
});

test('an unlisted model with an explicit choice reports provider rejection without retry', async () => {
  const f = await fixture();
  f.settings.providerProfiles = [{ id: 'p', baseUrl: f.settings.baseUrl, secretId: 'test',
    models: [{ id: 'custom', supportsImages: true }] }];
  await f.runtime.configure(f.id, { model: 'custom' });
  f.reject = 'This model does not support images.';
  const result = await f.runtime.send(f.id, 'Read', { pdfs: [pdf([f.scan(1)])] });
  assert.equal(result.error.message, f.reject);
  assert.equal(f.requests.length, 1);
  assert.equal(images(f.requests[0]).length, 1);
});

test('a 128k preflight after restart prices the 75 surviving halves without triggering compaction', async () => {
  const f = await fixture('chat-completions', 128000);
  assert.equal((await f.runtime.configure(f.id, { model: 'deepseek-flash' })).status, 'committed');
  const pages = (first, count) => [{ ...pdf(Array.from({ length: count }, (_, i) =>
    f.scan(first + i, true, outline.path)), outline.path), totalPages: outline.totalPages }];
  await f.ask({ pdfs: [outline] });
  await f.ask({ pdfs: pages(1, 25) });
  await f.open();
  const state = f.runtime.stateFor(f.id);
  const pdfs = pages(26, 26);
  const before = f.raw();
  const pending = await f.runtime.pricePendingRequest(state, { question: 'Ask', additions: [], pdfs });
  assert.equal(f.raw(), before);
  assert.deepEqual(f.reads, []);
  assert.equal(state.imageHistory.pdfTokens(state.items), 25 * 2500);
  assert.equal(pending.needsCompaction, false);
  assert.equal(pending.blocked, false);
  const body = await f.ask({ pdfs });
  assert.equal(images(body).length, 75);
  assert.equal((await f.log()).records.find(r => r.kind === 'session/images').payload.changes.length, 27);
  assert.doesNotMatch(f.raw(), /compaction\/start/);
  assert.equal(state.imageHistory.pdfTokens(state.items), 75 * 1250);
  const after = f.runtime.snapshot(f.id).occupancy.tokens;
  assert.equal(after, pending.occupancy.tokens + measureItems([state.items.at(-1)]));
});

test('preflight counts attachments and tool images separately and protects reselected halves', async () => {
  const f = await fixture('responses', 400000);
  const first = f.scan(1, true);
  await f.ask({ pdfs: [pdf([first, ...Array.from({ length: 96 }, (_, i) => f.scan(i + 2))])], images: ['a.png'] });
  f.nextReply = getImageReply;
  await f.ask();
  await f.open();
  const state = f.runtime.stateFor(f.id);
  const pdfs = [pdf([first])];
  const pending = await f.runtime.pricePendingRequest(state, { question: 'Ask', pdfs, images: [{ path: 'a.png' }] });
  assert.equal(state.imageHistory.keys(state.items).length, 100);
  await f.ask({ pdfs, images: ['a.png'] });
  assert.equal(state.imageHistory.keys(state.items).length, 75);
  assert.equal(state.imageHistory.pdfTokens(state.items), 71 * 2500);
  assert.equal(f.runtime.snapshot(f.id).occupancy.tokens, pending.occupancy.tokens + measureItems([state.items.at(-1)]));
});

test('the 45 MB base64 boundary includes old PDF pages and new attachments', async () => {
  const f = await fixture();
  const pages = Array.from({ length: 5 }, (_, i) => f.scan(i + 1, false, paper, 6750000));
  assert.equal(images(await f.ask({ pdfs: [pdf(pages)] })).length, 5);
  const state = f.runtime.stateFor(f.id);
  const pending = await f.runtime.pricePendingRequest(state, { question: 'Ask', additions: [], images: [{ path: 'a.png', size: 3 }] });
  assert.deepEqual(f.reads, []);
  assert.equal(state.imageHistory.pdfTokens(state.items), 12500);
  const body = await f.ask({ images: ['a.png'] });
  assert.equal(images(body).length, 4);
  assert.equal(state.imageHistory.pdfTokens(state.items), 7500);
  assert.equal(f.runtime.snapshot(f.id).occupancy.tokens, pending.occupancy.tokens + measureItems([state.items.at(-1)]));
  assert.match(JSON.stringify(body), /p1 was removed.*p2 was removed/);
  assert.deepEqual([...f.runtime.stateFor(f.id).authorizedImagePaths], ['a.png']);
});

test('PDF-only input survives export, import and file damage. Cleanup respects other sessions', async () => {
  const f = await fixture();
  const scans = [f.scan(1), f.scan(2), f.scan(3)];
  const [missing, damaged, shared] = scans.map(page => page.images[0].image.storedPath);
  const first = await f.ask({ pdfs: [pdf(scans)] });
  const data = JSON.stringify(buildExport({ sessions: [{ id: f.id, ...await f.log() }] }));
  assert.doesNotMatch(data, /data:image/);
  const [copy] = parseExport(data).export.sessions;
  const id = await f.store.importSession({ ...copy, id: 'copy' });
  await f.open(id);
  assert.deepEqual(envelope(await f.ask()), envelope(first));
  f.files.delete(missing);
  f.files.get(damaged).size++;
  const body = await f.ask();
  assert.equal(images(body).length, 1);
  assert.match(JSON.stringify(body), /p1 could not be found\. Call read-pdf-pages.*p2 has changed since it was sent\. Call read-pdf-pages/);
  const options = { store: f.store, drafts: new Map(), openDrafts: () => [], busy: () => false };
  for (const key of [f.id, id]) {
    const deleted = await f.store.readLog(key);
    await f.store.delete(key);
    await cleanupImages({ ...options, deleted });
    assert.equal(f.files.has(shared), key === f.id);
  }
});

test('rename and delete use note lifecycle messages without authorizing a file or tracking a text baseline', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [outline] });
  assert.deepEqual(f.tracker.allowlist(), []);
  assert.deepEqual(f.tracker.trackedFiles(), []);
  assert.ok(f.tracker.renamedFile('book.pdf', 'moved/book.pdf'));
  await f.store.tails.get(f.id);
  await f.open();
  assert.match(JSON.stringify(await f.ask()), /context_file_renamed.*book.pdf.*moved\/book.pdf/);
  assert.ok(f.tracker.deletedFile('moved/book.pdf'));
  const deleted = await f.ask();
  assert.match(JSON.stringify(deleted), /context_file_deleted.*moved\/book.pdf/);
  await f.open();
  assert.deepEqual(f.tracker.pdfAllowlist(), ['moved/book.pdf']);
  assert.equal(JSON.stringify(await f.ask()).split('<context_file_deleted').length, 2);
});

test('replay restores PDF summaries for an unaccepted question without an input record', async () => {
  const f = await fixture();
  f.reject = 'Bad request';
  const result = await f.runtime.send(f.id, 'Ask', { pdfs: [outline, pdf([text(2, 'Unaccepted')])] });
  assert.equal(result.accepted, false);
  assert.doesNotMatch(f.raw(), /history\/input|Unaccepted/);
  await f.open();
  assert.deepEqual(f.runtime.snapshot(f.id).pdfs, [
    { path: outline.path, content: 'outline', pages: [] },
    { path: paper, content: 'pages', pages: [2] },
  ]);
});

test('withdraw restores PDF draft metadata without copying the body, and an edited resend is a new addition', async () => {
  const f = await fixture();
  const pdfs = [pdf([text(1, 'WithdrawMe'), f.scan(2)])];
  await f.ask({ pdfs, editDraft: { ...draft, pending: { ...draft.pending, pdfs } } });
  const withdrawn = await f.runtime.withdraw(f.id);
  assert.equal(withdrawn.status, 'committed');
  assert.deepEqual(withdrawn.draft.pending.pdfs, [{ path: paper, totalPages: 200, content: 'pages', pages: [1, 2] }]);
  await f.open();
  assert.deepEqual(f.runtime.snapshot(f.id).restoredDraft, withdrawn.draft);
  assert.equal(f.tracker.deletedFile(paper), false);
  assert.equal(f.raw().split('WithdrawMe').length, 2);
  const edited = await f.ask({ pdfs: [pdf([text(1, 'VersionOne')])] }, 'Edited');
  assert.doesNotMatch(JSON.stringify(edited), /WithdrawMe|data:image/);
  const again = await f.ask({ pdfs: [pdf([text(1, 'VersionTwo')])] });
  assert.match(JSON.stringify(again), /VersionOne.*VersionTwo/);
  assert.equal(f.raw().split('pdf-input-v1').length, 2);
});

test('scanned pages count in preflight, local fallback and the compacted prefix, without doubling provider usage', async () => {
  const scans = (f, path, count) => [pdf(Array.from({ length: count }, (_, i) => f.scan(i + 1, false, path)), path)];
  const small = await fixture('chat-completions', 40000);
  const result = await small.runtime.send(small.id, 'Read', { pdfs: scans(small, paper, 20) });
  assert.equal(result.status, 'capacity');
  assert.ok(result.contributors[0].tokens >= 50000);
  assert.equal(small.requests.length, 0);

  const f = await fixture('chat-completions', 128000);
  f.inputTokens = 55000;
  await f.ask({ pdfs: scans(f, 'a.pdf', 20) });
  f.inputTokens = 110000;
  await f.ask({ pdfs: scans(f, 'b.pdf', 20) });
  await f.open();
  const { occupancy } = f.runtime.snapshot(f.id);
  assert.equal(occupancy.source, 'provider');
  assert.ok(occupancy.tokens >= 110000 && occupancy.tokens < 111000);
  const pdfs = scans(f, 'c.pdf', 10);
  const pending = await f.runtime.pricePendingRequest(f.runtime.stateFor(f.id), { question: 'Read', additions: [], pdfs });
  assert.equal(pending.needsCompaction, true);
  assert.ok(pending.occupancy.tokens >= 125000 && pending.occupancy.tokens < 130000);
  const body = await f.ask({ pdfs }, 'Read');
  const end = (await f.log()).records.find(r => r.kind === 'compaction/end').payload;
  assert.equal(end.ok, true);
  assert.ok(end.estimatedBefore >= 50000 && end.estimatedBefore < 52000);
  assert.equal(images(body).length, 30);
});

test('only sent PDF parts count, excluding attachments, duplicate references and omitted halves', async () => {
  const f = await fixture();
  const pages = [f.scan(1), f.scan(2, true)];
  await f.ask({ images: ['a.png'], pdfs: [pdf(pages)] });
  const count = () => {
    const state = f.runtime.stateFor(f.id);
    return state.imageHistory.pdfTokens(state.items);
  };
  assert.equal(count(), 5000);
  assert.equal(images(await f.ask({ pdfs: [pdf(pages)] })).length, 4);
  assert.equal(count(), 5000);
  f.files.delete(pages[1].images[0].image.storedPath);
  assert.equal(images(await f.ask()).length, 3);
  await f.open();
  assert.equal(count(), 3750);
});

test('the PDF projection counts before acceptance and in committed occupancy', async () => {
  const f = await fixture('chat-completions', 30000);
  const body = 'material '.repeat(20000);
  const tooLarge = await f.runtime.send(f.id, 'Read', { pdfs: [pdf([text(1, body)])] });
  assert.equal(tooLarge.status, 'capacity');
  assert.equal(f.requests.length, 0);
  assert.doesNotMatch(f.raw(), /pdf-input-v1/);
  const before = f.runtime.snapshot(f.id).price.total;
  await f.ask({ pdfs: [pdf([text(1, 'material '.repeat(6000))])] });
  assert.ok(f.runtime.snapshot(f.id).price.total > before + 5000);
  await f.ask({}, 'Recent');
  await f.ask({ pdfs: [pdf([text(2, 'later '.repeat(8000))])] });
  assert.ok(f.runtime.snapshot(f.id).compaction.active);
});

test('reject malformed PDF inputs and undeclared PDF features during import', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [pdf([text(1, 'Body'), f.scan(2, true)])] });
  const log = await f.log();
  for (const corrupt of [
    (_, payload) => { payload.pdfIndex++; },
    pdf => { pdf.pages[0].number = 0; },
    pdf => { pdf.pages[0].text = null; },
    pdf => { pdf.pages[1].images[0].part = null; },
    pdf => { pdf.pages[1].images[0].image.storedPath = '../a.png'; },
    pdf => { pdf.pages[1].images[0].image.sha256 = 'bad'; },
    pdf => { pdf.totalPages = 1; },
    pdf => { pdf.outline = {}; },
    (_, __, records) => { records.find(r => r.payload.features?.includes('pdf-input-v1')).payload.features = []; },
  ]) {
    const records = structuredClone(log.records);
    const { payload } = records.find(r => r.kind === 'history/input');
    corrupt(payload.pdfs[0], payload, records);
    await assert.rejects(f.store.importSession({ id: 'bad', header: log.header, records }), /Invalid Quick Ask history/);
  }
});

test('an empty PDF list leaves note and image requests byte-identical', async () => {
  const a = await fixture(), b = await fixture();
  const additions = [{ kind: 'file', path: 'a.md', text: 'Note' }];
  const options = { additions, images: ['a.png'] };
  assert.equal(JSON.stringify(await a.ask(options)), JSON.stringify(await b.ask({ ...options, pdfs: [] })));
  assert.doesNotMatch(b.raw(), /pdfs|pdfIndex|pdf-input-v1/);
});

function toolReply(protocol, calls) {
  const output = calls.map(({ name, input }, i) => ({ type: 'function_call', id: 'fc_' + i, call_id: 'c' + i,
    name, arguments: JSON.stringify(input) }));
  if (protocol === 'responses') return frame({ type: 'response.created', response: { id: 'r' } })
    + frame({ type: 'response.completed', response: { id: 'r', output } });
  if (protocol === 'chat-completions') {
    const tool_calls = output.map(({ name, arguments: args, call_id }, index) =>
      ({ index, id: call_id, type: 'function', function: { name, arguments: args } }));
    return frame({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls }, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n';
  }
  return frame({ type: 'message_start', message: { id: 'm' } })
    + calls.map((call, index) => frame({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'c' + index, ...call } })
      + frame({ type: 'content_block_stop', index })).join('')
    + frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }) + frame({ type: 'message_stop' });
}

const readPages = (from, to = from, as = 'text', path = outline.path) => ({ name: 'read-pdf-pages', input: { path, from, to, as } });
const searchPdf = (pattern, path = outline.path) => ({ name: 'search-pdf', input: { path, pattern } });
const unavailable = 'PDF unavailable or not authorized in this session.';
const content = 'References\n[1] Author, 中文 Title. 2026.';
async function bookFixture(protocol = 'responses', total = 4, capacity = 400000) {
  const f = await fixture(protocol, capacity);
  f.opens = [];
  f.released = 0;
  f.pages = [];
  f.searches = [];
  f.page = n => n === 2 ? { kind: 'image', text: '中文 Title' } : text(n, n === 1 ? content : 'Title only');
  f.environment.pdfs = {
    async open(path) {
      f.opens.push(path);
      if (f.missing) return { error: 'missing' };
      return { document: { numPages: total }, release: () => f.released++,
        async readPage(n) { f.pages.push(n); return f.page(n); } };
    },
    async pageImages(pdf, path, n) { return f.scan(n, n === 2, path, f.size).images; },
    createSearchWorker(source) {
      return {
        postMessage(data) {
          f.searches.push(data);
          const self = { postMessage: result => this.onmessage({ data: result }) };
          require('node:vm').runInNewContext(source + ' self.onmessage({ data });', { self, data }, { timeout: 1000 });
        },
        terminate() {},
      };
    },
  };
  f.tools = (...calls) => { f.nextReply = toolReply(protocol, calls); };
  await f.open();
  return f;
}

for (const [index, protocol] of protocols.entries()) {
  test(protocol + ' stores one PDF result, preserves provider order and replays the same request after restart', async () => {
    const f = await bookFixture(protocol);
    const before = await f.ask();
    f.tools(readPages(1, 2), searchPdf('中文 title'), readPages(2));
    const body = await f.ask({ pdfs: [outline] });
    assert.deepEqual(body.tools, before.tools);
    const wire = JSON.stringify(history(body));
    assert.match(wire, /<page .*References.*Author.*p2-top.*p2-bottom.*1 match\. 1 page has no text and was not searched\./);
    assert.ok(wire.includes('p. 1: References'));
    assert.equal(wire.split('book.pdf p2-top').length, 2);
    assert.equal(wire.split('book.pdf p2-bottom').length, 2);
    assert.equal(wire.split(Buffer.from('2-top').toString('base64')).length, 2);
    assert.deepEqual(f.opens, ['book.pdf']);
    assert.equal(f.released, 1);
    assert.deepEqual(f.pages, [1, 2, 3, 4]);
    assert.deepEqual(f.searches, [{ pattern: '中文 title', pages: [
      { number: 1, text: content }, { number: 3, text: 'Title only' }, { number: 4, text: 'Title only' },
    ] }]);
    assert.ok(wire.includes('Pages per matched text: 中文 Title 1.'));
    const log = await f.log();
    const results = log.records.filter(r => r.payload.event?.kind === 'result').map(r => r.payload);
    assert.deepEqual(results.map(r => r.event.result.callId), ['c0', 'c1', 'c2']);
    assert.deepEqual(results[0].event.result.parts, [{ kind: 'text', text: '' }]);
    assert.equal(results[0].pdfs[0].pages[0].text, content);
    assert.equal(results[1].pdfs, undefined);
    assert.deepEqual(results[2].pdfs[0].pages[0].images, ['top', 'bottom'].map(part => ({ part, referenceOnly: true })));
    assert.doesNotMatch(f.raw(), /<page number=|data:image|context\/tool-baseline/);
    assert.match(f.raw(), /retained-images-v1/);
    const summaries = () => f.runtime.snapshot(f.id).toolGroups.at(-1).calls.map(({ arguments: args, summary, status }) => [args, summary, status]);
    const expected = [[readPages(1, 2).input, { path: 'book.pdf', pages: [1, 2], imagePages: [2] }, 'complete'],
      [searchPdf('中文 title').input, { path: 'book.pdf', matches: 1, skipped: 1 }, 'complete'],
      [readPages(2).input, { path: 'book.pdf', pages: [2], imagePages: [2] }, 'complete']];
    assert.deepEqual(summaries(), expected);
    const answer = conversationFromRecords(replayRecords(log)).findLast(entry => entry.role === 'assistant');
    assert.deepEqual(answer.pdfSources, [{ path: 'book.pdf', full: false, pages: [1, 2] }]);
    const checkpoint = f.raw();
    const next = await f.ask();
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    await f.open();
    assert.deepEqual(summaries(), expected);
    const state = f.runtime.stateFor(f.id);
    assert.equal(state.imageHistory.pdfTokens(state.items), 2500);
    assert.deepEqual([...state.authorizedImagePaths], []);
    assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
    assert.equal(f.opens.length, 1);
    assert.equal((await f.runtime.configure(f.id, { protocol: protocols[(index + 1) % 3] })).status, 'committed');
    assert.match(JSON.stringify(await f.ask()), /book.pdf p2-top.*Mi10b3A=/);
  });
}

test('a recorded query and its original search result replay verbatim without running another search', async () => {
  const f = await bookFixture();
  f.tools(searchPdf('中文 title'));
  await f.ask({ pdfs: [outline] });
  // The earlier log used query and had no counts line.
  const legacy = value => value.replaceAll('pattern', 'query').replaceAll('Pages per matched text: 中文 Title 1.\\n', '');
  const checkpoint = legacy(f.raw());
  const expected = legacy(JSON.stringify(history(await f.ask())));
  f.files.set(f.store.adapterPathFor(f.id), checkpoint);
  await f.open();
  const call = f.runtime.snapshot(f.id).toolGroups[0].calls[0];
  assert.deepEqual(call.arguments, { path: 'book.pdf', query: '中文 title' });
  assert.deepEqual(call.summary, { path: 'book.pdf', matches: 1, skipped: 1 });
  assert.equal(JSON.stringify(history(await f.ask())), expected);
  assert.equal(f.searches.length, 1);
});

test('PDF grants require exact accepted paths, survive compaction and follow note lifecycle events', async () => {
  const f = await bookFixture();
  f.tools(readPages(1), searchPdf('中文'));
  assert.equal(JSON.stringify(await f.ask()).split(unavailable).length, 3);
  assert.doesNotMatch(f.raw(), /pdf-input-v1/);
  await f.ask({ pdfs: [outline] }, 'paper '.repeat(4000));
  await f.ask();
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.open();
  f.tools(readPages(1), readPages(1, 1, 'text', './book.pdf'), searchPdf('中文', 'other.pdf'));
  const wire = JSON.stringify(await f.ask());
  assert.match(wire, /<page .*References/);
  assert.deepEqual(f.opens, ['book.pdf']);
  assert.equal(f.tracker.removedFile('book.pdf'), true);
  await f.store.tails.get(f.id);
  await f.open();
  f.tools(readPages(1));
  await f.ask();
  assert.equal(f.tracker.renamedFile('book.pdf', 'moved.pdf'), true);
  await f.store.tails.get(f.id);
  await f.open();
  f.tools(readPages(1), searchPdf('中文', 'moved.pdf'));
  await f.ask();
  assert.equal(f.tracker.deletedFile('moved.pdf'), true);
  await f.store.tails.get(f.id);
  f.missing = true;
  await f.open();
  f.tools(searchPdf('中文', 'moved.pdf'));
  assert.match(JSON.stringify(await f.ask()), /PDF unavailable or not authorized in this session\./);
  assert.deepEqual(f.opens, ['book.pdf', 'book.pdf', 'moved.pdf', 'moved.pdf']);
  assert.deepEqual(f.tracker.allowlist(), []);
});

test('withdrawal keeps the physical feature but revokes the last PDF grant', async () => {
  const f = await bookFixture();
  f.tools(readPages(1));
  await f.ask({ pdfs: [outline], editDraft: draft });
  assert.equal((await f.runtime.withdraw(f.id)).status, 'committed');
  await f.open();
  assert.match(f.raw(), /pdf-input-v1/);
  f.tools(readPages(1));
  assert.ok(JSON.stringify(await f.ask()).includes(unavailable));
  assert.equal(f.opens.length, 1);
});

test('search counts matching pages and skipped scans, bounds snippets and shares text with full reads', async () => {
  const f = await bookFixture('responses', 37);
  f.page = n => n <= 34 ? text(n, '中文 ' + n + ' TITLE') : { kind: 'image', text: '中文 TITLE' };
  f.tools(searchPdf('中文|title'), readPages(1, 2));
  const body = await f.ask({ pdfs: [outline] });
  const output = body.input.find(i => i.call_id === 'c0' && i.type === 'function_call_output').output;
  assert.match(output, /^34 matches, first 20 shown\. 3 pages have no text and were not searched\./);
  assert.match(output, /p\. 20: 中文 20 TITLE$/);
  assert.equal(output.split('\n')[1], 'Pages per matched text: 中文 34, TITLE 34.');
  assert.equal(output.split('\n').length, 22);
  assert.equal(f.pages.length, 37);
  assert.equal(f.searches[0].pages.length, 34);
});

test('page extraction does not consume the two seconds available for matching', async t => {
  const f = await bookFixture('responses', 1);
  const tools = createPdfTools({ files: f.environment.pdfs, allowlist: [outline.path] });
  t.after(() => tools.release());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.page = n => {
    t.mock.timers.tick(3000);
    return text(n, 'Wrench');
  };
  const result = await tools.execute({ name: 'search-pdf', arguments: searchPdf('wrench').input }, {}, () => true);
  assert.equal(result.output, '1 match.\nPages per matched text: Wrench 1.\np. 1: Wrench');
});

test('search excerpts leave mathematical letters intact at both boundaries', async () => {
  const f = await bookFixture('responses', 1);
  const middle = 'a'.repeat(79) + 'needle' + 'b'.repeat(79);
  f.page = n => text(n, '𝑥' + middle + '𝑦');
  f.tools(searchPdf('needle'));
  const body = await f.ask({ pdfs: [outline] });
  const output = body.input.find(i => i.type === 'function_call_output').output;
  assert.ok(output.includes(middle));
  assert.ok(output.isWellFormed());
});

test('read budget keeps a whole first page, counts split images once and persists the unread range', async () => {
  const f = await bookFixture('responses', 12);
  f.page = n => text(n, 'word '.repeat(24000));
  f.tools(readPages(1, 2), readPages(1, 12, 'image'), readPages(0), readPages(1, 13));
  const body = await f.ask({ pdfs: [outline] });
  const wire = JSON.stringify(body);
  assert.match(wire, /Page 2 was not read\. Call read-pdf-pages again to continue\./);
  assert.match(wire, /Pages 9-12 were not read\. Call read-pdf-pages again to continue\./);
  assert.equal(wire.split('Page out of range. This PDF has 12 pages.').length, 3);
  assert.equal(f.raw().split('word word word').length, 8001);
  assert.doesNotMatch(f.raw(), /Call read-pdf-pages again/);
  await f.open();
  assert.match(JSON.stringify(await f.ask()), /Pages 9-12 were not read/);
});

test('PDF reads and searches fail closed for the context and current question image limits', async () => {
  const f = await bookFixture();
  f.budget = () => false;
  await f.open();
  f.tools(readPages(1), searchPdf('中文'));
  const message = 'Context space exhausted; cannot read PDF pages.';
  assert.equal(JSON.stringify(await f.ask({ pdfs: [outline] })).split(message).length, 3);
  assert.deepEqual(f.opens, []);
  f.budget = undefined;
  await f.open();
  f.size = 16_875_001;
  f.tools(readPages(2));
  assert.ok(JSON.stringify(await f.ask()).includes('PDF read failed. This question would exceed 100 images or 45 MB of base64 image data.'));
});

test('text-only reads skip rendering, including forced images, until a new read under a supporting model', async t => {
  const f = await bookFixture();
  const render = t.mock.method(f.environment.pdfs, 'pageImages');
  await f.runtime.configure(f.id, { model: textModel });
  f.tools(readPages(1, 1, 'image'), readPages(2), readPages(1));
  const wire = JSON.stringify(await f.ask({ pdfs: [outline] }));
  assert.equal(wire.split(hiddenPage).length, 3);
  // Neither the tool steps nor the line under the answer claim an image, live and after a restart.
  const summaries = () => f.runtime.snapshot(f.id).toolGroups.at(-1).calls.map(call => call.summary);
  const live = summaries();
  assert.deepEqual(live.map(({ imagePages, omittedPages }) => [imagePages, omittedPages]), [[undefined, [1]], [undefined, [2]], [undefined, undefined]]);
  assert.deepEqual(conversationFromRecords(replayRecords(await f.log())).findLast(entry => entry.role === 'assistant').pdfSources,
    [{ path: 'book.pdf', full: false, pages: [1] }]);
  await f.open();
  assert.deepEqual(summaries(), live);
  assert.ok(wire.includes('Author'));
  assert.doesNotMatch(wire, /data:image|book.pdf p1|get-image/);
  assert.equal(render.mock.callCount(), 0);
  await f.open();
  await f.runtime.configure(f.id, { model: 'gpt-5' });
  assert.doesNotMatch(JSON.stringify(await f.ask()), /data:image/);
  f.tools(readPages(1, 1, 'image'), readPages(2));
  const shown = JSON.stringify(await f.ask());
  assert.match(shown, /book.pdf p1.*data:image.*book.pdf p2-top.*data:image/);
  assert.equal(shown.split(hiddenPage).length, 3);
  assert.equal(render.mock.callCount(), 2);
  assert.deepEqual([...f.runtime.stateFor(f.id).authorizedImagePaths], []);
  const result = await f.runtime.configure(f.id, { model: textModel });
  assert.equal(result.error.code, 'HISTORY_HAS_IMAGES');
  assert.equal(result.error.turnNumber, 3);
});

test('Stop cancels a running PDF search and releases the book before the turn returns', async () => {
  const f = await bookFixture('responses', 1000);
  let running;
  f.page = n => {
    if (n === 1) {
      running = f.runtime.snapshot(f.id).toolGroups.at(-1).calls[0];
      setTimeout(() => f.runtime.stop(f.id), 0);
    }
    return text(n, 'page');
  };
  f.tools(searchPdf('page'));
  const result = await f.runtime.send(f.id, 'Ask', { pdfs: [outline] });
  assert.equal(result.status, 'stopped');
  assert.equal(running.status, 'running');
  assert.deepEqual(running.arguments, searchPdf('page').input);
  assert.ok(f.pages.length < 1000);
  assert.equal(f.released, 1);
  await f.open();
  assert.equal(f.runtime.snapshot(f.id).toolGroups[0].calls[0].status, 'cancelled');
});

test('failed opens are retried in the same question and unexpected errors are logged', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const error = new Error('read failed');
  const f = await bookFixture();
  const files = f.environment.pdfs;
  const tools = createPdfTools({ files, allowlist: [outline.path] });
  const read = () => tools.execute({ name: 'read-pdf-pages', arguments: readPages(1).input }, {}, () => true);
  t.mock.method(files, 'open').mock.mockImplementationOnce(async () => { throw error; });
  assert.equal((await read()).output, unavailable);
  assert.equal(log.mock.calls[0]?.arguments[1], error);
  f.missing = true;
  assert.equal((await read()).output, unavailable);
  f.missing = false;
  assert.equal((await read()).ok, true);
  await tools.release();
  assert.equal(f.released, 1);
});

test('a failed render leaves earlier pages readable but fails a read starting there', async () => {
  const f = await bookFixture();
  f.environment.pdfs.pageImages = async () => null;
  f.tools(readPages(1, 4), readPages(2));
  const body = await f.ask({ pdfs: [outline] });
  const results = body.input.filter(item => item.type === 'function_call_output');
  assert.match(results[0].output, /References.*Pages 2-4 were not read/s);
  assert.equal(results[1].output, unavailable);
});

test('the context budget stops before rendering or storing the first unread scan', async t => {
  const f = await bookFixture();
  f.budget = (path, id, capacity, tokens = 0) => tokens <= 2700;
  const render = t.mock.method(f.environment.pdfs, 'pageImages');
  await f.open();
  f.tools(readPages(1, 4, 'image'));
  const body = await f.ask({ pdfs: [outline] });
  assert.deepEqual(render.mock.calls.map(call => call.arguments[2]), [1]);
  assert.match(JSON.stringify(body), /Pages 2-4 were not read/);
  const state = f.runtime.stateFor(f.id);
  assert.equal(state.imageHistory.pdfTokens(state.items), 2500);
});

test('text pages also keep the prefix that fits the context budget', async () => {
  const f = await bookFixture();
  f.budget = (path, id, capacity, tokens = 0) => tokens <= 200;
  f.page = n => text(n, n === 1 ? 'First page' : 'second '.repeat(500));
  await f.open();
  f.tools(readPages(1, 4));
  const body = await f.ask({ pdfs: [outline] });
  assert.match(JSON.stringify(body), /First page.*Pages 2-4 were not read/);
  assert.deepEqual(f.pages, [1, 2]);
});

test('parallel reads of the same scan share its image allowance', async () => {
  const f = await bookFixture();
  const tools = createPdfTools({ model: 'gpt-5', files: f.environment.pdfs, allowlist: [outline.path] });
  const read = n => tools.execute({ name: 'read-pdf-pages', arguments: readPages(n, n, 'image').input },
    {}, (_, tokens = 0) => tokens <= 2700);
  const results = await Promise.all([read(2), read(2), read(3)]);
  await tools.release();
  assert.deepEqual(results.map(result => result.ok), [true, true, false]);
});

test('a refused read gives back its page label and space in the same batch', async () => {
  const f = await bookFixture();
  const tools = createPdfTools({ model: 'gpt-5', files: f.environment.pdfs, allowlist: [outline.path] });
  const read = (n, accept) => tools.execute({ name: 'read-pdf-pages', arguments: readPages(n, n, 'image').input },
    { imageTurn: { acceptPages: () => accept } }, (_, tokens = 0) => tokens <= 2500);
  assert.equal((await read(1, false)).status, 'limit');
  assert.equal((await read(2, true)).ok, true);
  assert.equal((await read(1, true)).status, 'context');
  await tools.release();
});

test('parallel calls share the remaining budget and a page already in context costs only its reference', async t => {
  const f = await bookFixture();
  f.budget = (path, id, capacity, tokens = 0) => tokens < 2800;
  await f.open();
  await f.ask({ pdfs: [pdf([f.scan(2, true, outline.path)], outline.path)] });
  const render = t.mock.method(f.environment.pdfs, 'pageImages');
  f.tools(readPages(2), readPages(1, 1, 'image'), readPages(3, 3, 'image'));
  const body = await f.ask();
  assert.equal(render.mock.calls.filter(call => call.arguments[2] !== 2).length, 1);
  assert.equal(JSON.stringify(body).split('Context space exhausted; cannot read PDF pages.').length, 2);
  const records = (await f.log()).records.filter(r => r.kind === 'history/output' && r.payload.pdfs);
  assert.equal(records.length, 2);
  assert.ok(records[0].payload.pdfs[0].pages[0].images.every(i => i.referenceOnly));
  const state = f.runtime.stateFor(f.id);
  assert.equal(state.imageHistory.pdfTokens(state.items), 5000);
});

test('one automatic compaction makes room after reading scans and keeps the newest turn', async () => {
  const f = await bookFixture('chat-completions', 10, 60000);
  await f.ask({ pdfs: [outline] }, 'older '.repeat(12000));
  f.tools(readPages(1, 8, 'image'));
  await f.ask();
  await f.ask({ pdfs: [pdf([f.scan(9)])] }, 'Newest question');
  const body = await f.ask({}, 'pending '.repeat(25000));
  assert.equal((await f.log()).records.filter(r => r.kind === 'compaction/start').length, 1);
  assert.match(JSON.stringify(body), /Newest question/);
  assert.equal(images(body).length, 1);
});

test('compaction summarizes projected tool pages and allows reading the same pages again after restart', async () => {
  const f = await bookFixture();
  f.tools(readPages(1, 2));
  await f.ask({ pdfs: [outline] });
  await f.ask();
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  assert.match(JSON.stringify(f.requests.at(-1)), /References.*book.pdf p2-top/);
  await f.open();
  f.tools(readPages(1, 2));
  const wire = JSON.stringify(await f.ask());
  assert.equal(wire.split('book.pdf p2-top').length, 2);
  assert.equal(wire.split('Author, 中文 Title').length, 2);
  assert.equal(f.opens.length, 2);
});

test('tool images have call-scoped targets, survive export, and get permanent omissions on loss', async () => {
  const f = await bookFixture();
  f.tools(readPages(2));
  await f.ask({ pdfs: [outline] });
  const { turnId } = f.runtime.snapshot(f.id);
  const log = await f.log();
  const copy = buildExport({ sessions: [{ id: f.id, ...log }] }).sessions[0];
  const result = copy.records.find(r => r.kind === 'history/output' && r.payload.pdfs);
  const bottom = result.payload.pdfs[0].pages[0].images[1].image;
  assert.doesNotMatch(JSON.stringify(copy), /data:image/);
  const id = await f.store.importSession({ ...copy, id: 'copy' });
  await f.open(id);
  f.files.delete(bottom.storedPath);
  const wire = JSON.stringify(await f.ask());
  assert.match(wire, /p2-bottom could not be found\. Call read-pdf-pages/);
  const change = (await f.store.readLog(id)).records.find(r => r.kind === 'session/images').payload.changes[0];
  assert.deepEqual(JSON.parse(change.target), [turnId, 'c0', 1]);
  await f.open(id);
  assert.match(JSON.stringify(await f.ask()), /p2-bottom could not be found/);
});

test('the 101st current image fails the read, while older images can be evicted to make room', async () => {
  const f = await bookFixture();
  const pages = Array.from({ length: 100 }, (_, i) => f.scan(i + 1));
  f.tools(readPages(1, 1, 'image'));
  const full = await f.ask({ pdfs: [pdf(pages), outline] });
  assert.ok(JSON.stringify(full).includes('PDF read failed. This question would exceed 100 images or 45 MB of base64 image data.'));
  assert.equal(JSON.stringify(full).split('data:image').length - 1, 100);
  f.tools(readPages(1, 1, 'image'));
  const limited = await f.ask();
  assert.match(JSON.stringify(limited), /book.pdf p1/);
  assert.equal((await f.log()).records.find(r => r.kind === 'session/images').payload.changes.length, 26);
  await f.open();
  const state = f.runtime.stateFor(f.id);
  assert.equal(state.imageHistory.pdfTokens(state.items), 75 * 2500);
  assert.match(JSON.stringify(await f.ask()), /book.pdf p1/);
});

test('later calls in one question reuse the book and keep their own summaries when ids repeat', async () => {
  const f = await bookFixture();
  f.page = n => {
    if (n === 1) f.tools(readPages(2));
    return text(n, 'page');
  };
  f.tools(searchPdf('page'));
  await f.ask({ pdfs: [outline] });
  assert.equal(f.released, 1);
  assert.deepEqual(f.pages, [1, 2, 3, 4]);
  const summaries = () => f.runtime.snapshot(f.id).toolGroups.map(group => group.calls[0].summary);
  const before = summaries();
  assert.deepEqual(before, [{ path: 'book.pdf', matches: 4, skipped: 0 }, { path: 'book.pdf', pages: [2] }]);
  await f.open();
  assert.deepEqual(summaries(), before);
});
