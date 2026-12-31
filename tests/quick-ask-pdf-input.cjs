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
const { estimateText } = require('../src/quick-ask/tokens');
const { renderPdfResult, renderPdfPage } = require('../src/quick-ask/prompt-renderer');
const scanMarkup = number => estimateText(renderPdfResult({ path: 'book.pdf', totalPages: 4, content: 'pages',
  pages: [{ number, kind: 'image', images: [{ part: null }] }] }));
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
    f.runtime = createConversation({ sessionStore: store, environment, tracker: f.tracker, toolExecutor: f.toolExecutor, getContextBudget: f.budget, getSettings: () => ({ quickAsk: f.settings }) });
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
  test(protocol + ' labels only Vault attachments in the request, estimate, replay and compaction prefix', async () => {
    const f = await fixture(protocol);
    const a = 'images/a.png', b = 'images/quick-ask/image-cache/b.png';
    const host = '.custom/plugins/scholar-workbench/quick-ask/image-cache/paste.png';
    const sibling = '.custom/plugins/quick-ask/quick-ask/image-cache/paste.png';
    const paths = [a, host, b, sibling];
    const data = ['YWFh', 'YmJi', 'Y2Nj', 'ZGRk'];
    paths.forEach((path, i) => f.files.set(path, {
      path, size: 3, sha256: String(i).repeat(64), url: 'data:image/png;base64,' + data[i],
    }));
    const question = 'Material '.repeat(3000);
    const price = async paths => (await f.runtime.pricePendingRequest(f.runtime.stateFor(f.id), {
      question, images: paths.map(path => f.files.get(path)),
    })).price.components.history;
    assert.ok(await price(paths) > await price([host, sibling, host, sibling]));
    const body = await f.ask({ images: paths }, question);
    const parts = history(body).at(-1).content;
    const textType = index ? 'text' : 'input_text';
    const imageType = ['input_image', 'image_url', 'image'][index];
    assert.deepEqual(parts.map(p => p.type), [textType, textType, imageType, imageType, textType, imageType, imageType]);
    assert.deepEqual(parts.filter(p => p.type === textType).map(p => p.text), [question, a, b]);
    assert.deepEqual(parts.filter(p => p.type === imageType).map(p =>
      p.source?.data ?? (p.image_url.url ?? p.image_url).split(',')[1]), data);
    assert.doesNotMatch(JSON.stringify(body), /\.custom|Images requested via get-image/);
    const checkpoint = f.raw();
    const next = await f.ask();
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    await f.open();
    assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
    const compacted = await f.runtime.compactNow(f.id);
    assert.equal(compacted.status, 'committed');
    const prefix = history(f.requests.at(-1)).slice(0, -1);
    assert.ok(JSON.stringify(prefix).includes(a));
    assert.equal(JSON.stringify(prefix), JSON.stringify(history(next).slice(0, prefix.length)));
    const state = f.runtime.stateFor(f.id);
    const before = state.items.slice(0, compacted.checkpoint.range.to + 1);
    const labeled = before.map(item => item.role === 'user' && JSON.stringify(item).includes('Material ')
      ? { ...item, content: parts.filter(p => p.type === textType) } : item);
    assert.equal(compacted.checkpoint.estimatedBefore, measureItems(labeled));
  });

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
    assert.equal(start.payload.rendererVersion, 16);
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
    assert.equal(history(body).at(-1).content.length, 3);
    assert.equal(history(body).at(-1).content[1].text, 'a.png');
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
  assert.deepEqual(inputs.map(r => !!r.payload.pdfs[0].pages[0].images[0].referenceOnly), [false, false, true, false]);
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
      return { totalPages: total, release: () => f.released++, pageSize: () => ({ width: 200, height: 400 }),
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
  // The earlier log used query and had no counts line or envelope.
  const legacy = value => value.replaceAll('pattern', 'query').replaceAll('Pages per matched text: 中文 Title 1.\\n', '')
    .replace('<quick_ask_context>\\n1 match.', '1 match.').replace('Title. 2026.\\n</quick_ask_context>', 'Title. 2026.');
  const checkpoint = legacy(f.raw());
  assert.doesNotMatch(checkpoint, /<quick_ask_context>\\n1 match|Title. 2026.\\n<\/quick_ask_context>/);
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
  const afterDeletion = await f.ask();
  assert.match(JSON.stringify(afterDeletion), /PDF unavailable or not authorized in this session\./);
  assert.equal(afterDeletion.input.findLast(item => item.type === 'function_call_output').output, 'The PDF file could not be found.');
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
  assert.match(output, /^<quick_ask_context>\n34 matches, first 20 shown\. 3 pages have no text and were not searched\./);
  assert.match(output, /p\. 20: 中文 20 TITLE\n<\/quick_ask_context>$/);
  assert.equal(output.split('\n')[2], 'Pages per matched text: 中文 34, TITLE 34.');
  assert.equal(output.split('\n').length, 24);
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
  assert.equal(result.output, '<quick_ask_context>\n1 match.\nPages per matched text: Wrench 1.\np. 1: Wrench\n</quick_ask_context>');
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
  assert.equal((await read()).output, 'Reading the PDF failed.');
  assert.equal(log.mock.calls[0]?.arguments[1], error);
  f.missing = true;
  assert.equal((await read()).output, 'The PDF file could not be found.');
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
  assert.equal(results[0].output, '<quick_ask_context>\n<context_pdf path="book.pdf" total_pages="4" content="pages" included_pages="1">\n'
    + '<page number="1">\n' + content + '\n</page>\n</context_pdf>\n</quick_ask_context>\n'
    + 'Page 2 could not be drawn as an image. Pages 2-4 were not read. Call read-pdf-pages again to continue from page 3.');
  assert.equal(results[1].output, 'Page 2 could not be drawn as an image. Page 2 was not read.');
  const resultsLog = (await f.log()).records.filter(r => r.payload.event?.kind === 'result');
  assert.equal(resultsLog[0].payload.unreadReason, 'render');
  assert.equal(resultsLog[1].payload.unreadReason, undefined);
  assert.equal(resultsLog[1].payload.pdfs, undefined);
  assert.deepEqual(f.runtime.snapshot(f.id).toolGroups[0].calls.map(call => call.status), ['complete', 'failed']);
});

test('recognition failures use scan pricing, reuse and limits, while text-only reads bypass recognition', async t => {
  t.mock.method(console, 'warn', () => {});
  const detect = t.mock.method(require('../src/quick-ask/pdf-layout'), 'recognizePdfPage', async () => { throw Error('layout'); });
  const f = await bookFixture();
  f.page = n => n === 1 ? { ...text(n, 'garbled formula'), items: [] } : text(n, 'next');
  const draw = t.mock.method(f.environment.pdfs, 'pageImages');
  const tools = includeImages => createPdfTools({ files: f.environment.pdfs, includeImages, allowlist: [outline.path] });
  const read = { name: 'read-pdf-pages', arguments: readPages(1, 2).input };
  const plain = tools(false), limited = tools(true);
  assert.deepEqual((await plain.execute(read, {}, () => true)).pdf.pages, [text(1, 'garbled formula'), text(2, 'next')]);
  assert.equal(detect.mock.callCount(), 0);
  assert.equal((await limited.execute(read, {}, (_, tokens = 0) => tokens < 2500)).status, 'context');
  assert.equal(draw.mock.callCount(), 0);
  await plain.release();
  await limited.release();
  f.budget = (_, id, capacity, tokens = 0) => tokens <= 2510 + 2 * scanMarkup(1) + estimateText(renderPdfPage(text(2, 'next'))) - estimateText('next');
  await f.open();
  f.tools(readPages(1, 2), readPages(1));
  const wire = JSON.stringify(history(await f.ask({ pdfs: [outline] })));
  assert.doesNotMatch(wire, /garbled formula|not read/);
  assert.match(wire, /book.pdf p1/);
  const [first, second] = (await f.log()).records.filter(r => r.payload.pdfs && r.kind === 'history/output');
  assert.equal(first.payload.pdfs[0].pages[0].kind, 'image');
  assert.deepEqual(first.payload.pdfs[0].pages[1], text(2, 'next'));
  assert.deepEqual(second.payload.pdfs[0].pages[0].images, [{ part: null, referenceOnly: true }]);
  assert.deepEqual(f.runtime.snapshot(f.id).toolGroups[0].calls[0].summary, { path: outline.path, pages: [1, 2], imagePages: [1] });
});

test('a failed whole-page fallback reports the rendering failure and a region failure keeps its own error', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(require('../src/quick-ask/pdf-layout'), 'recognizePdfPage', async () => { throw Error('layout'); });
  const f = await bookFixture();
  f.page = n => ({ ...text(n, 'unusable'), items: [] });
  f.environment.pdfs.pageImages = async () => null;
  f.environment.pdfs.regionImages = async () => { throw Error('crop'); };
  f.tools(readPages(1, 2), regionCall('p3-r2'));
  const body = await f.ask({ pdfs: [pdf([marked(f, 3, outline.path)], outline.path)] });
  const results = body.input.filter(item => item.type === 'function_call_output');
  assert.deepEqual(results.map(r => r.output), [
    'Page 1 could not be drawn as an image. Pages 1-2 were not read. Call read-pdf-pages again to continue from page 2.',
    'The screenshot on page 3 failed. Call read-pdf-pages with as "image" for that page.',
  ]);
  assert.deepEqual(f.pages, [1]);
});

for (const protocol of protocols) {
  test(protocol + ' stops at a failed crop and reconstructs the unread range after restart', async t => {
    t.mock.method(console, 'warn', () => {});
    const f = await bookFixture(protocol, 8);
    f.page = n => n === 7 ? marked(f, n, outline.path) : text(n, 'page ' + n);
    f.environment.pdfs.regionImages = async () => { throw Error('crop'); };
    f.tools(readPages(5, 8), readPages(7));
    const body = await f.ask({ pdfs: [outline] });
    const reason = 'The screenshot of a formula or table on page 7 failed. ';
    const retry = 'Call read-pdf-pages again with as "image" for page 7';
    const partial = reason + 'Pages 7-8 were not read. ' + retry + ', or continue from page 8.';
    const failed = reason + 'Page 7 was not read. ' + retry + '.';
    const wire = JSON.stringify(history(body));
    assert.ok(wire.includes(JSON.stringify('</page>\n</context_pdf>\n</quick_ask_context>\n' + partial).slice(1)));
    assert.ok(wire.includes(JSON.stringify(failed)));
    assert.deepEqual(f.pages, [5, 6, 7]);
    const log = await f.log();
    const result = log.records.find(r => r.kind === 'history/output' && r.payload.pdfs).payload;
    assert.equal(result.unreadTo, 8);
    assert.equal(result.unreadReason, 'screenshot');
    assert.deepEqual(result.pdfs[0].pages, [text(5, 'page 5'), text(6, 'page 6')]);
    assert.deepEqual(result.event.result.parts, [{ kind: 'text', text: '' }]);
    const checkpoint = f.raw();
    const next = await f.ask();
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    await f.open();
    assert.deepEqual(f.runtime.snapshot(f.id).toolGroups[0].calls[0].summary.pages, [5, 6]);
    assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
  });
}

test('a missing final image is recorded and validated, and the next simultaneous call can retry it', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = await bookFixture();
  const draw = t.mock.method(f.environment.pdfs, 'pageImages');
  draw.mock.mockImplementationOnce(async () => { throw Error('draw'); }, 1);
  f.budget = (_, id, capacity, tokens = 0) => tokens <= 5000 + scanMarkup(3) + scanMarkup(4);
  await f.open();
  f.tools(readPages(3, 4, 'image'), readPages(4, 4, 'image'));
  const body = await f.ask({ pdfs: [outline] });
  const [partial, retry] = body.input.filter(item => item.type === 'function_call_output');
  assert.ok(partial.output[0].text.endsWith('Page 4 could not be drawn as an image. Page 4 was not read.'));
  assert.equal(retry.output[1].text, 'book.pdf p4');
  assert.deepEqual(f.pages, []);
  const log = await f.log();
  const result = log.records.find(r => r.kind === 'history/output' && r.payload.pdfs).payload;
  assert.equal(result.unreadReason, 'render');
  assert.equal(result.unreadTo, 4);
  for (const change of [
    p => { delete p.unreadTo; }, p => { p.unreadTo = 3; }, p => { p.unreadTo = 5; },
    p => { p.unreadReason = 'layout'; }, p => { p.unreadReason = null; },
    p => { p.pdfs[0].unreadReason = 'render'; }, p => { delete p.pdfs; },
  ]) {
    const copy = structuredClone(log);
    change(copy.records.find(r => r.kind === 'history/output' && r.payload.pdfs).payload);
    assert.throws(() => replayRecords(copy), /Invalid Quick Ask history/, String(change));
  }
  await f.open();
  assert.ok(JSON.stringify(await f.ask()).includes('Page 4 could not be drawn as an image. Page 4 was not read.'));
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
    { imageTurn: { ...require('../src/quick-ask/image-selection').createImageTurn('test'), acceptPages: () => accept } }, (_, tokens = 0) => tokens <= 2500 + scanMarkup(n));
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

const box = [10, 20, 82, 56];
function marked(f, number, path = paper, type = 'formula', labels = ['10', '11', '13']) {
  const { image } = f.scan(number, false, path).images[0];
  image.path += '-r2';
  return { ...text(number, '😀\n\nAfter'), regions: [{ id: 'r2', box, treatment: 'image' }],
    marks: [{ at: 3, region: 'r2', type, labels }], images: [{ part: 'r2', image }] };
}
function singleRegion(page, path = paper) {
  const { number, regions, images } = page;
  return { ...pdf([{ number, kind: 'image', regions, images }], path), content: 'region' };
}

// Return prepared tool additions directly. No PDF reader or renderer is involved.
async function preparedResults(f, protocol, results) {
  f.toolExecutor = { createQuestionState: () => ({}), async executeCall(call) {
    const pdf = results[Number(call.callId.slice(1))];
    return { ok: true, path: pdf.path, pdf };
  } };
  await f.open();
  f.nextReply = toolReply(protocol, results.map(pdf => pdf.content === 'region'
    ? { name: 'read-pdf-region', input: { path: pdf.path, region: 'p' + pdf.pages[0].number + '-r2' } }
    : readPages(pdf.pages[0].number, pdf.pages.at(-1).number, 'text', pdf.path)));
}

for (const [index, protocol] of protocols.entries()) {
  test(protocol + ' replays region input, tool pages and a region result byte for byte', async () => {
    const f = await fixture(protocol);
    const page = marked(f, 8);
    const figure = marked(f, 9, paper, 'figure', ['4']);
    const table = marked(f, 10, paper, 'table', ['2']);
    await preparedResults(f, protocol, [pdf([table]), singleRegion(figure), singleRegion(page)]);
    const body = await f.ask({ pdfs: [pdf([page, { ...figure, images: [] }])], images: ['a.png'] });
    const wire = JSON.stringify(history(body));
    assert.ok(wire.includes('😀\\n[Formulas (10)-(13), region p8-r2: image attached]\\nAfter'));
    assert.ok(wire.includes('[Figure 4, region p9-r2: call read-pdf-region to see it]'));
    assert.ok(wire.includes('[Table 2, region p10-r2: image attached]'));
    for (const number of [8, 9, 10]) {
      assert.equal(wire.split(paper + ' p' + number + '-r2').length, 2);
      assert.deepEqual(f.tracker.pdfRegion(paper, number, 'r2')?.box, box);
    }
    const { records } = await f.log();
    const input = records.find(r => r.kind === 'history/input').payload.pdfs[0];
    assert.deepEqual(input.pages[0].regions, [{ id: 'r2', box }]);
    assert.deepEqual(input.pages[0].marks, page.marks);
    assert.equal(input.pages[1].images, undefined);
    const outputs = records.filter(r => r.kind === 'history/output' && r.payload.pdfs);
    assert.deepEqual(outputs[2].payload.pdfs[0].pages[0].images, [{ part: 'r2', referenceOnly: true }]);
    assert.equal(outputs[0].payload.pdfs[0].pages[0].images[0].image.path, paper + '#page=10-r2');
    assert.doesNotMatch(f.raw(), /treatment|data:image|see image|image attached|call read-pdf-region|<page number=/);
    const checkpoint = f.raw();
    const next = await f.ask();
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    await f.open();
    const state = f.runtime.stateFor(f.id);
    assert.equal(state.imageHistory.pdfTokens(state.items), 3 * 5 * 3 * 1.2);
    assert.deepEqual(f.tracker.pdfRegion(paper, 10, 'r2')?.box, box);
    assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
    assert.equal((await f.runtime.configure(f.id, { protocol: protocols[(index + 1) % 3] })).status, 'committed');
    assert.match(JSON.stringify(history(await f.ask())), /Table 2, region p10-r2: image attached/);
    assert.deepEqual(f.tracker.pdfRegion(paper, 9, 'r2')?.box, box);
  });
}

test('marks use UTF-16 offsets, separate lines and the current image capability', async () => {
  const f = await fixture();
  const page = { ...marked(f, 8, paper, 'figure', ['4']), images: [], text: '😀end' };
  page.marks[0].at = 2;
  page.marks.push({ at: 2, type: 'paragraph', region: 'r2', labels: [] });
  const pure = { ...marked(f, 9, paper, 'formula', []), text: '', images: [] };
  pure.marks[0].at = 0;
  const first = await f.ask({ pdfs: [pdf([page, pure])] });
  const xml = blocks(first).find(block => block.text?.includes('<context_pdf path=')).text;
  assert.ok(xml.includes('😀\n[Figure 4, region p8-r2: call read-pdf-region to see it]\n'
    + '[Formulas in this paragraph may be garbled, region p8-r2: call read-pdf-region if you need to see it]\nend'));
  assert.ok(xml.includes('<page number="9">\n[Formula, region p9-r2: call read-pdf-region to see it]\n</page>'));
  assert.equal((await f.runtime.configure(f.id, { model: textModel })).status, 'committed');
  const body = await f.ask();
  assert.doesNotMatch(JSON.stringify(body), /read-pdf-region|have no region ID/);
  assert.ok(JSON.stringify(body).includes('[Figure 4 image not included: the model used for this question cannot view images.]'));
  assert.ok(JSON.stringify(body).includes('that the text does not show'));
  await f.open();
  assert.deepEqual(envelope(await f.ask()), envelope(body));
  assert.equal((await f.runtime.configure(f.id, { model: 'gpt-5' })).status, 'committed');
  assert.deepEqual(envelope(await f.ask()), envelope(first));
});

test('region validation rejects broken structure on input and tool output, including unreadTo', async () => {
  const f = await fixture();
  await preparedResults(f, 'responses', [singleRegion(marked(f, 9))]);
  await f.ask({ pdfs: [pdf([marked(f, 8)]), singleRegion(marked(f, 7))] });
  const log = await f.log();
  for (const corrupt of [
    ...[null, [], [1], [1, 2, 3], [1, 2.123], [0, 2], [-1, 1], [1, Infinity], ['1', 2]]
      .map(size => page => { page.size = size; }),
    (_, input) => { input.pdfs[1].pages[0].size = [1, 0]; },
    (_, input, result) => { result.pdfs[0].pages[0].size = [0, 1]; },
    page => page.regions.push(page.regions[0]),
    page => { page.regions[0].id = 'r0'; },
    page => { page.regions[0].box[0] = Infinity; },
    page => { page.regions[0].box[0] = 82; },
    page => { page.regions[0].box[3] = 19; },
    page => { page.regions[0].box[3] = 56.123; },
    page => { page.marks[0].region = 'r1'; },
    page => { page.marks[0].type = 'inline'; },
    page => { page.marks[0].type = 'table'; },
    page => { page.marks[0].labels = [3]; },
    page => { page.marks[0].at = -1; },
    page => { page.marks[0].at = page.text.length + 1; },
    page => page.marks.push({ ...page.marks[0], at: 1 }),
    page => { page.images[0].part = 'r1'; },
    page => { page.images[0].image.url = 'data:image/webp;base64,YQ=='; },
    page => { page.images[0].referenceOnly = true; },
    page => { page.images = []; },
    (_, input) => { input.unreadTo = 10; },
    (_, input) => { input.unreadReason = 'render'; },
    (_, input, result) => { result.unreadReason = 'screenshot'; },
    (_, input) => { input.pdfs[1].pages[0].images = []; },
    (_, input, result) => { result.unreadTo = 10; },
    (_, input, result) => { result.pdfs[0].pages[0].regions[0].id = 'r1'; },
    (_, input, result) => { result.pdfs[0].pages[0].regions.push({ id: 'r3', box }); },
    (_, input, result) => { result.pdfs[0].pages.push(text(10, 'extra')); },
  ]) {
    const records = structuredClone(log.records);
    const input = records.find(r => r.kind === 'history/input').payload;
    const output = records.find(r => r.kind === 'history/output' && r.payload.pdfs).payload;
    corrupt(input.pdfs[0].pages[0], input, output);
    await assert.rejects(f.store.importSession({ id: 'bad', header: log.header, records }), /Invalid Quick Ask history/, String(corrupt));
  }
});

test('effective region history follows accepted renames, retry, withdrawal and compaction', async () => {
  const f = await fixture();
  const original = marked(f, 8);
  const changed = marked(f, 8);
  const newer = [0, 0, 32, 32];
  changed.regions[0].box = newer;
  await f.ask({ pdfs: [pdf([original])] });
  await preparedResults(f, 'responses', [pdf([changed])]);
  await f.ask({ editDraft: draft });
  assert.deepEqual(f.tracker.pdfRegion(paper, 8, 'r2')?.box, newer);
  assert.equal((await f.runtime.withdraw(f.id)).status, 'committed');
  assert.deepEqual(f.tracker.pdfRegion(paper, 8, 'r2')?.box, box);
  await f.open();
  assert.deepEqual(f.tracker.pdfRegion(paper, 8, 'r2')?.box, box);
  const other = marked(f, 10);
  f.reject = 'Retry this request';
  const failed = await f.runtime.send(f.id, 'Read', { pdfs: [pdf([changed])] });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(f.tracker.pdfRegion(paper, 8, 'r2')?.box, box);
  delete f.reject;
  await preparedResults(f, 'responses', [pdf([changed]), pdf([other]), pdf([text(8, 'Plain')])]);
  await f.ask({ editDraft: draft }, 'retry '.repeat(2500));
  assert.ok(f.tracker.renamedFile(paper, 'moved.pdf'));
  await f.store.tails.get(f.id);
  await f.ask();
  assert.equal(f.tracker.pdfRegion(paper, 8, 'r2')?.box, undefined);
  assert.deepEqual(f.tracker.pdfRegion('moved.pdf', 8, 'r2')?.box, newer);
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  assert.match(JSON.stringify(history(f.requests.at(-1))), /Formulas \(10\)-\(13\), region p10-r2: image attached/);
  await f.open();
  assert.deepEqual(f.tracker.pdfRegion('moved.pdf', 10, 'r2')?.box, box);
  assert.deepEqual(f.tracker.pdfRegion('moved.pdf', 8, 'r2')?.box, newer);
  assert.equal(f.tracker.pdfRegion(paper, 8, 'r2')?.box, undefined);
  assert.deepEqual(f.tracker.pdfAllowlist(), ['moved.pdf']);
});

test('automatic regions yield to attachments and whole pages across multiple PDFs', async () => {
  for (const [scans, count] of [[0, 50], [52, 47], [99, 0]]) {
    const f = await fixture('responses', 500000);
    const pdfs = [paper, outline.path].map(path => pdf(Array.from({ length: 55 }, (_, i) => marked(f, i + 1, path)), path));
    if (scans) pdfs.push(pdf(Array.from({ length: scans }, (_, i) => f.scan(i + 1, false, 'last.pdf')), 'last.pdf'));
    const body = await f.ask({ pdfs, images: ['a.png'] });
    assert.equal(images(body).length, 1 + scans + count);
    const selected = (await f.log()).records.find(r => r.kind === 'history/input').payload.pdfs;
    const pages = selected.slice(0, 2).flatMap(pdf => pdf.pages);
    assert.ok(pages.every((page, i) => i < count ? page.images.length === 1 : !page.images));
    assert.equal(JSON.stringify(envelope(body)).split('call read-pdf-region').length - 1, 110 - count);
    assert.equal(pdfs[1].pages.at(-1).images.length, 1);
    const state = f.runtime.stateFor(f.id);
    assert.equal(state.imageHistory.pdfTokens(state.items), scans * 2500 + count * 18);
    assert.equal(state.turn.requestMeasurement.localTokens + measureItems([state.items.at(-1)]), f.runtime.snapshot(f.id).occupancy.tokens);
  }
});

test('base64 limits skip the oversized region without reading its bytes or losing later marks', async () => {
  const f = await fixture();
  const big = marked(f, 1);
  big.images[0].image.size = 4;
  Object.defineProperty(big.images[0].image, 'url', { get() { throw Error('unselected image'); } });
  const scans = [f.scan(3, false, paper, 16875000), f.scan(4, false, paper, 16874997)];
  const body = await f.ask({ pdfs: [pdf([big, marked(f, 2), ...scans])] });
  assert.equal(images(body).length, 3);
  assert.match(JSON.stringify(envelope(body)), /region p1-r2: call read-pdf-region.*region p2-r2: image attached/);
});

test('export, cleanup, eviction targets and reattachment preserve region identity', async () => {
  const f = await fixture('responses', 500000);
  const page = marked(f, 8), tool = marked(f, 9);
  await preparedResults(f, 'responses', [singleRegion(tool)]);
  await f.ask({ pdfs: [pdf([page])], images: ['a.png'] });
  const { turnId } = f.runtime.snapshot(f.id);
  const log = await f.log();
  const data = JSON.stringify(buildExport({ sessions: [{ id: f.id, ...log }] }));
  assert.doesNotMatch(data, /data:image|see image|image attached/);
  const [copy] = parseExport(data).export.sessions;
  const id = await f.store.importSession({ ...copy, id: 'copy' });
  await f.open(id);
  const options = { store: f.store, drafts: new Map(), openDrafts: () => [], busy: () => false };
  await f.store.delete(f.id);
  await cleanupImages({ ...options, deleted: log });
  for (const p of [page, tool]) assert.ok(f.files.has(p.images[0].image.storedPath));
  const body = await f.ask({ pdfs: [pdf(Array.from({ length: 99 }, (_, i) => f.scan(i + 20)))] });
  const wire = JSON.stringify(history(body));
  assert.match(wire, /region p8-r2: image attached.*\[Image omitted: region p8-r2 was removed to stay within the request size limit\. Call read-pdf-region with this region ID to view it again\.\]/);
  const changes = (await f.store.readLog(id)).records.find(r => r.kind === 'session/images').payload.changes;
  assert.deepEqual(changes.filter(c => c.placeholder.includes('read-pdf-region')).map(c => JSON.parse(c.target)),
    [[turnId, null, 1], [turnId, 'c0', 0]]);
  await f.open(id);
  assert.deepEqual(f.tracker.pdfRegion(paper, 9, 'r2')?.box, box);
  assert.match(JSON.stringify(history(await f.ask({ pdfs: [pdf([page])] }))), /papers\/a&b.pdf p8-r2/);
  const deleted = await f.store.readLog(id);
  await f.store.delete(id);
  await cleanupImages({ ...options, deleted });
  for (const p of [page, tool]) assert.ok(!f.files.has(p.images[0].image.storedPath));
});

test('renderer 12 text and image pages still open without a migration', async () => {
  const f = await fixture();
  const first = await f.ask({ pdfs: [pdf([text(1, 'Earlier beta'), f.scan(2)])] });
  const previous = f.raw().replace('"rendererVersion":16', '"rendererVersion":12');
  assert.notEqual(previous, f.raw());
  f.files.set(f.store.adapterPathFor(f.id), previous);
  await f.open();
  assert.equal(f.raw(), previous);
  assert.deepEqual(envelope(await f.ask()), envelope(first));
});

test('read estimates use the rendered marks and only the attached boxes', async () => {
  const { pdfPageTokens } = require('../src/quick-ask/pdf-tools');
  const { estimateText } = require('../src/quick-ask/tokens');
  const f = await fixture();
  const page = marked(f, 8);
  const planned = { ...page, images: [{ part: 'r2' }] };
  const cost = estimateText('😀\n[Formulas (10)-(13), region p8-r2: image attached]\nAfter');
  assert.equal(pdfPageTokens(planned), cost + 18);
  assert.equal(pdfPageTokens({ ...page, images: [{ part: 'r2', referenceOnly: true }] }), cost);
  assert.equal(pdfPageTokens({ ...page, images: [] }), estimateText('😀\n[Formulas (10)-(13), region p8-r2: call read-pdf-region to see it]\nAfter'));
  assert.equal(pdfPageTokens(singleRegion(page).pages[0]), 18);
  assert.equal(pdfPageTokens({ ...planned, regions: [{ id: 'r2', box: [0, 0, 900, 900] }] }), cost + 2500);
});

const regionCall = (region, path = outline.path) => ({ name: 'read-pdf-region', input: { path, region } });
function regionReader(f) {
  const rendered = [];
  f.environment.pdfs.regionImages = async (_, path, number, regions, signal, selection) => regions.flatMap(({ id, box }) => {
    signal?.throwIfAborted();
    if (selection && !selection.canRender(id)) return [];
    rendered.push({ path, number, id, box });
    const image = f.scan(number, false, path).images[0].image;
    image.path += '-' + id;
    return !selection || selection.accept(image) ? [{ part: id, image }] : [];
  });
  return rendered;
}

test('reference-only regions leave all fifty automatic places available to other PDFs', async () => {
  const f = await fixture();
  const a = pdf(Array.from({ length: 50 }, (_, i) => marked(f, i + 1)));
  const b = pdf(Array.from({ length: 10 }, (_, i) => marked(f, i + 1, 'b.pdf')), 'b.pdf');
  await f.ask({ pdfs: [a] });
  await f.open();
  const body = await f.ask({ pdfs: [a, b] });
  assert.equal(images(body).length, 60);
  const latest = (await f.log()).records.findLast(r => r.kind === 'history/input').payload.pdfs;
  assert.ok(latest[0].pages.every(page => page.images[0].referenceOnly));
  assert.ok(latest[1].pages.every(page => page.images[0].image));
});

test('read-pdf-region resolves a figure, records its caption and never credits a page read', async () => {
  const f = await bookFixture();
  const rendered = regionReader(f);
  const figure = { ...marked(f, 2, outline.path, 'figure', ['4']), images: [] };
  await f.ask({ pdfs: [pdf([figure], outline.path)] });
  await f.open();
  f.tools(regionCall('p2-r2'), regionCall('p2-r2'));
  const body = await f.ask();
  assert.equal(JSON.stringify(history(body)).split('book.pdf p2-r2').length, 2);
  assert.ok(rendered.every(r => r.number === 2 && r.id === 'r2' && r.path === outline.path));
  assert.deepEqual(rendered[0].box, box);
  assert.deepEqual(f.pages, []);
  const records = (await f.log()).records;
  const [first, second] = records.filter(r => r.kind === 'history/output' && r.payload.pdfs).map(r => r.payload.pdfs[0]);
  assert.equal(first.content, 'region');
  assert.deepEqual(first.pages[0].size, [200, 400]);
  assert.ok(JSON.stringify(history(body)).includes('book.pdf p2-r2 box=[5.0, 5.0, 41.0, 14.0]'));
  assert.deepEqual(second.pages[0].images, [{ part: 'r2', referenceOnly: true }]);
  assert.equal(conversationFromRecords(replayRecords(await f.log())).findLast(e => e.role === 'assistant').pdfSources, undefined);
  const check = () => {
    const calls = f.runtime.snapshot(f.id).toolGroups.at(-1).calls;
    assert.deepEqual(calls[0].summary, { path: outline.path, region: 'p2-r2', page: 2, type: 'figure', labels: ['4'], image: true });
    assert.deepEqual(require('../src/quick-ask/pdf-sources').toolReadPages([{ turnId: 't', calls }], 't'), []);
  };
  check();
  await f.open();
  check();
  f.tools(regionCall('p2-r2'));
  await f.ask();
  assert.equal((await f.log()).records.findLast(r => r.payload.pdfs).payload.pdfs[0].pages[0].images[0].referenceOnly, true);
});

test('a region read reports all formula numbers in mark order, including after restart', async () => {
  const f = await bookFixture();
  regionReader(f);
  const page = marked(f, 2, outline.path, 'formula', ['14']);
  page.marks.push({ at: page.text.length, region: 'r2', type: 'formula', labels: ['15', '16'] });
  await f.ask({ pdfs: [pdf([page], outline.path)] });
  for (const restart of [false, true]) {
    if (restart) await f.open();
    f.tools(regionCall('p2-r2'));
    await f.ask();
    const { summary } = f.runtime.snapshot(f.id).toolGroups.at(-1).calls[0];
    assert.deepEqual(summary.labels, ['14', '15', '16']);
  }
});

test('region paths, IDs, model capability and context limits are checked before rendering', async () => {
  const f = await bookFixture();
  const rendered = regionReader(f);
  const figure = { ...marked(f, 1, outline.path), images: [] };
  await f.ask({ pdfs: [pdf([figure], outline.path)] });
  f.tools(regionCall('p1-r2', 'secret.pdf'), ...['p1-r3', 'p01-r2', 'p0-r1', 'r2', 'p1-r2 ', 'p2-r2'].map(id => regionCall(id)));
  const wire = JSON.stringify(history(await f.ask()));
  assert.ok(wire.includes(unavailable));
  assert.equal(wire.split('Region not found. Use a region ID as written in the page text, such as p126-r1.').length - 1, 6);
  assert.deepEqual(f.opens, [outline.path]);
  assert.deepEqual(rendered, []);
  f.budget = (_, __, ___, tokens = 0) => tokens < 18;
  await f.open();
  f.tools(regionCall('p1-r2'));
  assert.match(JSON.stringify(history(await f.ask())), /Context space exhausted; cannot read the PDF region\./);
  assert.equal((await f.runtime.configure(f.id, { model: textModel })).status, 'committed');
  f.tools(regionCall('p1-r2'));
  const response = await f.ask();
  assert.ok(!response.tools.some(t => t.name === 'read-pdf-region'));
  assert.match(JSON.stringify(history(response)), /Unsupported tool; not executed/);
  assert.deepEqual(rendered, []);
});

test('parallel reads share automatic slots in call order while explicit reads have their own allowance', async () => {
  const f = await bookFixture('responses', 200);
  const rendered = regionReader(f);
  const a = pdf(Array.from({ length: 49 }, (_, i) => marked(f, i + 1)));
  const figure = { ...marked(f, 3, outline.path, 'figure', ['7']), images: [] };
  f.page = n => {
    const { images, ...page } = marked(f, n, outline.path);
    return page;
  };
  f.tools(readPages(1), readPages(2), regionCall('p3-r2'));
  await f.ask({ pdfs: [a, pdf([figure], outline.path)] });
  assert.deepEqual(rendered.map(r => r.number), [1, 3]);
  const pdfs = (await f.log()).records.filter(r => r.kind === 'history/output' && r.payload.pdfs).map(r => r.payload.pdfs[0]);
  assert.ok(pdfs[0].pages[0].images);
  assert.equal(pdfs[1].pages[0].images, undefined);
  assert.equal(pdfs[2].content, 'region');
  await f.open();
  f.tools(readPages(1), readPages(2));
  const body = await f.ask({ pdfs: [pdf(Array.from({ length: 50 }, (_, i) => marked(f, i + 1, 'c.pdf')), 'c.pdf')] });
  const latest = (await f.log()).records.filter(r => r.kind === 'history/output' && r.payload.pdfs).slice(-2);
  assert.ok(JSON.stringify(body).includes('p1-r2'));
  assert.ok(latest[0].payload.pdfs[0].pages[0].images[0].referenceOnly);
  assert.equal(latest[1].payload.pdfs[0].pages[0].images, undefined);
});

test('the page read limit includes marks and regions before rendering an unread page', async () => {
  const f = await bookFixture('responses', 10);
  const rendered = regionReader(f);
  f.page = n => {
    const { images, ...page } = marked(f, n, outline.path);
    page.regions[0].box = [0, 0, 900, 900];
    return page;
  };
  f.tools(readPages(1, 10));
  const body = await f.ask({ pdfs: [outline] });
  assert.deepEqual(rendered.map(r => r.number), [1, 2, 3, 4, 5, 6, 7]);
  assert.match(JSON.stringify(body), /Pages 8-10 were not read/);
});

test('search reads only original text and forced scans do not recognize text', async t => {
  const f = await bookFixture('responses', 1);
  const detect = t.mock.method(require('../src/quick-ask/pdf-layout'), 'recognizePdfPage', async (_, page) =>
    ({ ...page, lines: [{ text: '', mark: { type: 'figure', region: 'r2', labels: [] } }],
      regions: [{ id: 'r2', box, treatment: 'placeholder' }] }));
  f.page = n => ({ ...text(n, 'OriginalOnly'), items: [] });
  f.tools(searchPdf('OriginalOnly'), readPages(1, 1, 'image'));
  await f.ask({ pdfs: [outline] });
  assert.equal(detect.mock.callCount(), 0);
  f.tools(readPages(1), searchPdf('OriginalOnly'));
  const wire = JSON.stringify(await f.ask());
  assert.equal(detect.mock.callCount(), 1);
  assert.ok(wire.includes('[Figure, region p1-r2: call read-pdf-region to see it]'));
  assert.ok(f.searches.every(search => search.pages[0].text === 'OriginalOnly'));
});

test('explicit regions stop at the overall count or byte limit without rendering', async () => {
  for (const limit of ['count', 'size']) {
    const f = await bookFixture();
    const rendered = regionReader(f);
    const full = limit === 'count' ? Array.from({ length: 100 }, (_, i) => f.scan(i + 1))
      : [f.scan(1, false, paper, 16875000), f.scan(2, false, paper, 16875000)];
    const figure = { ...marked(f, 1, outline.path), images: [] };
    f.tools(regionCall('p1-r2'));
    const wire = JSON.stringify(await f.ask({ pdfs: [pdf(full), pdf([figure], outline.path)] }));
    assert.match(wire, /would exceed 100 images or 45 MB/);
    assert.deepEqual(rendered, []);
  }
});

test('the first PDF call gets the last automatic slot even when its file opens last', async () => {
  const f = await bookFixture();
  const rendered = regionReader(f);
  const open = f.environment.pdfs.open;
  const gate = Promise.withResolvers();
  f.environment.pdfs.open = async path => {
    if (path === 'first.pdf') await gate.promise;
    else gate.resolve();
    return open(path);
  };
  f.page = n => {
    const { images, ...page } = marked(f, n);
    return page;
  };
  const tools = createPdfTools({ files: f.environment.pdfs, model: 'gpt-5', allowlist: ['first.pdf', 'last.pdf'] });
  const turn = require('../src/quick-ask/image-selection').createImageTurn('t');
  turn.selectPdfs([pdf(Array.from({ length: 49 }, (_, i) => marked(f, i + 1)))], true);
  const read = path => tools.execute({ name: 'read-pdf-pages', arguments: readPages(1, 1, 'text', path).input },
    { imageTurn: turn }, () => true);
  const results = await Promise.all([read('first.pdf'), read('last.pdf')]);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(rendered.map(r => r.path), ['first.pdf']);
  await tools.release();
});

test('a region read after a rename and compaction uses the current file at the recorded box', async () => {
  const f = await bookFixture();
  const rendered = regionReader(f);
  await f.ask({ pdfs: [pdf([marked(f, 1, outline.path)], outline.path)] }, 'older '.repeat(2500));
  assert.ok(f.tracker.renamedFile(outline.path, 'changed.pdf'));
  await f.store.tails.get(f.id);
  await f.ask();
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.open();
  f.tools(regionCall('p1-r2', 'changed.pdf'));
  const body = await f.ask();
  assert.deepEqual(rendered, [{ number: 1, id: 'r2', path: 'changed.pdf', box }]);
  assert.match(JSON.stringify(body), /changed.pdf p1-r2/);
});

test('unknown fields in structured PDF pages and image references do not prevent reopening', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [pdf([marked(f, 1), f.scan(2)])] });
  const log = await f.log();
  const [page, scan] = log.records.find(r => r.kind === 'history/input').payload.pdfs[0].pages;
  page.rawText = 'Second copy';
  page.regions[0].treatment = 'image';
  page.marks[0].future = true;
  for (const p of [page, scan]) {
    p.images[0].future = true;
    p.images[0].image.future = true;
  }
  const copy = await f.store.importSession({ ...log, id: 'future' });
  await f.open(copy);
  const body = await f.ask();
  assert.equal(images(body).length, 2);
  assert.doesNotMatch(JSON.stringify(history(body)), /Second copy|treatment/);
});

for (const protocol of protocols) {
  test(protocol + ' retains version A of both a page and a region after A, B, A and compaction', async () => {
    const f = await fixture(protocol);
    const a = [f.scan(1), marked(f, 8)];
    const b = [f.scan(2), marked(f, 9)];
    for (const [i, page] of b.entries()) {
      page.number = a[i].number;
      page.images[0].image.path = a[i].images[0].image.path;
    }
    const first = await f.ask({ pdfs: [pdf(a)] }, 'earlier '.repeat(4000));
    await f.ask({ pdfs: [pdf(b)] });
    await f.ask({ pdfs: [pdf(a)] });
    const latest = (await f.log()).records.findLast(r => r.kind === 'history/input');
    assert.deepEqual(latest.payload.pdfs[0].pages.map(p => p.images[0].image.sha256), a.map(p => p.images[0].image.sha256));
    assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
    await f.open();
    assert.deepEqual(images(await f.ask()), images(first));
  });
}

for (const protocol of protocols) {
  test(protocol + ' promotes the first retained reference after compaction and restart', async () => {
    const f = await fixture(protocol);
    const pages = [marked(f, 1), f.scan(2, true)];
    await f.ask({ pdfs: [pdf(pages)] }, 'older '.repeat(4000));
    pages[0].size = [200, 400];
    await f.ask({ pdfs: [pdf(pages), pdf(pages)] });
    const log = await f.log();
    const last = log.records.findLast(r => r.kind === 'history/input');
    assert.ok(last.payload.pdfs.every(p => p.pages.every(page => page.images.every(entry => entry.referenceOnly))));
    assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
    const state = f.runtime.stateFor(f.id);
    assert.equal(state.imageHistory.pdfTokens(state.compactedItems), 2518);
    assert.equal(state.imageHistory.pageKeys(state.compactedItems).size, 3);
    const checkpoint = f.raw();
    const body = await f.ask();
    assert.equal(images(body).length, 3);
    assert.equal(JSON.stringify(history(body)).split(paper + ' p1-r2').length, 2);
    assert.ok(JSON.stringify(history(body)).includes(paper + ' p1-r2 box=[5.0, 5.0, 41.0, 14.0]'));
    assert.doesNotMatch(JSON.stringify(history(body)), /p2-(top|bottom) box=/);
    f.files.set(f.store.adapterPathFor(f.id), checkpoint);
    await f.open();
    assert.equal(JSON.stringify(await f.ask()), JSON.stringify(body));
    assert.equal((await f.runtime.configure(f.id, { model: textModel })).error.code, 'HISTORY_HAS_IMAGES');
  });
}

test('a promoted reference still shares the original omission target and counts toward the limit', async () => {
  const f = await fixture('responses', 500000);
  const repeated = pdf([marked(f, 1)]);
  await f.ask({ pdfs: [repeated] }, 'older '.repeat(4000));
  const original = f.runtime.snapshot(f.id).turnId;
  await f.ask({ pdfs: [repeated] });
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.open();
  const body = await f.ask({ pdfs: [pdf(Array.from({ length: 100 }, (_, i) => f.scan(2 + i)))] });
  assert.equal(images(body).length, 100);
  const changes = (await f.log()).records.find(r => r.kind === 'session/images').payload.changes;
  assert.deepEqual(JSON.parse(changes[0].target), [original, null, 0]);
  await f.open();
  assert.match(JSON.stringify(history(await f.ask())), /p1-r2 was removed/);
});

test('automatic compaction reselects prepared regions when fifty references become new images', async () => {
  const f = await fixture('chat-completions', 50000);
  const earlier = pdf(Array.from({ length: 50 }, (_, i) => marked(f, i + 1)));
  await f.ask({ pdfs: [earlier] }, 'older '.repeat(17000));
  await f.ask({}, 'Recent');
  const body = await f.ask({ pdfs: [earlier, pdf([marked(f, 51)])] }, 'pending '.repeat(18000));
  assert.equal(f.runtime.snapshot(f.id).compaction.active, true);
  assert.equal(images(body).length, 50);
  assert.match(JSON.stringify(history(body)), /region p51-r2: call read-pdf-region/);
});

test('a PDF renamed while an ordinary image loads never grants the replacement at its old path', async () => {
  const f = await bookFixture();
  const read = f.environment.images.readForSend;
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  f.environment.images.readForSend = async paths => {
    waiting.resolve();
    await resume.promise;
    return read(paths);
  };
  f.tools(readPages(1, 1, 'image'));
  const sending = f.ask({ pdfs: [outline], images: ['a.png'] });
  await waiting.promise;
  f.tracker.renamedFile(outline.path, 'moved.pdf');
  f.tracker.renamedFile('other.pdf', outline.path);
  resume.resolve();
  await sending;
  assert.deepEqual(f.opens, []);
  assert.deepEqual(f.tracker.pdfAllowlist(), ['moved.pdf']);
  await f.open();
  assert.deepEqual(f.tracker.pdfAllowlist(), ['moved.pdf']);
  f.tools(readPages(1), readPages(1, 1, 'text', 'moved.pdf'));
  await f.ask();
  assert.deepEqual(f.opens, ['moved.pdf']);
});

test('failed preparation does not announce a PDF that was never sent', async () => {
  const f = await fixture();
  f.environment.images.readForSend = async () => {
    f.tracker.renamedFile(outline.path, 'unsent.pdf');
    throw Error('missing image');
  };
  const result = await f.runtime.send(f.id, 'Ask', { pdfs: [outline], images: ['a.png'] });
  assert.equal(result.accepted, false);
  assert.deepEqual(f.tracker.pdfAllowlist(), []);
  assert.doesNotMatch(JSON.stringify(await f.ask()), /unsent\.pdf/);
  assert.doesNotMatch(f.raw(), /unsent\.pdf/);
});

test('failed preparation still revokes a displaced grant after restart', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [outline] });
  f.tracker.deletedFile(outline.path);
  f.environment.images.readForSend = async () => {
    f.tracker.renamedFile(paper, outline.path);
    throw Error('missing image');
  };
  const result = await f.runtime.send(f.id, 'Ask', { pdfs: [pdf([text(1, 'Other')])], images: ['a.png'] });
  assert.equal(result.accepted, false);
  assert.deepEqual(f.tracker.pdfAllowlist(), []);
  await f.store.tails.get(f.id);
  await f.open();
  assert.deepEqual(f.tracker.pdfAllowlist(), []);
});

test('a rename during first acceptance moves the grant immediately and queues the change', async () => {
  const f = await bookFixture();
  const fetch = f.environment.network.fetch;
  f.environment.network.fetch = async (...args) => {
    f.environment.network.fetch = fetch;
    assert.ok(f.tracker.renamedFile(outline.path, 'moved.pdf'));
    return fetch(...args);
  };
  f.tools(readPages(1), readPages(1, 1, 'text', 'moved.pdf'));
  await f.ask({ pdfs: [outline] });
  assert.deepEqual(f.opens, []);
  await f.open();
  f.tools(readPages(1, 1, 'text', 'moved.pdf'));
  assert.match(JSON.stringify(await f.ask()), /context_file_renamed.*book.pdf.*moved.pdf/);
  assert.deepEqual(f.opens, ['moved.pdf']);
});

test('swapping two file names under an in-flight request cannot redirect its tools', async () => {
  const f = await bookFixture();
  const a = 'a.pdf', b = 'b.pdf';
  await f.ask({ pdfs: [pdf([marked(f, 1, a)], a), pdf([marked(f, 2, b)], b)] });
  const fetch = f.environment.network.fetch;
  f.environment.network.fetch = async (...args) => {
    f.environment.network.fetch = fetch;
    f.tracker.renamedFile(a, 'tmp.pdf');
    f.tracker.renamedFile(b, a);
    f.tracker.renamedFile('tmp.pdf', b);
    return fetch(...args);
  };
  f.tools(readPages(1, 1, 'text', a), searchPdf('x', b), regionCall('p2-r2', a));
  await f.ask();
  assert.deepEqual(f.opens, []);
  assert.equal(f.tracker.pdfRegion(a, 1, 'r2'), undefined);
  assert.deepEqual(f.tracker.pdfRegion(b, 1, 'r2').box, box);
  f.tracker.deletedFile(a);
  assert.equal(f.tracker.pdfRegion(a, 2, 'r2'), undefined);
  f.tracker.renamedFile(b, a);
  await f.store.tails.get(f.id);
  await f.open();
  assert.equal(f.tracker.pdfRegion(a, 2, 'r2'), undefined);
  assert.deepEqual(f.tracker.pdfRegion(a, 1, 'r2').box, box);
  assert.deepEqual(f.tracker.pdfAllowlist(), [a]);
});

test('a move replaces the entire destination index, even for a source without regions', async () => {
  const f = await fixture();
  await f.ask({ pdfs: [outline, pdf([marked(f, 1)])] });
  f.tracker.renamedFile(outline.path, paper);
  assert.equal(f.tracker.pdfRegion(paper, 1, 'r2'), undefined);
  assert.deepEqual(f.tracker.pdfAllowlist(), [paper]);
});

test('a sync deletion forgets boxes but a same-path rewrite remains readable and searchable', async () => {
  const f = await bookFixture();
  await f.ask({ pdfs: [pdf([marked(f, 1, outline.path)], outline.path)] });
  f.tracker.deletedFile(outline.path);
  assert.equal(f.tracker.pdfRegion(outline.path, 1, 'r2'), undefined);
  assert.deepEqual(f.tracker.pdfAllowlist(), [outline.path]);
  await f.store.tails.get(f.id);
  await f.open();
  assert.equal(f.tracker.pdfRegion(outline.path, 1, 'r2'), undefined);
  f.page = n => text(n, 'Recreated paper');
  f.tools(readPages(1), searchPdf('Recreated'));
  const outputs = (await f.ask()).input.filter(item => item.type === 'function_call_output');
  assert.match(outputs[0].output, /Recreated paper/);
  assert.match(outputs[1].output, /4 matches/);
});

test('an unauthorized PDF renamed over a deleted PDF does not inherit its grant', async () => {
  const f = await bookFixture();
  await f.ask({ pdfs: [outline] });
  f.tracker.deletedFile(outline.path);
  f.tracker.renamedFile('other.pdf', outline.path);
  assert.deepEqual(f.tracker.pdfAllowlist(), []);
  await f.store.tails.get(f.id);
  await f.open();
  f.tools(readPages(1), searchPdf('Title'));
  await f.ask();
  assert.deepEqual(f.opens, []);
  assert.deepEqual(f.tracker.pdfAllowlist(), []);
});

test('a scan that cannot fit returns the preceding pages and records unreadTo', async () => {
  for (const [count, split] of [[94, false], [93, true]]) {
    const f = await bookFixture('responses', 10, 500000);
    f.environment.pdfs.pageImages = async (_, path, n) => f.scan(n, split && n === 7, path).images;
    f.tools(readPages(1, 10, 'image'));
    const body = await f.ask({ pdfs: [outline, pdf(Array.from({ length: count }, (_, i) => f.scan(1 + i)))] });
    const result = (await f.log()).records.find(r => r.kind === 'history/output' && r.payload.pdfs).payload;
    assert.equal(result.unreadTo, 10);
    assert.deepEqual(result.pdfs[0].pages.map(p => p.number), [1, 2, 3, 4, 5, 6]);
    assert.equal(result.unreadReason, undefined);
    assert.ok(JSON.stringify(history(body)).includes('Pages 7-10 were not read. Call read-pdf-pages again to continue.'));
  }
});

test('failed pages, repriced pages and failed calls return their automatic slots', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  for (const scenario of ['failed page', 'repriced page', 'failed call']) {
    const f = await bookFixture('responses', 3);
    const turn = require('../src/quick-ask/image-selection').createImageTurn('t');
    const keys = new Set();
    const files = f.environment.pdfs;
    regionReader(f);
    const render = files.regionImages;
    files.regionImages = async (...args) => {
      const images = await render(...args);
      if (scenario === 'failed page') throw Error('after the first crop');
      return images;
    };
    if (scenario === 'repriced page') keys.add(JSON.stringify([outline.path + '#page=2-r2', 'b'.repeat(64)]));
    f.page = n => {
      if (n === 1) return text(n, 'first');
      if (n === 3) throw Error('extraction failed after a successful page');
      const { images, ...page } = marked(f, n, outline.path);
      page.regions[0].box = [0, 0, 900, 900];
      return page;
    };
    const tools = createPdfTools({ files, allowlist: [outline.path], model: 'gpt-5', pageKeys: () => keys });
    const result = await tools.execute({ name: 'read-pdf-pages', arguments: readPages(1, scenario === 'failed call' ? 3 : 2).input },
      { imageTurn: turn }, (_, tokens = 0) => scenario !== 'repriced page' || tokens < 100);
    await tools.release();
    if (scenario === 'failed call') assert.equal(result.ok, false);
    else if (scenario === 'repriced page') assert.equal(result.unreadTo, 2);
    else {
      assert.deepEqual(result.pdf.pages, [text(1, 'first')]);
      assert.equal(result.unreadReason, 'screenshot');
      assert.equal(result.unreadTo, 2);
    }
    assert.equal(turn.regionSlots(), 50, scenario);
    assert.equal(turn.current.size, 0, scenario);
  }
});

test('a failed or cancelled crop returns its bytes, slot and tokens before a queued retry', async t => {
  t.mock.method(console, 'warn', () => {});
  for (const cancel of [false, true]) {
    const f = await bookFixture();
    const files = f.environment.pdfs;
    const controller = new AbortController();
    const turn = require('../src/quick-ask/image-selection').createImageTurn('t', [
      { path: 'one.png', size: 16875000 }, { path: 'two.png', size: 16874997 },
    ]);
    f.page = n => {
      if (n === 1) return text(1, 'a');
      const { images, ...page } = marked(f, n, outline.path);
      return page;
    };
    regionReader(f);
    const render = files.regionImages;
    let attempts = 0;
    files.regionImages = async (...args) => {
      const images = await render(...args);
      if (++attempts === 1) {
        assert.equal(turn.regionSlots(true), 0);
        if (cancel) controller.abort();
        throw Error('after acceptance');
      }
      return images;
    };
    const tools = createPdfTools({ files, allowlist: [outline.path], includeImages: true });
    const costs = [];
    const read = (from, signal) => tools.execute({ name: 'read-pdf-pages', arguments: readPages(from, 2).input },
      { imageTurn: turn }, (_, cost = 0) => { if (cost) costs.push(cost); return true; }, signal);
    const [partial, retry] = await Promise.all([read(1, controller.signal), read(2)]);
    if (cancel) assert.equal(partial.output, 'Cancelled');
    else assert.equal(partial.unreadReason, 'screenshot');
    const page = retry.pdf.pages[0];
    const extra = estimateText(renderPdfResult(retry.pdf)) - estimateText(renderPdfPage(page));
    assert.equal(costs[2], costs[1] + extra - (cancel ? costs[0] : 0));
    assert.equal(retry.pdf.pages[0].images.length, 1);
    assert.equal(attempts, 2);
    assert.equal(turn.current.size, 3);
    await tools.release();
  }
});

test('retained tool results can supply a compacted region and whole-page image', async () => {
  const f = await bookFixture('responses', 10, 50000);
  regionReader(f);
  await f.ask({ pdfs: [pdf([marked(f, 1, outline.path), f.scan(3, false, outline.path)], outline.path)] },
    'earlier '.repeat(13000));
  f.tools(regionCall('p1-r2'), readPages(3, 3, 'image'));
  await f.ask();
  const results = (await f.log()).records.filter(r => r.kind === 'history/output' && r.payload.pdfs);
  assert.equal(results.length, 2);
  assert.ok(results.every(r => r.payload.pdfs[0].pages[0].images[0].referenceOnly));
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  await f.open();
  const outputs = (await f.ask()).input.filter(item => item.type === 'function_call_output');
  assert.deepEqual(outputs.map(item => item.output.filter(part => part.type === 'input_image').length), [1, 1]);
});

test('a tool question cannot reuse the old allowlist after an earlier tool batch', async () => {
  const f = await bookFixture();
  const fetch = f.environment.network.fetch;
  let step = 0;
  f.environment.network.fetch = async (...args) => {
    if (++step === 2) {
      f.tracker.renamedFile(outline.path, 'moved.pdf');
      f.tools(readPages(2));
    }
    return fetch(...args);
  };
  f.tools(readPages(1));
  const body = await f.ask({ pdfs: [outline] });
  assert.ok(JSON.stringify(body).includes(unavailable));
  assert.deepEqual(f.pages, [1]);
});

const selectionGuide = '"pages" (only included_pages), "region" (part of a page the user selected), or "reference" (';

for (const protocol of protocols) test(protocol + ' snapshots the selection envelope and keeps region guidance stable across turns', async () => {
  const f = await fixture(protocol);
  const page = marked(f, 8);
  const selection = singleRegion(page);
  const whole = { ...pdf([page]), content: 'full' };
  const before = await f.ask();
  assert.ok(JSON.stringify(before).includes('part of a page the user selected'));
  const additions = [{ kind: 'selection', path: paper, page: 8, text: 'x + y', spans: [{ page: 8, first: 2, last: 3, count: 12 }] }];
  const first = await f.ask({ pdfs: [selection, whole], additions });
  assert.equal(images(first).length, 1);
  assert.equal(f.tracker.attachedPdfs()[0].long, false);
  const expected = [
    '<quick_ask_context>',
    '<context_pdf path="papers/a&amp;b.pdf" total_pages="200" content="full">',
    '<page number="8">', '😀', '[Formulas (10)-(13), region p8-r2: image attached]', 'After', '</page>', '</context_pdf>',
    '<context_pdf path="papers/a&amp;b.pdf" total_pages="200" content="region">',
    '<page number="8">', '<image ref="p8-r2"/>', '</page>', '</context_pdf>',
    '<context_selection path="papers/a&amp;b.pdf" page="8">', 'x + y', '</context_selection>', '</quick_ask_context>',
  ].join('\n');
  assert.ok(blocks(first).some(block => block.text === expected));
  assert.ok(JSON.stringify(first).includes(JSON.stringify(selectionGuide).slice(1, -1)));
  const log = await f.log();
  const records = log.records.findLast(r => r.kind === 'history/input').payload.pdfs;
  assert.deepEqual(records.map(p => p.content), ['full', 'region']);
  assert.ok(records[1].pages[0].images[0].referenceOnly);
  const checkpoint = f.raw();
  const next = await f.ask();
  assert.ok(JSON.stringify(next).includes('part of a page the user selected'));
  f.files.set(f.store.adapterPathFor(f.id), checkpoint);
  await f.open();
  assert.equal(f.tracker.attachedPdfs()[0].long, false);
  assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
});

test('a selection is mandatory outside the automatic fifty and an excess fails before sending', async () => {
  const f = await fixture('responses', 500000);
  const batch = n => Array.from({ length: n }, (_, i) => singleRegion(marked(f, i + 70)));
  const body = await f.ask({ pdfs: [pdf(Array.from({ length: 51 }, (_, i) => marked(f, i + 1))), ...batch(10)] });
  assert.equal(images(body).length, 60);
  const before = f.raw();
  assert.equal((await f.runtime.send(f.id, 'Excess', { pdfs: batch(101) })).error.code, 'IMAGE_TOTAL');
  assert.equal(f.requests.length, 1);
  assert.equal(f.raw(), before);
});

test('a later tool page cannot take the ID of a selection-only box, even across restart', async () => {
  const f = await bookFixture();
  const rendered = regionReader(f);
  const selected = marked(f, 2, outline.path);
  await f.ask({ pdfs: [outline, singleRegion(selected, outline.path)] });
  await f.open();
  const other = [11, 12, 32, 40];
  f.page = n => {
    const { images, ...page } = marked(f, n, outline.path);
    page.regions[0].box = other;
    return page;
  };
  f.tools(readPages(2));
  assert.match(JSON.stringify(await f.ask()), /region p2-r3: image attached/);
  assert.deepEqual(f.tracker.pdfRegion(outline.path, 2, 'r2').box, box);
  assert.deepEqual(f.tracker.pdfRegion(outline.path, 2, 'r3').box, other);
  await f.open();
  f.tools(regionCall('p2-r2'));
  await f.ask();
  assert.deepEqual(rendered.at(-1).box, box);
});

test('PDF span positions are checked wherever the log stores a selection, and extra fields are ignored', async () => {
  const { isWritableSession } = require('../src/quick-ask/sessions');
  const f = await fixture();
  const selection = { path: paper, page: 2, endPage: 4, text: 'a\nb', spans: [
    { page: 2, first: 2, last: 2, count: 3, future: true },
    { page: 4, first: 0, last: 1, count: 2 },
  ] };
  await f.ask({ pdfs: [pdf([text(2, 'a')])], additions: [{ kind: 'selection', ...selection }],
    editDraft: { ...draft, pending: { files: [], selections: [selection] } } });
  assert.equal((await f.runtime.withdraw(f.id)).status, 'committed');
  const log = await f.log();
  assert.ok(isWritableSession(log));
  const payload = (log, kind) => log.records.find(r => r.kind === kind).payload;
  for (const get of [
    log => payload(log, 'turn/started').additions[0],
    log => payload(log, 'turn/started').editDraft.pending.selections[0],
    log => payload(log, 'context/selection-added'),
    log => payload(log, 'session/withdrawn').draft.pending.selections[0],
  ]) {
    for (const fields of [{ before: '', after: '' }, { images: ['p2-r1'] }]) {
      const copy = structuredClone(log);
      Object.assign(get(copy), fields);
      assert.equal(isWritableSession(copy), false);
    }
    for (const bad of [{ start: -1 }, { start: null }, { start: 0.1 }, { end: 1 }, { page: 0 }, { page: 2.5 }, { first: -1 }, { first: 1.5 }, { last: 1 }, { last: 3 },
      { last: 2.5 }, { count: 2 }, { count: 3.2 }, { count: undefined }]) {
      const copy = structuredClone(log);
      Object.assign(get(copy).spans[0], bad);
      assert.equal(isWritableSession(copy), false);
    }
    for (const spans of [null, [], {}, [selection.spans[0]], [selection.spans[0], ...selection.spans]]) {
      const copy = structuredClone(log);
      get(copy).spans = spans;
      assert.throws(() => replayRecords(copy), /Invalid Quick Ask history/);
    }
  }
});

test('sending, pricing and summarizing use the same fixed PDF envelope guide', async () => {
  const { estimateInstructions } = require('../src/quick-ask/tokens');
  const f = await fixture();
  const body = await f.ask({ pdfs: [pdf([text(1, 'earlier '.repeat(3000))])] });
  const instructions = body.input[0].content[0].text;
  assert.ok(instructions.includes(selectionGuide));
  const estimated = await f.runtime.pricePendingRequest(f.runtime.stateFor(f.id), { question: 'Next' });
  assert.equal(estimated.price.components.instructions, estimateInstructions(instructions));
  await f.ask();
  assert.equal((await f.runtime.compactNow(f.id)).status, 'committed');
  assert.equal(f.requests.at(-1).input[0].content[0].text, instructions);
});

const boxCall = (box, page = 2) => ({ name: 'read-pdf-region', input: { path: outline.path, page, box, region: null } });
function boxReader(f) {
  const rendered = regionReader(f);
  f.environment.pdfs.boxImage = async (pdf, path, number, region, raster, signal) =>
    (await f.environment.pdfs.regionImages(pdf, path, number, [region], signal))[0].image;
  return rendered;
}

for (const protocol of protocols) test(protocol + ' box IDs survive parallel reads, later page layouts and replay', async () => {
  const f = await bookFixture(protocol);
  const rendered = boxReader(f);
  const first = boxCall([5, 5, 41, 14]);
  const second = boxCall([20, 30, 40, 50]);
  f.tools(first, second, first);
  await f.ask({ pdfs: [outline] });
  assert.deepEqual(rendered.map(r => r.id), ['r1', 'r2', 'r1']);
  assert.deepEqual(rendered[0].box, box);
  assert.deepEqual(f.pages, []);
  const results = (await f.log()).records.filter(r => r.kind === 'history/output' && r.payload.pdfs).map(r => r.payload.pdfs[0]);
  assert.equal(results.length, 3);
  assert.ok(results.every(pdf => pdf.content === 'region'));
  assert.deepEqual(results[1].pages[0].regions, [{ id: 'r2', box: [40, 120, 80, 200] }]);
  assert.deepEqual(results[1].pages[0].size, [200, 400]);
  assert.ok(JSON.stringify(history(f.requests.at(-1))).includes('book.pdf p2-r2 box=[20.0, 30.0, 40.0, 50.0]'));
  assert.deepEqual(results[2].pages[0].images, [{ part: 'r1', referenceOnly: true }]);
  assert.doesNotMatch(f.raw(), /"dpi"|"raster"|data:image/);
  await f.open();
  assert.deepEqual(f.runtime.snapshot(f.id).toolGroups.at(-1).calls[0].arguments,
    { path: outline.path, page: 2, box: first.input.box });
  f.page = n => {
    const { images, ...page } = marked(f, n, outline.path);
    page.regions[0].box = [8, 12, 32, 40];
    return page;
  };
  f.tools(readPages(2), second);
  await f.ask();
  assert.deepEqual(rendered.slice(-2).map(r => r.id), ['r3', 'r2']);
  await f.open();
  f.tools(regionCall('p2-r2'), first);
  await f.ask();
  assert.deepEqual(rendered.slice(-2).map(r => r.box), [[40, 120, 80, 200], box]);
  assert.deepEqual(rendered.slice(-2).map(r => r.id), ['r2', 'r1']);
});

test('a page and a box in the same batch reserve each other’s IDs in either order', async () => {
  for (const pageFirst of [false, true]) {
    const f = await bookFixture();
    const rendered = boxReader(f);
    f.page = n => {
      const { images, ...page } = marked(f, n, outline.path);
      page.regions[0].id = page.marks[0].region = 'r1';
      return page;
    };
    const a = boxCall([0, 0, 10, 10]), b = readPages(2);
    f.tools(...(pageFirst ? [b, a] : [a, b]));
    await f.ask({ pdfs: [outline] });
    assert.deepEqual(rendered.map(r => r.id), ['r1', 'r2']);
    await f.open();
    assert.deepEqual(f.tracker.pdfRegion(outline.path, 2, pageFirst ? 'r2' : 'r1').box, [0, 0, 20, 40]);
    assert.deepEqual(f.tracker.pdfRegion(outline.path, 2, pageFirst ? 'r1' : 'r2').box, box);
  }
});

for (const limit of ['automatic', 'count', 'size']) {
  test('boxes follow explicit read limits: ' + limit, async () => {
    const f = await bookFixture();
    const rendered = boxReader(f);
    const pages = limit === 'automatic' ? Array.from({ length: 50 }, (_, i) => marked(f, i + 1))
      : limit === 'count' ? Array.from({ length: 100 }, (_, i) => f.scan(i + 1))
      : [f.scan(1, false, paper, 16875000), f.scan(2, false, paper, 16875000)];
    f.tools(boxCall([0, 0, 50, 50]));
    const body = await f.ask({ pdfs: [pdf(pages), outline] });
    if (limit === 'automatic') {
      assert.equal(JSON.stringify(history(body)).split('data:image/webp').length - 1, 51);
      assert.equal(rendered.length, 1);
    } else {
      assert.match(JSON.stringify(body), /would exceed 100 images or 45 MB/);
      assert.deepEqual(rendered, []);
    }
  });
}

for (const split of [false, true]) test('a replacement page pays for new bytes and refunds a refusal, split=' + split, async () => {
  const f = await bookFixture();
  const { pageImageKey } = require('../src/quick-ask/pdf-input');
  const path = outline.path;
  const oldKeys = new Set(f.scan(2, split, path).images.map(({ image }) => pageImageKey({ ...image, sha256: 'f'.repeat(64) })));
  f.environment.pdfs.pageImages = async (_, path, n) => f.scan(n, false, path).images;
  const tools = createPdfTools({ files: f.environment.pdfs, model: 'gpt-5', allowlist: [path], pageKeys: () => oldKeys });
  const turn = require('../src/quick-ask/image-selection').createImageTurn('t');
  const read = (from, limit, to = from) => tools.execute({ name: 'read-pdf-pages', arguments: readPages(from, to, 'image').input },
    { imageTurn: turn }, (_, tokens = 0) => tokens <= limit);
  assert.equal((await read(2, 2499 + scanMarkup(2))).status, 'context');
  assert.equal(turn.current.size, 0);
  const prefix = await read(1, 2500 + scanMarkup(1), 2);
  assert.equal(prefix.unreadTo, 2);
  assert.equal(turn.current.size, 1);
  const limit = 5000 + scanMarkup(1) + 2 * scanMarkup(2);
  assert.equal((await read(2, limit)).ok, true);
  assert.equal((await read(2, limit)).ok, true);
  assert.equal((await read(3, limit)).status, 'context');
  await tools.release();
});

test('reading a page again keeps both boxes numbered at submission after an earlier tool crop', async () => {
  const { numberPrepared } = require('../src/quick-ask/pdf-region-index');
  const f = await bookFixture();
  const rendered = boxReader(f);
  const path = outline.path;
  const boxes = [[10, 20, 30, 40], [50, 60, 70, 80]];
  f.page = number => ({ ...text(number, 'Body'),
    regions: boxes.map((box, i) => ({ id: 'r' + (i + 1), box, treatment: 'image' })),
    marks: boxes.map((_, i) => ({ at: i, region: 'r' + (i + 1), type: 'formula', labels: [] })) });
  const waiting = pdf([f.page(2)], path);
  f.tools(boxCall([0, 0, 5, 5]));
  await f.ask({ pdfs: [outline] });
  const prepared = numberPrepared(waiting, [], f.tracker.pdfPageRegions).document;
  const ids = prepared.pages[0].regions.map(r => r.id);
  assert.deepEqual(ids, ['r2', 'r3']);
  await f.ask({ pdfs: [prepared] });
  await f.open();
  f.tools(readPages(2));
  await f.ask();
  assert.deepEqual(rendered.slice(-2).map(r => [r.id, r.box]), ids.map((id, i) => [id, boxes[i]]));
  const page = (await f.log()).records.findLast(r => r.kind === 'history/output' && r.payload.pdfs).payload.pdfs[0].pages[0];
  assert.deepEqual(page.marks.map(m => m.region), ids);
  assert.deepEqual(page.images.map(i => i.part), ids);
  await f.open();
  assert.deepEqual(ids.map(id => f.tracker.pdfRegion(path, 2, id).box), boxes);
});

for (const protocol of protocols) test(protocol + ' replays selected text, its surroundings and image IDs, including a reference', async () => {
  const f = await fixture(protocol);
  const first = marked(f, 8), second = marked(f, 8);
  first.size = [200, 400];
  second.regions = [{ id: 'r1', box: [17.2, 175.2, 99.2, 250.4] }];
  second.images[0].part = 'r1';
  second.images[0].image.path = paper + '#page=8-r1';
  const crops = [first, second].map(page => {
    const crop = singleRegion(page);
    crop.pages[0].size = [200, 400];
    return crop;
  });
  const selection = { path: paper, text: 'word', page: 8, before: '', after: ' afterward',
    spans: [{ page: 8, first: 1, last: 1, count: 2, start: 3, end: 7 }] };
  const additions = [{ kind: 'selection', ...selection, images: ['p8-r2', 'p8-r1'] }];
  const body = await f.ask({ pdfs: [pdf([first]), ...crops], additions,
    editDraft: { ...draft, pending: { files: [], selections: [selection] } } });
  const label = paper + ' p8-r1 box=[8.6, 43.8, 49.6, 62.6]';
  assert.equal(images(body).length, 2);
  assert.ok(blocks(body).some(b => b.text === label));
  assert.ok(blocks(body).some(b => b.text === paper + ' p8-r2 box=[5.0, 5.0, 41.0, 14.0]'));
  const xml = blocks(body).find(b => b.text?.includes('<quick_ask_context>') && b.text.startsWith('<quick_ask_context>')).text;
  assert.ok(xml.includes('<context_selection path="papers/a&amp;b.pdf" page="8" images="p8-r2 p8-r1">\n'
    + '<before>\n\n</before>\n<text>\nword\n</text>\n<after>\n afterward\n</after>\n</context_selection>'));
  assert.doesNotMatch(xml, /box=/);
  const log = await f.log();
  assert.ok(log.records.find(r => r.kind === 'history/input').payload.pdfs[1].pages[0].images[0].referenceOnly);
  assert.deepEqual(log.records.find(r => r.kind === 'context/selection-added').payload, selection);
  assert.doesNotMatch(f.raw(), /box=\[|data:image|see image|image attached/);
  const checkpoint = f.raw();
  const next = await f.ask();
  f.files.set(f.store.adapterPathFor(f.id), checkpoint);
  await f.open();
  assert.equal(JSON.stringify(await f.ask()), JSON.stringify(next));
  const { isWritableSession } = require('../src/quick-ask/sessions');
  for (const fields of [{ before: null }, { after: 1 }, { before: undefined }, { after: 'a'.repeat(81) },
    { images: null }, { images: [] }, { images: [1] }, { images: ['p8-r2', 'p8-r2'] },
    { images: ['p8-r0'] }, { images: ['p8-r3'] }, { images: ['p9-r2'] },
    { spans: [{ ...selection.spans[0], end: 3 }] }, { spans: [{ ...selection.spans[0], end: 2.5 }] }]) {
    const copy = structuredClone(log);
    Object.assign(copy.records.find(r => r.kind === 'turn/started').payload.additions[0], fields);
    assert.equal(isWritableSession(copy), false);
  }
});

test('PDF tools disclose open failures only for authorized PDF paths', async t => {
  t.mock.method(console, 'error', () => {});
  const errors = [
    ['missing', 'The PDF file could not be found.'],
    ['password', 'The PDF could not be opened: it is password-protected.'],
    ['damaged', 'The PDF could not be opened: it is damaged.'],
    ['not-pdf', 'The PDF could not be opened: it is not a valid PDF.'],
  ];
  for (const { name, input } of [readPages(1), regionCall('p8-r1'), searchPdf('q')]) {
    let problem, opens = 0;
    const files = { async open() {
      opens++;
      if (!problem) throw Error('private location');
      return { error: problem };
    } };
    const tools = createPdfTools({ files, includeImages: true, allowlist: ['file.md', input.path] });
    const run = (path, granted = true, region = { box: [5, 10, 25, 30] }) => tools.execute({ name, arguments: { ...input, path } },
      { pdfAvailable: () => granted, pdfRegion: () => region }, () => true);
    for (const path of ['file.md', 'unknown.pdf', input.path]) {
      assert.deepEqual(await run(path, path !== input.path), { ok: false, output: unavailable });
    }
    assert.equal(opens, 0);
    assert.equal((await run(input.path)).output, name === 'search-pdf' ? 'Searching the PDF failed.' : 'Reading the PDF failed.');
    for (const [reason, message] of errors) {
      problem = reason;
      assert.equal((await run(input.path)).output, message);
      // A deleted PDF no longer has its regions.
      assert.equal((await run(input.path, true, null)).output, message);
    }
    assert.equal(opens, 9);
    await tools.release();
  }
});

test('regions report a lost page and a failed box screenshot, with no wrapped error', async () => {
  const files = { open: async () => ({ totalPages: 10, pageSize: () => ({ width: 50, height: 100 }), release() {} }),
    boxImage: async () => null };
  const tools = createPdfTools({ files, includeImages: true, allowlist: [paper] });
  const run = args => tools.execute({ name: 'read-pdf-region', arguments: { path: paper, ...args } },
    { pdfRegion: () => ({ box }) }, () => true);
  assert.equal((await run({ region: 'p11-r1' })).output, 'Page out of range. This PDF has 10 pages.');
  assert.equal((await run({ page: 8, box: [0, 0, 50, 50] })).output,
    'The screenshot on page 8 failed. Call read-pdf-pages with as "image" for that page.');
  await tools.release();
});

test('old structured PDF tool results use current envelopes and keep labels outside', () => {
  const projection = require('../src/quick-ask/context-projection').createContextProjection();
  projection.beginTurn([], 15);
  const path = 'a"&b.pdf', item = { type: 'function_call_output', call_id: 'read', output: '' };
  for (const content of ['pages', 'region']) {
    const page = { number: 8, kind: 'image', images: [{ part: 'r1' }] };
    projection.bindPdfResult(item, { pdfs: [{ path, totalPages: 10, content, pages: [page] }] });
    const included = content === 'pages' ? ' included_pages="8"' : '';
    assert.equal(projection.items([item])[0].output,
      `<quick_ask_context>\n<context_pdf path="a&quot;&amp;b.pdf" total_pages="10" content="${content}"${included}>\n`
        + '<page number="8">\n<image ref="p8-r1"/>\n</page>\n</context_pdf>\n</quick_ask_context>');
    assert.equal(item.output, '');
  }
});

test('region omission messages keep the reason for old and new history', async () => {
  const { selectImages, isPdfLimitOmission, omissionReason } = require('../src/quick-ask/image-selection');
  const slot = { target: 'slot', reference: 'p126-r1', ref: { storedPath: 'cached.webp', sha256: 'old', size: 1 } };
  for (const [reason, cause] of [['missing', 'could not be found.'], ['changed', 'has changed since it was sent.'],
    ['limit', 'was removed to stay within the request size limit.']]) {
    const image = { path: slot.ref.storedPath, sha256: reason === 'changed' ? 'new' : 'old', size: 1 };
    const { changes } = await selectImages([slot], {
      source: { readForSend: async () => reason === 'missing' ? [] : [image] },
      pendingImages: reason === 'limit' ? Array(100).fill(image) : [],
    });
    const current = `[Image omitted: region p126-r1 ${cause} Call read-pdf-region with this region ID to view it again.]`;
    const old = `[Image omitted: p126-r1 ${cause} Call ${reason === 'limit' ? 'read-pdf-region' : 'read-pdf-pages'} to view it again.]`;
    assert.equal(changes[0].placeholder, current);
    for (const message of [old, current]) {
      assert.equal(omissionReason(message), reason);
      assert.equal(isPdfLimitOmission(message), reason === 'limit');
    }
  }
});

test('the PDF context budget covers the escaped envelope as well as the page text', async () => {
  const f = await bookFixture();
  const path = 'a"&b.pdf';
  const tools = createPdfTools({ files: f.environment.pdfs, allowlist: [path] });
  const read = limit => tools.execute({ name: 'read-pdf-pages', arguments: readPages(1, 1, 'text', path).input },
    {}, (_, tokens = 0) => tokens <= limit);
  const output = '<quick_ask_context>\n<context_pdf path="a&quot;&amp;b.pdf" total_pages="4" content="pages" included_pages="1">\n'
    + '<page number="1">\n' + content + '\n</page>\n</context_pdf>\n</quick_ask_context>';
  assert.equal((await read(estimateText(output) - 1)).status, 'context');
  assert.equal(renderPdfResult((await read(estimateText(output))).pdf), output);
  await tools.release();
});
