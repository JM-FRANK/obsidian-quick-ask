// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { createPdfFiles, findPdfCut } = require('../src/quick-ask/pdf-files');
const { createPdfTools } = require('../src/quick-ask/pdf-tools');
const { createImageFiles } = require('../src/quick-ask/image-files');
const { imageHash } = require('../src/quick-ask/images');

const path = 'papers/example.pdf';
const directory = 'plugin/quick-ask/image-cache';
const webp = Buffer.from('RIFF\x0e\0\0\0WEBPVP8 \x01\0\0\0\0\0');
const references = ['References', '[1] Author, A. 2020. ' + 'a '.repeat(350)];
const flash = 'deepseek-flash';

function pixels(width, height, bands) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let row = 0; row < height; row++) {
    if (bands.some(([from, to]) => row >= from && row < to)) continue;
    const offset = 4 * (row * width + row % width);
    data.fill(199, offset, offset + 3);
  }
  return { data, width, height };
}

test('a single dark pixel blocks a row, even when the ink is skewed', () => {
  assert.equal(findPdfCut(pixels(1, 100, [])), null);
  assert.equal(findPdfCut(pixels(7, 100, [])), null);
  assert.equal(findPdfCut(pixels(7, 100, [[0, 100]])), 50);
  const gray = pixels(7, 100, []);
  gray.data.fill(200, 4 * 7 * 48, 4 * 7 * 49);
  assert.equal(findPdfCut(gray), 48);
});

test('search the inner band first, then widen, ranking by capped width and center distance', () => {
  const cut = (...bands) => findPdfCut(pixels(3, 100, bands));
  assert.equal(cut([47, 54]), 50);
  assert.equal(cut([30, 39], [52, 54]), 53);
  assert.equal(cut([33, 39]), 36);
  assert.equal(cut([40, 46], [49, 53]), 43);
  assert.equal(cut([40, 44], [50, 54]), 52);
  assert.equal(cut([22, 30], [70, 80]), null);
  assert.equal(findPdfCut(pixels(2, 300, [[120, 143], [149, 166]])), 157);
});

function fixture({ total = 1, lines = {}, outline = null, width = 72, height = 144,
  bands = [], failure, onRead, onRender, bytes = Buffer.from('%PDF-1.7') } = {}) {
  const state = { reads: [], outlines: 0, renders: [], draws: [], encodes: [], cleaned: [],
    canvases: [], released: 0, writes: [], stored: new Map(), liveAtRender: [] };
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
        getImageData: (x, y, w, h) => pixels(w, h, bands),
        drawImage(source, x, y) { state.draws.push([x, -y, canvas.width, canvas.height]); },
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
      return {
        async getTextContent() {
          state.reads.push(number);
          onRead?.();
          return { items: (lines[number] ?? []).map((str, i, all) => ({ str, hasEOL: i < all.length - 1 })) };
        },
        getViewport({ scale, rotation = 90 }) {
          return { scale, rotation, width: width * scale, height: height * scale, viewBox: [10, 20, 10 + height, 20 + width] };
        },
        render({ canvasContext, viewport, annotationMode }) {
          state.renders.push({ number, viewport, annotationMode, width: canvasContext.canvas.width, height: canvasContext.canvas.height });
          state.liveAtRender.push(state.canvases.filter(c => c.width && c.height).length);
          return onRender?.() ?? { cancel() {}, promise: failure === 'render' ? Promise.reject(new Error('render failed')) : Promise.resolve() };
        },
        cleanup() { state.cleaned.push(number); },
      };
    },
  };
  const pdfs = createPdfFiles({
    readBinary: async () => bytes, createCanvas, storeImage: images.storePdfImage,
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
  assert.equal(state.cleaned.length, state.reads.length + state.renders.length);
  for (const canvas of state.canvases) assert.deepEqual([canvas.width, canvas.height], [0, 0]);
}

test('short PDF sends every page, replaces references and stores a 150 DPI WebP by content', async () => {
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
  assert.deepEqual(state.encodes, [[150, 300, 'image/webp', 0.8]]);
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

test('picked pages keep references and only the first attachment reads size and outline', async () => {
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

test('Flash splits 200 DPI pages at the band with no overlap, including dated model IDs', async () => {
  for (const model of [flash, flash + '-2026-12-25']) {
    const { prepare, state } = fixture({ bands: [[180, 190]] });
    const result = await prepare(path, { firstAttachment: false, pages: [1], model });
    assert.deepEqual(state.draws, [[0, 0, 200, 185], [0, 185, 200, 215]]);
    assert.deepEqual(state.encodes, [[200, 185, 'image/webp', 0.8], [200, 215, 'image/webp', 0.8]]);
    assert.deepEqual(result.pages[0].images.map(({ part, image }) => [part, image.path]),
      [['top', path + '#page=1-top'], ['bottom', path + '#page=1-bottom']]);
    assert.equal(state.writes.length, 1);
    released(state);
  }
});

test('Flash keeps 200 DPI without a gap, other models use 150; large viewports lower the scale', async () => {
  for (const [model, width, height, w, h] of [
    [flash, 72, 144, 200, 400], ['deepseek-v4-pro', 72, 144, 150, 300],
    ['deepseek-flash-extra', 72, 144, 150, 300], [flash, 72, 1440, 150, 3000],
    ['gpt-6.2-sol', 2160, 1080, 3000, 1500],
  ]) {
    const { prepare, state } = fixture({ width, height });
    const { pages } = await prepare(path, { model, includeImages: true });
    assert.equal(pages[0].images[0].part, null);
    assert.deepEqual(state.encodes, [[w, h, 'image/webp', 0.8]]);
    assert.equal(state.renders[0].viewport.scale, w / width);
    released(state);
  }
});

test('20 image pages fit exactly and release each canvas before rendering the next page', async () => {
  const { prepare, state } = fixture({ total: 20, bands: [[180, 190]] });
  const result = await prepare(path, { model: flash });
  assert.equal(result.content, 'full');
  assert.equal(result.pages.length, 20);
  assert.deepEqual(state.liveAtRender, Array(20).fill(1));
  assert.equal(state.encodes.length, 40);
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
    const { prepare, state } = fixture({ total: 3, failure, bands: [[180, 190]] });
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
