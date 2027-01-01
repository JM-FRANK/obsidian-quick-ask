// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { createPdfFiles } = require('../src/quick-ask/pdf-files');
const { createPdfTools } = require('../src/quick-ask/pdf-tools');
const { createImageFiles } = require('../src/quick-ask/image-files');
const { imageHash } = require('../src/quick-ask/images');

const path = 'papers/example.pdf';
const directory = 'plugin/quick-ask/image-cache';
const webp = Buffer.from('RIFF\x0e\0\0\0WEBPVP8 \x01\0\0\0\0\0');
const references = ['References', '[1] Author, A. 2020. ' + 'a '.repeat(350)];
const flash = 'deepseek-flash';

function fixture({ total = 1, lines = {}, outline = null, width = 72, height = 144,
  failure, onRead, onRender, onStore, bytes = Buffer.from('%PDF-1.7') } = {}) {
  const state = { reads: [], outlines: 0, renders: [], draws: [], encodes: [], cleaned: [],
    ticks: [], labels: [], visits: [], canvases: [], released: 0, writes: [], stored: new Map(), liveAtRender: [] };
  const images = createImageFiles({
    directory, files: () => assert.fail('PDF images must go directly to the plugin cache'),
    adapter: {
      exists: async key => state.stored.has(key),
      stat: async key => ({ size: state.stored.get(key).byteLength }),
      readBinary: async key => state.stored.get(key),
      mkdir() {},
      writeBinary(key, data) { state.writes.push(key); state.stored.set(key, data); },
    },
  });
  function createCanvas() {
    const canvas = {
      getContext: () => ({
        canvas,
        measureText: () => ({ actualBoundingBoxAscent: 71, actualBoundingBoxDescent: 1 }),
        setTransform(...args) { this.transform = args; },
        fillRect(...args) { state.ticks.push([this.fillStyle, ...args]); },
        fillText(...args) { state.labels.push([this.transform, this.textAlign, this.font, ...args]); },
        drawImage(source, x, y) { state.draws.push([x || 0, -y, canvas.width, canvas.height]); },
      }),
      toBlob(done, type, quality) {
        state.encodes.push([canvas.width, canvas.height, type, quality]);
        if (failure === 'null') return done(null);
        if (failure === 'png') return done(new Blob([webp], { type: 'image/png' }));
        done(new Blob([failure === 'invalid' ? 'bad bytes' : webp], { type }));
      },
    };
    state.canvases.push(canvas);
    return canvas;
  }
  const document = {
    numPages: total,
    async getOutline() { state.outlines++; return outline; },
    async getPage(number) {
      state.visits.push(number);
      return {
        async getTextContent() {
          state.reads.push(number);
          onRead?.();
          return { items: (lines[number] ?? []).map((str, i, all) => ({ str, hasEOL: i < all.length - 1 })) };
        },
        getViewport({ scale, rotation = 90 }) {
          return { scale, rotation, width: width * scale, height: height * scale, viewBox: [10, 20, 10 + height, 20 + width] };
        },
        render({ canvasContext, viewport, annotationMode, transform }) {
          state.renders.push({ number, viewport, annotationMode, ...(transform && { transform }), width: canvasContext.canvas.width, height: canvasContext.canvas.height });
          state.liveAtRender.push(state.canvases.filter(c => c.width && c.height).length);
          return onRender?.() ?? { cancel() {}, promise: failure === 'render' ? Promise.reject(new Error('render failed')) : Promise.resolve() };
        },
        cleanup() { state.cleaned.push(number); },
      };
    },
  };
  const pdfs = createPdfFiles({
    readBinary: async () => bytes, createCanvas, storeImage: onStore ?? images.storePdfImage,
    loadPdfJs: async () => ({
      AnnotationMode: { DISABLE: 0 },
      getDocument() {
        const promise = failure?.endsWith('Exception') ? Promise.reject({ name: failure }) : Promise.resolve(document);
        return { promise, destroy: async () => { state.released++; } };
      },
    }),
  });
  return { ...pdfs, state };
}

function released(state) {
  assert.equal(state.released, 1);
  assert.deepEqual(state.cleaned, state.visits);
  for (const canvas of state.canvases) assert.deepEqual([canvas.width, canvas.height], [0, 0]);
}

test('short PDF sends every page, replaces references and stores a 150 DPI WebP by content', async t => {
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => ({ ...page, regions: [] }));
  const { prepare, state } = fixture({ total: 2, lines: { 1: references } });
  const result = await prepare(path, { model: 'gpt-6.2-sol' });
  const [text, page] = result.pages;
  assert.deepEqual(result, { path, totalPages: 2, content: 'full', pages: [text, page] });
  assert.deepEqual(text, { number: 1, kind: 'text', text: '[References, page 1: call read-pdf-pages to read them]' });
  const [{ image }] = page.images;
  assert.deepEqual(page, { number: 2, kind: 'image', images: [{ part: null, image }] });
  const sha256 = await imageHash(webp);
  const storedPath = directory + '/' + sha256 + '.webp';
  assert.deepEqual(image, { path: path + '#page=2', storedPath, sha256, size: webp.length,
    mime: 'image/webp', url: 'data:image/webp;base64,' + webp.toString('base64') });
  assert.deepEqual(Buffer.from(state.stored.get(storedPath)), webp);
  assert.equal(state.outlines, 0);
  assert.deepEqual(state.renders, [{ number: 2, annotationMode: 0, width: 150, height: 300,
    viewport: { scale: 150 / 72, rotation: 90, width: 150, height: 300, viewBox: [10, 20, 154, 92] } }]);
  assert.deepEqual(state.encodes, [[154, 304, 'image/webp', 0.8]]);
  released(state);
});

test('long PDF stops at the first excess page, renders nothing and reports absent bookmarks', async () => {
  const { prepare, state } = fixture({ total: 80 });
  assert.deepEqual(await prepare(path), { path, totalPages: 80, content: 'outline', outline: null, pages: [] });
  assert.equal(state.reads.length, 21);
  assert.equal(state.outlines, 1);
  assert.equal(state.renders.length, 0);
  released(state);
});

test('picked pages keep references and only the first attachment reads size and outline', async t => {
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => ({ ...page, regions: [] }));
  for (const firstAttachment of [true, false]) {
    const { prepare, state } = fixture({ total: 80, lines: { 73: references }, outline: [{ title: 'Index', dest: [72] }] });
    const result = await prepare(path, { firstAttachment, pages: [73] });
    assert.deepEqual(result, { path, totalPages: 80, content: 'pages', ...(firstAttachment && { outline: 'Index p.73' }),
      pages: [{ number: 73, kind: 'text', text: references.join('\n') }] });
    assert.equal(state.outlines, Number(firstAttachment));
    assert.equal(state.reads.length, firstAttachment ? 22 : 1);
    assert.equal(state.reads.at(-1), 73);
    assert.equal(state.renders.length, 0);
    released(state);
  }
});

test('picked pages are read and rendered once in document order', async () => {
  const { prepare, state } = fixture({ total: 3 });
  const result = await prepare(path, { model: 'gpt-5', firstAttachment: false, pages: [3, 2, 2] });
  assert.deepEqual(result.pages.map(page => page.number), [2, 3]);
  assert.deepEqual(state.reads, [2, 3]);
  assert.deepEqual(state.renders.map(page => page.number), [2, 3]);
  released(state);
});

test('an out-of-range pick identifies the page before reading or rendering', async () => {
  for (const page of [0, 4]) {
    const { prepare, state } = fixture({ total: 3 });
    assert.deepEqual(await prepare(path, { firstAttachment: false, pages: [2, page] }), { error: 'range', page });
    assert.deepEqual(state.reads, []);
    released(state);
  }
});

test('Flash and other models use one 150 DPI image; large viewports lower the scale', async () => {
  for (const [model, width, height, w, h, margin = 4] of [
    [flash, 72, 144, 150, 300], [flash + '-2026-12-25', 72, 144, 150, 300], ['deepseek-v4-pro', 72, 144, 150, 300],
    ['deepseek-flash-extra', 72, 144, 150, 300], [flash, 72, 1440, 150, 2996],
    ['gpt-6.2-sol', 2160, 1080, 2968, 1484, 32],
  ]) {
    const { prepare, state } = fixture({ width, height });
    const { pages } = await prepare(path, { model, includeImages: true });
    assert.deepEqual(pages[0].images.map(({ part, image }) => [part, image.path]), [[null, path + '#page=1']]);
    assert.deepEqual(state.encodes, [[w + margin, h + margin, 'image/webp', 0.8]]);
    assert.equal(state.renders[0].viewport.scale, Math.min(150 / 72, (3000 - margin) / Math.max(width, height)));
    assert.deepEqual(state.draws, [[margin, -margin, w + margin, h + margin]]);
    assert.ok(margin <= w * 0.03);
    released(state);
  }
});

test('20 image pages fit exactly and release each canvas before rendering the next page', async () => {
  const { prepare, state } = fixture({ total: 20 });
  const result = await prepare(path, { model: flash });
  assert.equal(result.content, 'full');
  assert.equal(result.pages.length, 20);
  assert.deepEqual(state.liveAtRender, Array(20).fill(1));
  assert.equal(state.encodes.length, 20);
  assert.equal(state.writes.length, 1);
  released(state);
});

test('missing files and the three open failures are distinct results', async () => {
  const missing = fixture({ bytes: null });
  assert.deepEqual(await missing.prepare(path), { error: 'missing' });
  assert.equal(missing.state.released, 0);
  for (const [failure, bytes, error] of [
    ['PasswordException', undefined, 'password'], ['InvalidPDFException', undefined, 'damaged'],
    ['InvalidPDFException', Buffer.from('other'), 'not-pdf'],
  ]) {
    const { prepare, state } = fixture({ failure, bytes });
    assert.deepEqual(await prepare(path), { error });
    released(state);
  }
});

test('render and WebP failures identify the page and never store a replacement', async () => {
  for (const failure of ['render', 'png', 'null', 'invalid']) {
    const { prepare, state } = fixture({ total: 3, failure });
    assert.deepEqual(await prepare(path, { firstAttachment: false, pages: [2, 3], model: flash }), { error: 'render', page: 2 });
    assert.deepEqual(state.reads, [2]);
    assert.equal(state.writes.length, 0);
    released(state);
  }
});

test('a scan refused for lack of space is neither rendered nor written', async () => {
  const files = fixture();
  const tools = createPdfTools({ files, model: 'gpt-5', allowlist: [path] });
  const call = { name: 'read-pdf-pages', arguments: { path, from: 1, to: 1, as: 'image' } };
  const result = await tools.execute(call, {}, (_, tokens = 0) => tokens < 200);
  await tools.release();
  assert.equal(result.status, 'context');
  assert.equal(files.state.renders.length, 0);
  assert.equal(files.state.writes.length, 0);
  released(files.state);
});

test('Stop cancels an active render for attachments and tool reads without logging or leaking resources', async t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const tool of [false, true]) {
    const controller = new AbortController();
    const { signal } = controller;
    const task = Promise.withResolvers();
    const cancel = t.mock.fn(() => task.reject(new Error('render cancelled')));
    const files = fixture({ onRender() {
      queueMicrotask(() => { controller.abort(); task.resolve(); });
      return { promise: task.promise, cancel };
    } });
    if (tool) {
      const tools = createPdfTools({ files, model: 'gpt-5', allowlist: [path] });
      const call = { name: 'read-pdf-pages', arguments: { path, from: 1, to: 1, as: 'image' } };
      assert.equal((await tools.execute(call, {}, () => true, signal)).output, 'Cancelled');
      await tools.release();
    } else await assert.rejects(files.prepare(path, { model: 'gpt-5', signal }), { name: 'AbortError' });
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.equal(files.state.encodes.length, 0);
    assert.equal(files.state.writes.length, 0);
    released(files.state);
  }
  assert.equal(log.mock.callCount(), 0);
});

test('completed and failed renders remove the abort listener', async () => {
  for (const failure of [undefined, 'render']) {
    const { signal } = new AbortController();
    await fixture({ failure }).prepare(path, { model: 'gpt-5', signal });
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
});

test('cancellation stops the size pass, selected reads and rendering between pages', async () => {
  for (const stage of ['size', 'picked', 'render']) {
    const controller = new AbortController();
    const { prepare, state } = fixture({ total: 3, [stage === 'render' ? 'onRender' : 'onRead']: () => controller.abort() });
    await assert.rejects(prepare(path, { model: 'gpt-5', firstAttachment: stage !== 'picked', pages: [2, 3], signal: controller.signal }),
      { name: 'AbortError' });
    assert.deepEqual(state.reads, stage === 'size' ? [1] : stage === 'picked' ? [2] : [1, 2, 3]);
    assert.equal(state.renders.length, stage === 'render' ? 1 : 0);
    assert.equal(state.writes.length, 0);
    released(state);
  }
});

test('a text-only question reads text but never renders or stores scans', async () => {
  for (const firstAttachment of [true, false]) {
    const { prepare, state } = fixture({ total: 2, lines: { 1: references } });
    const result = await prepare(path, { firstAttachment, pages: [1, 2], model: 'deepseek-v4-pro' });
    assert.equal(result.pages[0].kind, 'text');
    assert.deepEqual(result.pages[1], { number: 2, kind: 'image', images: [] });
    assert.equal(state.renders.length, 0);
    assert.equal(state.writes.length, 0);
    released(state);
  }
});

const layout = require('../src/quick-ask/pdf-layout');
const body = 'Body text '.repeat(175);
const crop = [12, 24, 48, 96];
function recognized(page, boxes = [crop]) {
  const regions = boxes.map((box, i) => ({ id: 'r' + (i + 1), box, treatment: 'image' }));
  const lines = regions.map(({ id }) => ({ text: '', mark: { type: 'formula', region: id, labels: [] } }));
  return { ...page, regions, lines };
}

test('region crops use display points, a capped 150 DPI canvas and no annotations on Flash', async t => {
  const signal = new AbortController().signal;
  const detect = t.mock.method(layout, 'recognizePdfPage', async (_, page, actual) => {
    assert.equal(actual, signal);
    return recognized(page, [crop, [0, 0, 72, 144]]);
  });
  const { prepare, state } = fixture({ lines: { 1: [body] } });
  const [page] = (await prepare(path, { model: flash, signal })).pages;
  assert.equal(detect.mock.callCount(), 1);
  assert.deepEqual(page.images.map(({ part, image }) => [part, image.path]),
    [['r1', path + '#page=1-r1'], ['r2', path + '#page=1-r2']]);
  assert.deepEqual(page.marks.map(m => m.at), [0, 1]);
  assert.deepEqual(state.encodes, [[75, 150, 'image/webp', 0.8], [150, 300, 'image/webp', 0.8]]);
  assert.deepEqual(state.labels, []);
  assert.deepEqual(state.draws, [[-25, 50, 75, 150], [0, 0, 150, 300]]);
  assert.ok(state.renders.every(r => r.annotationMode === 0));
  assert.deepEqual(state.liveAtRender, [1]);
  released(state);
});

test('whole papers omit regions inside references, selected pages and tool reads keep them', async t => {
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => {
    const result = recognized(page);
    result.originalLines = page.lines.map((line, start) => ({ ...line, start }));
    result.lines[0].start = 1;
    return result;
  });
  const files = fixture({ lines: { 1: references } });
  const full = await files.prepare(path, { model: 'gpt-5' });
  assert.deepEqual(full.pages, [{ number: 1, kind: 'text', text: '[References, page 1: call read-pdf-pages to read them]' }]);
  assert.equal(files.state.encodes.length, 0);
  const picked = await files.prepare(path, { model: 'gpt-5', pages: [1], firstAttachment: false });
  assert.equal(picked.pages[0].images.length, 1);
  const tools = createPdfTools({ files, allowlist: [path], model: 'gpt-5' });
  const result = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, {}, () => true);
  assert.deepEqual(result.pdf.pages, picked.pages);
  await tools.release();
});

test('a dense paragraph costs no automatic image and its ID retrieves the full crop at 150 DPI', async t => {
  const { pdfRegionLines } = require('../src/quick-ask/pdf-regions');
  const { createPdfRegionIndex } = require('../src/quick-ask/pdf-region-index');
  const index = createPdfRegionIndex();
  index.add({ path, pages: [{ number: 1, regions: [{ id: 'r1', box: crop }] }] });
  const files = fixture({ lines: { 1: [body, 'where x i is given.'] } });
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => {
    const items = page.items.map((item, i) => {
      const y = 18 + i * 12;
      Object.assign(item, { transform: [10, 0, 0, 10, 18, 144 - y - 10], width: 36, height: 10 });
      return { text: item.str, box: [18, y, 54, y + 10] };
    });
    const inline = { width: 8, height: 16, step: 9, data: new Float32Array(128).fill(0.1) };
    return pdfRegionLines(page, { items, page: { width: 72, height: 144 } }, { blocks: [], inline }, 10);
  });
  const options = { includeImages: true, pageRegions: index.page };
  const full = await files.prepare(path, options);
  const picked = await files.prepare(path, { ...options, firstAttachment: false, pages: [1] });
  assert.deepEqual(picked.pages[0].size, [72, 144]);
  assert.deepEqual(full.pages, picked.pages);
  const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
  t.after(() => tools.release());
  const question = { pdfPageRegions: index.page, pdfRegion: index.get };
  const read = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, question, () => true);
  assert.deepEqual(read.pdf.pages, full.pages);
  assert.deepEqual(read.pdf.pages[0].marks, [{ type: 'paragraph', region: 'r2', at: read.pdf.pages[0].text.length, labels: [] }]);
  assert.equal(read.pdf.pages[0].images, undefined);
  assert.deepEqual(files.state.renders, []);
  assert.equal(question.imageTurn.regionSlots(), 50);
  index.add(read.pdf);
  tools.beginBatch();
  const result = await tools.execute({ name: 'read-pdf-region', arguments: { path, region: 'p1-r2', page: 1, box: null } }, question, () => true);
  assert.deepEqual(result.pdf.pages[0].regions, [{ id: 'r2', box: [12, 12, 60, 46] }]);
  assert.equal(files.state.renders[0].viewport.scale, 150 / 72);
  assert.equal(question.imageTurn.regionSlots(), 50);
});

test('only failed text pages become images, and total failure includes the first reason', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => {
    if (page.number === 2) return { ...page, regions: [] };
    throw Error('bad layout ' + page.number);
  });
  for (const firstAttachment of [true, false]) {
    const options = { firstAttachment, pages: [1, 2, 3], includeImages: true };
    const mixed = { total: 3, lines: { 1: [body], 2: [body] } };
    const files = fixture(mixed);
    const result = await files.prepare(path, options);
    assert.deepEqual(result.pages.map(p => p.kind), ['image', 'text', 'image']);
    assert.equal(result.pages[0].images[0].image.path, path + '#page=1');
    assert.equal(result.pages[1].text, body);
    assert.deepEqual(await fixture({ ...mixed, total: 2, failure: 'render' }).prepare(path, { ...options, pages: [1, 2] }),
      { error: 'render', page: 1 });
    const broken = fixture({ total: 3, lines: { 1: [body], 3: [body] } });
    assert.deepEqual(await broken.prepare(path, options), { error: 'recognition', reason: 'bad layout 1' });
    assert.equal((await broken.prepare(path, { ...options, includeImages: false })).pages[0].text, body);
    const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
    const read = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, {}, () => true);
    assert.deepEqual(read.pdf.pages, [result.pages[0]]);
    await tools.release();
  }
});

test('failed rendering, encoding or storage blocks attachments and stops tool reads', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => recognized(page, [crop, [12, 100, 48, 120]]));
  for (const failure of ['render', 'null', 'png', 'invalid']) {
    const { prepare, state } = fixture({ failure, lines: { 1: [body] } });
    const before = warn.mock.callCount();
    assert.deepEqual(await prepare(path, { model: 'gpt-5' }), { error: 'screenshot', page: 1 });
    assert.equal(state.renders.length, 1);
    assert.equal(warn.mock.callCount(), before + 1);
    released(state);
  }
  for (const tool of [false, true]) {
    const files = fixture({ total: 2, lines: { 1: [body], 2: [body] }, onStore: async key => {
      if (key.endsWith('1-r2')) throw Error('storage');
      return { path: key, size: 6, storedPath: 'stored.webp' };
    } });
    const before = warn.mock.callCount();
    const tools = createPdfTools({ files, allowlist: [path], model: 'gpt-5' });
    const result = tool ? await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 2 } },
      {}, () => true) : await files.prepare(path, { model: 'gpt-5' });
    if (tool) {
      assert.deepEqual(result, { ok: false, path, output: 'The screenshot of a formula or table on page 1 failed. '
        + 'Pages 1-2 were not read. Call read-pdf-pages again with as "image" for page 1, or continue from page 2.' });
      assert.deepEqual(files.state.reads, [1]);
      const retry = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 2, to: 2 } }, {}, () => true);
      assert.equal(retry.pdf.pages[0].images.length, 2);
    } else assert.deepEqual(result, { error: 'screenshot', page: 1 });
    await tools.release();
    assert.equal(warn.mock.callCount(), before + 1);
    released(files.state);
  }
});

test('garbling counts code points other than whitespace, only above ten percent and only for vision', async t => {
  const exact = ('�' + 'a'.repeat(9)).repeat(410);
  const bad = ('�' + '😀'.repeat(8) + '    ').repeat(150);
  const detect = t.mock.method(layout, 'recognizePdfPage', async (_, page) => ({ ...page, regions: [] }));
  const files = fixture({ total: 2, lines: { 1: [exact], 2: [bad] } });
  for (const includeImages of [true, false]) {
    const { pages } = await files.prepare(path, { includeImages });
    assert.equal(pages[0].text, exact);
    assert.equal(pages[1].kind, includeImages ? 'image' : 'text');
    const tools = createPdfTools({ files, allowlist: [path], includeImages });
    const result = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 2 } }, {}, () => true);
    await tools.release();
    assert.deepEqual(result.pdf.pages, pages);
    if (!includeImages) assert.equal(pages[1].text, bad);
  }
  assert.deepEqual(detect.mock.calls.map(call => call.arguments[1].number), [1, 1]);
});

test('Stop runs between recognized pages and propagates without a warning', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const controller = new AbortController();
  const detect = t.mock.method(layout, 'recognizePdfPage', async (_, page, signal) => {
    assert.equal(signal, controller.signal);
    setTimeout(() => controller.abort(), 0);
    return recognized(page);
  });
  const files = fixture({ total: 2, lines: { 1: [body], 2: [body] } });
  await assert.rejects(files.prepare(path, { model: 'gpt-5', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(detect.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(files.state.renders.length, 0);
  released(files.state);
});

test('Stop during a screenshot cancels the render, frees its canvas and never falls back', async t => {
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => recognized(page));
  const warn = t.mock.method(console, 'warn', () => {});
  for (const tool of [false, true]) {
    const controller = new AbortController();
    const task = Promise.withResolvers();
    const cancel = t.mock.fn(() => task.reject(new Error('cancelled')));
    const files = fixture({ lines: { 1: [body] }, onRender() {
      queueMicrotask(() => controller.abort());
      return { promise: task.promise, cancel };
    } });
    const { signal } = controller;
    if (tool) {
      const tools = createPdfTools({ files, allowlist: [path], model: 'gpt-5' });
      const result = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, {}, () => true, signal);
      assert.equal(result.output, 'Cancelled');
      await tools.release();
    } else await assert.rejects(files.prepare(path, { model: 'gpt-5', signal }), { name: 'AbortError' });
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.equal(files.state.writes.length, 0);
    released(files.state);
  }
  assert.equal(warn.mock.callCount(), 0);
});

test('garbled pages cost 2500 tokens in the model-independent full document decision', async () => {
  const lines = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [i + 1, ['� '.repeat(350)]]));
  const files = fixture({ total: 21, lines });
  assert.equal((await files.prepare(path, { includeImages: true })).content, 'outline');
  assert.equal(files.state.renders.length, 0);
  const plain = await files.prepare(path, { includeImages: false, pages: [1] });
  assert.equal(plain.content, 'pages');
  assert.equal(plain.pages[0].kind, 'text');
  assert.ok(plain.pages[0].text.includes('�'));
});

test('hidden garbled text cannot turn a scan into text for a text-only model', async () => {
  const files = fixture({ lines: { 1: ['����'] } });
  const hidden = [{ number: 1, kind: 'image', images: [] }];
  assert.deepEqual((await files.prepare(path, { includeImages: false })).pages, hidden);
  const tools = createPdfTools({ files, allowlist: [path], includeImages: false });
  const result = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, {}, () => true);
  assert.deepEqual(result.pdf.pages, hidden);
  await tools.release();
  assert.equal(files.state.renders.length, 0);
});

test('one large page is downscaled once before cropping, even on a tool read', async t => {
  t.mock.method(layout, 'recognizePdfPage', async (_, page) =>
    recognized(page, [[0, 0, 2160, 1080], [72, 72, 144, 144]]));
  const files = fixture({ width: 2160, height: 1080, lines: { 1: [body] } });
  const tools = createPdfTools({ files, allowlist: [path], model: flash });
  const result = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, {}, () => true);
  await tools.release();
  assert.equal(result.pdf.pages[0].images.length, 2);
  assert.equal(files.state.renders.length, 1);
  assert.equal(files.state.renders[0].width, 3000);
  assert.deepEqual(files.state.encodes, [[3000, 1500, 'image/webp', 0.8], [100, 100, 'image/webp', 0.8]]);
  released(files.state);
});

test('preparation stops at fifty crops per PDF, keeping every remaining mark', async t => {
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => recognized(page, Array(35).fill(crop)));
  const files = fixture({ total: 3, lines: { 1: [body], 2: [body], 3: [body] } });
  const result = await files.prepare(path, { model: 'gpt-5' });
  assert.deepEqual(result.pages.map(p => p.images?.length), [35, 15, undefined]);
  assert.ok(result.pages.every(p => p.marks.length === 35));
  assert.equal(files.state.renders.length, 2);
  assert.equal(files.state.encodes.length, 50);
  released(files.state);
});

test('selected regions use the same 150 DPI crop storage as text pages', async t => {
  const { pdfRegionLines } = require('../src/quick-ask/pdf-regions');
  const files = fixture({ lines: { 1: [body] } });
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    Object.assign(page.items[0], { transform: [10, 0, 0, 10, 20, 100], width: 10, height: 10 });
    const data = { input: { items: [{ text: body, box: [20, 20, 30, 30], size: 10, baseline: [20, 28] }],
      page: { width: 72, height: 144 } }, em: 10, detection: { blocks: [], regions: [], masks: [],
        inline: { width: 10, height: 15, step: 10, data: new Float32Array(150).fill(1) } } };
    const selection = {};
    const result = pdfRegionLines(page, data.input, data.detection, data.em, selection);
    select(result, selection);
    return result;
  });
  const selections = [{ path, page: 1, text: body, spans: [{ page: 1, count: 1, first: 0, last: 0 }] }];
  const result = await files.prepare(path, { selections, includeImages: true, firstAttachment: false });
  assert.equal(result.pdfs[0].content, 'region');
  assert.equal(result.pdfs[0].pages[0].images[0].image.path, path + '#page=1-r1');
  assert.deepEqual(result.pdfs[0].pages[0].regions, [{ id: 'r1', box: [14, 14, 36, 36] }]);
  assert.deepEqual(files.state.encodes, [[46, 46, 'image/webp', 0.8]]);
  released(files.state);
});

test('a staged whole PDF and its selection share recognition without retaining a heat map', async t => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  const { pdfRegionLines } = require('../src/quick-ask/pdf-regions');
  const files = fixture({ lines: { 1: [body] } });
  const attachments = createPdfAttachments({ prepare: files.prepare, exists: () => true, onChange() {} });
  const detector = t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    Object.assign(page.items[0], { transform: [10, 0, 0, 10, 20, 100], width: 10, height: 10 });
    const input = { page: { width: 72, height: 144 }, items: [
      { text: body, box: [20, 20, 30, 30], size: 10, baseline: [20, 28] },
    ] };
    const selection = {};
    const result = pdfRegionLines(page, input, { blocks: [],
      inline: { width: 10, height: 15, step: 10, data: new Float32Array(150).fill(1) } }, 10, selection);
    select?.(result, selection);
    return result;
  });
  const selections = [{ path, page: 1, text: 'Body', spans: [{ page: 1, count: 1, first: 0, last: 0 }] }];
  const rows = [{ path, pages: '' }];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => null };
  attachments.stageSelections('s', rows, selections, options);
  const result = await attachments.prepareForSend('s', rows, options);
  assert.deepEqual(result.pdfs.map(pdf => pdf.content), ['full', 'region']);
  assert.equal(result.pdfs[0].pages[0].text, body);
  assert.equal(detector.mock.callCount(), 1);
  assert.deepEqual(files.state.reads, [1]);
  assert.equal(files.state.released, 1);
  assert.doesNotMatch(JSON.stringify(result.pdfs), /inline|owners/);
  attachments.clear();
});

test('stopping shared recognition discards the unfinished selection and the resend includes its crop', async t => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  const files = fixture({ lines: { 1: [body] } });
  const attachments = createPdfAttachments({ prepare: files.prepare, exists: () => true, onChange() {} });
  const started = Promise.withResolvers();
  let attempt = 0;
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    if (++attempt === 1) {
      started.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    }
    const result = recognized(page);
    select?.(result, { input: { page: { width: 72, height: 144 }, items: [{}] }, formulas: [], runs: [0], owners: result.regions });
    return result;
  });
  const selections = [{ path, page: 1, text: 'Body', spans: [{ page: 1, count: 1, first: 0, last: 0 }] }];
  const rows = [{ path, pages: '' }];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => null };
  const controller = new AbortController();
  attachments.stageSelections('s', rows, selections, options);
  const first = attachments.prepareForSend('s', rows, { ...options, signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  attachments.stageSelections('s', rows, selections, options);
  const second = await attachments.prepareForSend('s', rows, options);
  assert.deepEqual(second.pdfs.map(p => p.content), ['full', 'region']);
  assert.equal(second.pdfs[1].pages[0].images[0].part, 'r1');
  assert.equal(attempt, 2);
  attachments.clear();
});

test('a reserved ID and an omitted reference do not give the same label to different crops', async t => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  const files = fixture({ lines: { 1: [body, ...references] } });
  const attachments = createPdfAttachments({ prepare: files.prepare, exists: () => true, onChange() {} });
  const second = [12, 100, 48, 120];
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    const result = recognized(page, [crop, second]);
    result.originalLines = page.lines.map((line, start) => ({ ...line, start }));
    result.lines[0].start = 0;
    result.lines[1].start = 2;
    select?.(result, { input: { page: { width: 72, height: 144 }, items: [{}, {}, {}] }, formulas: [], runs: [0, 1, 2], owners: [result.regions[0], null, result.regions[1]] });
    return result;
  });
  const selections = [{ path, page: 1, text: references[1], spans: [{ page: 1, count: 3, first: 2, last: 2 }] }];
  const rows = [{ path, pages: '' }];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => null,
    pageRegions: () => new Map([['r1', { box: [0, 0, 1, 1] }]]) };
  attachments.stageSelections('s', rows, selections, options);
  const { pdfs } = await attachments.prepareForSend('s', rows, options);
  assert.deepEqual(pdfs.map(p => p.pages[0].regions), [[{ id: 'r3', box: crop, treatment: 'image' }], [{ id: 'r2', box: second }]]);
  assert.equal(pdfs[0].pages[0].marks[0].region, 'r3');
  assert.deepEqual(pdfs.map(p => p.pages[0].images[0].part), ['r3', 'r2']);
  attachments.clear();
});

test('a selection from an updated file cannot replace a prepared page region', async t => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  const files = fixture({ lines: { 1: [body] } });
  const attachments = createPdfAttachments({ prepare: files.prepare, exists: () => true, onChange() {} });
  const replacement = [12, 100, 48, 120];
  let box = crop;
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    const result = recognized(page, [box]);
    select?.(result, { input: { page: { width: 72, height: 144 }, items: [{}] }, formulas: [], runs: [0], owners: result.regions });
    return result;
  });
  const rows = [{ path, pages: '' }];
  const selections = [];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => null };
  await attachments.prepareForSend('s', rows, options);
  box = replacement;
  selections.push({ path, page: 1, text: 'Body', spans: [{ page: 1, count: 1, first: 0, last: 0 }] });
  attachments.stageSelections('s', rows, selections, options);
  const { pdfs } = await attachments.prepareForSend('s', rows, options);
  assert.deepEqual(files.state.reads, [1, 1]);
  const [whole, selected] = pdfs.map(pdf => pdf.pages[0]);
  assert.equal(whole.marks[0].region, 'r1');
  assert.deepEqual(whole.regions, [{ id: 'r1', box: crop, treatment: 'image' }]);
  assert.deepEqual(selected.regions, [{ id: 'r2', box: replacement }]);
  assert.equal(selected.images[0].part, 'r2');
  assert.equal(selected.images[0].image.path, path + '#page=1-r2');
  attachments.clear();
});

test('whole attachments and tool images have the same external ruler, including endpoints on short axes', async () => {
  for (const [width, height] of [[612, 792], [180, 216], [1600, 240], [200, 2000]]) {
    const files = fixture({ width, height });
    const { state } = files;
    await files.prepare(path, { includeImages: true });
    const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
    const result = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1, as: 'image' } }, {}, () => true);
    await tools.release();
    assert.equal(result.pdf.pages[0].images.length, 1);
    const [{ width: w, height: h }] = state.renders;
    const [[margin, y, outW, outH]] = state.draws;
    assert.deepEqual([y, outW, outH], [-margin, w + margin, h + margin]);
    assert.ok(margin > 0 && margin <= w * 0.03 && Math.max(outW, outH) <= 3000);
    assert.deepEqual(state.ticks[0], ['white', 0, 0, outW, outH]);
    assert.equal(state.ticks.length, 86);
    assert.deepEqual(state.ticks.slice(43), state.ticks.slice(0, 43));
    assert.equal(state.labels.length, 44);
    assert.deepEqual(state.labels.slice(22), state.labels.slice(0, 22));
    for (const [axis, length] of [w, h].entries()) {
      const long = state.ticks[1][4];
      for (let i = 0; i <= 20; i++) {
        const [, x, y, thickness, size] = state.ticks[1 + axis * 21 + i];
        assert.ok(Math.abs(x - length * i / 20) <= thickness);
        assert.equal(size, i % 2 ? long / 2 : long);
        assert.equal(y + size, margin);
        if (i % 2) continue;
        const [transform, align, font, label, at, baseline, max] = state.labels[axis * 11 + i / 2];
        assert.deepEqual(transform, axis ? [0, -1, 1, 0, 0, outH] : [1, 0, 0, 1, margin, 0]);
        assert.equal(label, String(axis ? 100 - i * 5 : i * 5));
        assert.equal(align, !i ? 'left' : i === 20 ? 'right' : 'center');
        const sizePx = parseFloat(font.split(' ')[1]);
        assert.ok(sizePx >= 8 && sizePx * 0.71 <= baseline + 1e-8 && baseline + sizePx * 0.01 <= margin - long + 1e-8);
        const start = at - (i === 20 ? max : i ? max / 2 : 0);
        assert.ok(start > 0 && start + max < length);
        assert.ok(start >= length * (i - 1.3) / 20 && start + max <= length * (i + 1.3) / 20);
      }
    }
  }
});

test('percent boxes draw directly at 200 DPI, excluding the ruler, and pay for their capped raster before drawing', async () => {
  const files = fixture({ width: 1440, height: 720 });
  const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
  const costs = [];
  const call = box => ({ name: 'read-pdf-region', arguments: { path, region: null, page: 1, box } });
  const small = call([10, 20, 15, 40]);
  const question = {};
  const refused = await tools.execute(small, question, (_, tokens = 0) => tokens < 100);
  assert.equal(refused.status, 'context');
  assert.equal(files.state.renders.length, 0);
  const fits = (_, tokens) => { if (tokens) costs.push(tokens); return true; };
  const result = await tools.execute(small, question, fits);
  assert.deepEqual(result.pdf.pages[0].regions, [{ id: 'r1', box: [144, 144, 216, 288] }]);
  const { estimateText } = require('../src/quick-ask/tokens');
  const { renderPdfResult } = require('../src/quick-ask/prompt-renderer');
  assert.deepEqual(costs, [estimateText(renderPdfResult(result.pdf)) + 7 * 13 * 1.2]);
  assert.equal(result.region.region, 'p1-r1');
  assert.equal(result.pdf.pages[0].images[0].image.path, path + '#page=1-r1');
  const other = await tools.execute(call([0, 0, 100, 100]), question, fits);
  assert.equal(other.region.region, 'p1-r2');
  assert.equal(costs[1], costs[0] + 2500 + estimateText(renderPdfResult(other.pdf)));
  const { state } = files;
  assert.deepEqual(state.renders.map(r => [r.width, r.height, r.viewport.scale, r.annotationMode]),
    [[200, 400, 200 / 72, 0], [3000, 1500, 3000 / 1440, 0]]);
  assert.deepEqual(state.renders[0].transform, [1, 0, 0, 1, -400, -400]);
  assert.deepEqual(state.labels, []);
  assert.deepEqual(state.reads, []);
  assert.deepEqual(state.draws, []);
  assert.deepEqual(state.encodes, [[200, 400, 'image/webp', 0.8], [3000, 1500, 'image/webp', 0.8]]);
  await tools.release();
  released(state);
});

test('read-pdf-region requires one form and checks page and box before rendering', async () => {
  const { PDF_TOOLS } = require('../src/quick-ask/pdf-tools');
  const tool = PDF_TOOLS.find(t => t.name === 'read-pdf-region');
  assert.equal(tool.strict, true);
  const { required, properties, additionalProperties } = tool.parameters;
  assert.deepEqual(required, ['path', 'region', 'page', 'box']);
  assert.equal(additionalProperties, false);
  assert.ok(required.every(key => properties[key].type.includes('null')));
  assert.equal(properties.box.items.type, 'number');
  const files = fixture();
  const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
  const box = [0, 0, 100, 100];
  async function error(args) {
    const result = await tools.execute({ name: 'read-pdf-region', arguments: { path, ...args } }, {}, () => true);
    assert.equal(result.ok, false);
    return result.output;
  }
  for (const args of [{ region: null, page: null, box: null }, { box }, { page: 1 }, { region: 'p1-r1', box },
    { page: 2, region: 'p1-r1' }, { page: 1, region: 'r1' }, { region: 'p1-r1', page: 1, box }]) {
    assert.equal(await error(args), 'Give either a region ID, or a page and a box.');
  }
  // The page of the ID adds nothing. Only the ID is unknown here.
  assert.equal(await error({ page: 1, region: 'p1-r1', box: null }), await error({ region: 'p1-r1' }));
  for (const page of [-1, 0, 1.2, 2, '1']) assert.equal(await error({ page, box }), 'Page out of range. This PDF has 1 page.');
  for (const bad of ['bad', [], [0, 0, 1], [0, 0, 1, 2, 3], [0, 0, 0, 1], [0, 1, 1, 1], [1, 0, 0, 1],
    [0, 2, 1, 1], [-1, 0, 1, 1], [0, 0, 1, 101], ['0', 0, 1, 1], [0, 0, NaN, 1], [0, 0, 0.00001, 1]]) {
    assert.equal(await error({ page: 1, box: bad }), 'Give a nonempty box within 0 to 100, ordered left, top, right, bottom.');
  }
  assert.equal(await error({ path: 'other.pdf', page: 1, box }), 'PDF unavailable or not authorized in this session.');
  assert.deepEqual(files.state.renders, []);
  await tools.release();
});

test('an ID assigned by a box returns to the standard 150 DPI crop', async () => {
  const files = fixture();
  const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
  const question = {};
  const run = args => tools.execute({ name: 'read-pdf-region', arguments: { path, ...args } }, question, () => true);
  const first = await run({ page: 1, box: [0, 0, 50, 50], region: null });
  const [region] = first.pdf.pages[0].regions;
  question.pdfRegion = () => region;
  tools.beginBatch();
  const second = await run({ page: null, box: null, region: first.region.region });
  assert.deepEqual(second.pdf.pages[0].regions, [region]);
  assert.deepEqual(files.state.encodes, [[100, 200, 'image/webp', 0.8], [75, 150, 'image/webp', 0.8]]);
  assert.equal(files.state.labels.length, 0);
  await tools.release();
});

test('a waiting selection takes its final image labels from history at send time', async () => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  const known = new Map();
  const selections = [{ path, text: 'x', spans: [{ page: 1, first: 0, last: 0, count: 1 }] }];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => ({}), pageRegions: () => known };
  const rows = [{ path, attached: {} }];
  const boxes = [[10, 10, 20, 20], [30, 30, 40, 40]];
  const pdfs = boxes.map((box, index) => {
    const id = 'r' + (index + 1);
    return { path, content: 'region', totalPages: 1, pages: [{ number: 1, kind: 'image', regions: [{ id, box }],
      images: [{ part: id, image: { path: path + '#page=1-' + id, storedPath: id + '.webp' } }] }] };
  });
  const ready = Promise.withResolvers();
  const jobs = createPdfAttachments({ exists: () => true, onChange: ready.resolve,
    prepare: async () => ({ states: ['attached'], pdfs, bySelection: new Map([[selections[0], pdfs]]) }) });
  jobs.stageSelections('s', rows, selections, options);
  await ready.promise;
  known.set('r1', { box: [0, 0, 1, 1] });
  known.set('r3', { box: boxes[1] });
  const result = await jobs.prepareForSend('s', rows, options);
  const pages = result.pdfs.map(pdf => pdf.pages[0]);
  assert.deepEqual(result.selectionImages.get(selections[0]), ['p1-r2', 'p1-r3']);
  assert.deepEqual(pages.map(p => p.regions[0].id), ['r2', 'r3']);
  assert.deepEqual(pages.map(p => p.images[0].part), ['r2', 'r3']);
  assert.deepEqual(pages.map(p => p.images[0].image.path), [path + '#page=1-r2', path + '#page=1-r3']);
  assert.deepEqual(pages.map(p => p.images[0].image.storedPath), ['r1.webp', 'r2.webp']);
  assert.equal(pdfs[0].pages[0].images[0].part, 'r1');
  jobs.clear();
});

test('a tool box accepted after the whole page and selection were staged keeps its ID', async () => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  const region = { id: 'r1', box: crop };
  const images = [{ part: 'r1', image: { path: path + '#page=1-r1' } }];
  const whole = { path, totalPages: 1, content: 'full', pages: [{ number: 1, kind: 'text', text: '',
    regions: [region], marks: [{ at: 0, region: 'r1', type: 'formula', labels: [] }], images }] };
  const selected = { path, totalPages: 1, content: 'region', pages: [{ number: 1, kind: 'image', regions: [region], images }] };
  const ready = Promise.withResolvers();
  const known = new Map();
  const selections = [{ path, text: 'x', spans: [{ page: 1, first: 0, last: 0, count: 1 }] }];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => null, pageRegions: () => known };
  const rows = [{ path, pages: '' }];
  const jobs = createPdfAttachments({ exists: () => true, onChange() {}, async prepare(path, options) {
    if (!options.selections) return whole;
    ready.resolve();
    return { states: ['attached'], pdfs: [selected], bySelection: new Map([[selections[0], [selected]]]) };
  } });
  jobs.stageSelections('s', rows, selections, options);
  await ready.promise;
  known.set('r1', { box: [0, 0, 1, 1] });
  const result = await jobs.prepareForSend('s', rows, options);
  assert.deepEqual(result.selectionImages.get(selections[0]), ['p1-r2']);
  assert.equal(result.pdfs[0].pages[0].marks[0].region, 'r2');
  for (const { pages: [page] } of result.pdfs) {
    assert.deepEqual(page.regions, [{ id: 'r2', box: crop }]);
    assert.equal(page.images[0].part, 'r2');
    assert.equal(page.images[0].image.path, path + '#page=1-r2');
  }
  jobs.clear();
});

test('a failed selection on the same PDF never causes the successful one to be read again', async t => {
  const { createPdfAttachments } = require('../src/quick-ask/pdf-attachments');
  t.mock.method(console, 'warn', () => {});
  const files = fixture({ total: 2, lines: { 1: [body], 2: [body] } });
  let fail = true;
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    if (page.number === 2 && fail) throw Error('broken layout');
    const result = recognized(page);
    select(result, { input: { page: { width: 72, height: 144 }, items: [{}] }, formulas: [], runs: [0], owners: result.regions });
    return result;
  });
  const selections = [1, 2].map(page => ({ path, page, text: body, spans: [{ page, count: 1, first: 0, last: 0 }] }));
  const rows = [{ path, attached: { long: false }, pages: '' }];
  const options = { includeImages: true, selections: () => selections, attachedAt: () => rows[0].attached };
  const jobs = createPdfAttachments({ prepare: files.prepare, exists: () => true, onChange() {} });
  const stage = () => jobs.stageSelections('s', rows, selections, options);
  stage();
  const first = await jobs.prepareForSend('s', rows, options);
  assert.equal(first.failure.selection.page, 2);
  const states = stage();
  assert.equal(states.get(selections[0]), 'attached');
  assert.equal(states.get(selections[1]).error, 'unrecognized');
  assert.equal(jobs.reading(), false);
  assert.deepEqual(files.state.reads, [1, 2]);
  assert.equal(jobs.heldImages().length, 1);
  fail = false;
  const result = await jobs.prepareForSend('s', rows, { ...options, retry: true });
  assert.deepEqual(files.state.reads, [1, 2, 2]);
  assert.deepEqual(files.state.renders.map(r => r.number), [1, 2]);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].images[0].image.path), [path + '#page=1-r1', path + '#page=2-r1']);
  jobs.clear();
});

test('reading a region and its page in one batch keeps a suppressed table label', async t => {
  const { createPdfRegionIndex } = require('../src/quick-ask/pdf-region-index');
  const index = createPdfRegionIndex();
  const regions = [{ id: 'r1', box: crop }];
  index.add({ path, pages: [{ number: 1, regions, marks: [{ region: 'r1', type: 'table', labels: [] }] }] });
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => {
    const result = recognized(page);
    result.lines[0].mark = { type: 'table', region: 'r1', labels: ['11'] };
    return result;
  });
  const files = fixture({ lines: { 1: [body] } });
  const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
  t.after(() => tools.release());
  const question = { pdfPageRegions: index.page, pdfRegion: index.get };
  tools.beginBatch();
  const [image, read] = await Promise.all([
    tools.execute({ name: 'read-pdf-region', arguments: { path, region: 'p1-r1' } }, question, () => true),
    tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } }, question, () => true),
  ]);
  assert.deepEqual(read.pdf.pages[0].marks[0].labels, []);
  index.add(image.pdf);
  index.add(read.pdf);
  assert.deepEqual(index.get(path, 1, 'r1'), { type: 'table', labels: [], box: crop });
  const box = [1, 2, 3, 4];
  index.add({ path, pages: [{ number: 1, regions: [{ id: 'r1', box }] }] });
  assert.deepEqual(index.get(path, 1, 'r1'), { box });
});

test('a prepared layout and a tool read agree even before the new boxes enter history', async t => {
  const boxes = [crop, [12, 100, 48, 120]];
  t.mock.method(layout, 'recognizePdfPage', async (_, page) => recognized(page, boxes));
  const files = fixture({ lines: { 1: [body] } });
  const pageRegions = () => new Map([['r1', { box: [1, 2, 3, 4] }]]);
  const prepared = await files.prepare(path, { includeImages: true, pageRegions });
  const tools = createPdfTools({ files, allowlist: [path], includeImages: true });
  const read = await tools.execute({ name: 'read-pdf-pages', arguments: { path, from: 1, to: 1 } },
    { pdfPageRegions: pageRegions }, () => true);
  await tools.release();
  assert.deepEqual(prepared.pages[0].regions, read.pdf.pages[0].regions);
  assert.deepEqual(prepared.pages[0].images.map(i => i.part), ['r2', 'r3']);
});
