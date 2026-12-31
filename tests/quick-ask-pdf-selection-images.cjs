// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const layout = require('../src/quick-ask/pdf-layout');
const { openDocument } = require('../src/quick-ask/pdfjs/index');
const { pdfRegionLines } = require('../src/quick-ask/pdf-regions');
const { selectionPlan, prepareSelectionImages } = require('../src/quick-ask/pdf-selection-images');
const { pdfItemLines } = require('../src/quick-ask/pdf-text');
const { createPdfRegionIndex, pageNumbers, numberPage } = require('../src/quick-ask/pdf-region-index');

const path = 'papers/a.pdf';
const range = (page, count, first = 0, last = count - 1) => ({ page, count, first, last });

function sample(rows, regions = [], heat = 0) {
  const items = rows.map(([str, x, y, width = 20]) => ({
    str, hasEOL: true, width, height: 10, transform: [10, 0, 0, 10, x, 600 - y],
  }));
  const page = { number: 1, kind: 'text', items, display: items, lines: pdfItemLines(items) };
  const input = { page: { width: 400, height: 600 }, items: rows.filter(([str]) => str.trim()).map(([text, x, y, width = 20]) =>
    ({ text, baseline: [x, y], size: 10, angle: 0, box: [x, y - 8, x + width, y + 2] })) };
  const blocks = regions.map(({ box, type }, i) => ({ box, type, members: [i], crop: { box } }));
  const inline = { width: 40, height: 60, step: 10, data: new Float32Array(2400).fill(heat) };
  return { page, data: { input, em: 10, detection: { blocks, regions, masks: [], inline } } };
}

function setup(t, pages) {
  const calls = [], rendered = [];
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    calls.push(page.number);
    const { input, detection, em } = pages[page.number - 1].data;
    const selection = {};
    const result = pdfRegionLines(page, input, detection, em, selection);
    select(result, selection);
    return result;
  });
  const pdf = { totalPages: pages.length, readPage: async number => ({ ...pages[number - 1].page, number }) };
  const render = async (_, path, number, regions) => {
    rendered.push(number);
    return regions.map(({ id }) => ({ part: id, image: { path: path + '#page=' + number + '-' + id } }));
  };
  const run = (...selections) => prepareSelectionImages(pdf, path, selectionPlan(selections.map(spans => ({ spans })), path), render);
  return { run, calls, rendered };
}

test('a two-page selection ending in an outside caption shares that figure with a second selection', async t => {
  const first = sample([['lead', 20, 30], [' ', 20, 40], ['x', 20, 70]], [{ type: 'formula', box: [10, 50, 80, 80] }]);
  const second = sample([['Body above.', 20, 20], ['Figure 4: Caption', 20, 118, 100], ['Body below.', 20, 180]],
    [{ type: 'figure', box: [10, 40, 150, 100] }]);
  const { run, calls, rendered } = setup(t, [first, second]);
  const result = await run([range(1, 3, 2), range(2, 3, 0, 1)], [range(2, 3, 1, 1)], [range(2, 3, 2)], [range(2, 3, 0, 0)]);
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(rendered, [1, 2]);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].images[0].image.path), [path + '#page=1-r1', path + '#page=2-r1']);
  assert.deepEqual(result.states, ['attached', 'attached', 'none', 'none']);
});

test('all ten touched blocks are mandatory, and their heat adds no inline crop', async t => {
  const rows = Array.from({ length: 10 }, (_, i) => ['x', 20, 40 * i + 30]);
  const page = sample(rows, rows.map(([, , y]) => ({ type: 'formula', box: [10, y - 12, 90, y + 6] })), 1);
  const { run, rendered } = setup(t, [page]);
  const { pdfs } = await run([range(1, 10)]);
  assert.equal(pdfs.length, 10);
  assert.deepEqual(rendered, [1]);
  assert.ok(pdfs.every((p, i) => p.content === 'region' && p.pages[0].regions[0].id === 'r' + (i + 1)));
});

test('raw heat uses one square em, six points of padding, and one ID per distinct inline box', async t => {
  const rows = [['x', 20, 30, 10], ['y', 20, 60, 10]];
  const hot = sample(rows, [], 1), cold = sample(rows, [], 0.99);
  hot.page.display = hot.page.items.map(item => ({ ...item, str: '$x$' }));
  const { run } = setup(t, [hot, cold]);
  const { pdfs, states } = await run([range(1, 2, 0, 0)], [range(1, 2, 0, 0)], [range(1, 2, 1)], [range(2, 2, 0, 0)]);
  assert.deepEqual(pdfs.map(p => p.pages[0].regions[0]), [
    { id: 'r1', box: [14, 16, 36, 38] }, { id: 'r2', box: [14, 46, 36, 68] },
  ]);
  assert.equal(states.at(-1), 'none');
});

test('an inline ID survives a later layout with a new block at its number', () => {
  const index = createPdfRegionIndex(), box = [2, 4, 6, 8];
  index.add({ content: 'region', path, pages: [{ number: 1, regions: [{ id: 'r2', box }] }] });
  index.add({ content: 'pages', path, pages: [{ number: 1, regions: [{ id: 'r2', box }],
    marks: [{ region: 'r2', type: 'formula', labels: ['2'] }] }] });
  const known = index.page(path, 1);
  assert.deepEqual(known.get('r2').box, box);
  const normal = numberPage({ number: 1, marks: [{ region: 'r2' }], regions: [
    { id: 'r1', box: [0, 0, 1, 1] }, { id: 'r2', box: [10, 10, 12, 12] },
  ] }, pageNumbers([], known), path);
  assert.equal(normal.regions[1].id, 'r3');
  assert.equal(normal.marks[0].region, 'r3');
  assert.equal(pageNumbers(normal.regions, known)(box), 'r2');
});

test('a span count mismatch or analysis error is reported once and leaves the text alone', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const one = sample([['first', 20, 30]], [], 1);
  const { run, calls } = setup(t, [one, one]);
  const result = await run([range(1, 3)], [range(2, 1)]);
  assert.deepEqual(calls, [2]);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(result.states[0], { error: 'mismatch' });
  assert.equal(result.pdfs.length, 1);
  const partial = await run([range(1, 1), range(2, 3)], [range(2, 1)]);
  assert.deepEqual(partial.states, [{ error: 'mismatch' }, 'attached']);
  warn.mock.resetCalls();
  layout.recognizePdfPage.mock.mockImplementation(() => { throw Error('failed'); });
  assert.deepEqual(await run([range(1, 1)]), { pdfs: [], bySelection: new Map(), states: [{ error: 'unrecognized' }] });
  assert.equal(warn.mock.callCount(), 1);
});

test('the selection reader releases 008 canvases and cancels a pending drawing', async t => {
  const original = globalThis.OffscreenCanvas;
  const canvases = [];
  t.after(() => {
    if (original === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = original;
  });
  globalThis.OffscreenCanvas = function(width, height) {
    const canvas = { width, height, getContext: () => ({
      fillRect() {}, drawImage() {},
      getImageData: (x, y, w, h) => ({ data: new Uint8Array(w * h * 4).fill(255) }),
    }) };
    canvases.push(canvas);
    return canvas;
  };
  const controller = new AbortController();
  const task = Promise.withResolvers();
  const cancel = t.mock.fn(() => task.reject(Error('cancelled')));
  const cleanup = t.mock.fn();
  const source = {
    getViewport: () => ({ width: 100, height: 120, transform: [1, 0, 0, -1, 0, 120] }),
    getTextContent: async () => ({ items: [], styles: {} }),
    getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
    render: () => ({ promise: Promise.resolve() }), cleanup,
  };
  const pdf = await openDocument(new Uint8Array(), async () => ({
    OPS: {}, AnnotationMode: { DISABLE: 0 },
    getDocument: () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => source }), destroy() {} }),
  }));
  t.after(() => pdf.release());
  const select = t.mock.fn((result, data) => assert.ok(data.inline.data.length));
  const page = { number: 1, items: [] };
  const result = await layout.recognizePdfPage(pdf, page, controller.signal, select);
  assert.equal(select.mock.callCount(), 1);
  assert.deepEqual(result, { ...page, regions: [] });
  source.render = () => {
    queueMicrotask(() => controller.abort());
    return { promise: task.promise, cancel };
  };
  await assert.rejects(layout.recognizePdfPage(pdf, page, controller.signal, select), { name: 'AbortError' });
  assert.equal(select.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 2);
  assert.ok(canvases.every(c => !c.width && !c.height));
});

test('failure on the second selected crop drops all images of that page', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { page, data } = sample([['x', 20, 30], ['y', 20, 80]], [
    { type: 'formula', box: [10, 10, 90, 40] }, { type: 'formula', box: [10, 60, 90, 90] },
  ]);
  t.mock.method(layout, 'recognizePdfPage', async (_, page, signal, select) => {
    const selection = {};
    select(pdfRegionLines(page, data.input, data.detection, data.em, selection), selection);
  });
  const pdf = { totalPages: 1, readPage: async () => page };
  const attempted = [];
  const result = await prepareSelectionImages(pdf, path, selectionPlan([{ spans: [range(1, 2)] }], path), async (_, __, n, regions) => {
    for (const region of regions) {
      attempted.push(region.id);
      if (attempted.length === 2) throw Error('second crop failed');
    }
    return [];
  });
  assert.deepEqual(attempted, ['r1', 'r2']);
  assert.equal(warn.mock.calls[0].arguments[1].message, 'second crop failed');
  assert.deepEqual(result.pdfs, []);
  assert.deepEqual(result.states[0], { error: 'screenshot' });
  assert.equal(warn.mock.callCount(), 1);
});

test('a script or number outside the detected block belongs to the formula even when kept', async t => {
  const region = { type: 'formula', box: [20, 20, 100, 40] };
  const pages = ['x', 'the complete result'].map(text => {
    const p = sample([[text, 25, 32, 60], ['2', 86, 18, 4], ['(14)', 103, 32, 4]], [region], 1);
    p.data.detection.blocks[0].crop.box = [14, 10, 110, 46];
    return p;
  });
  const { run } = setup(t, pages);
  const { pdfs, states } = await run([range(1, 3, 1, 1)], [range(1, 3, 2)], [range(2, 3, 1, 1)], [range(2, 3, 2)]);
  assert.deepEqual(states, Array(4).fill('attached'));
  assert.deepEqual(pdfs.map(p => p.pages[0].regions[0].box), [[14, 10, 110, 46], [14, 10, 110, 46]]);
});

test('sent selections use only the region records on their pages, even when several share a page', () => {
  const { selectionSnapshots } = require('../src/quick-ask/history-selections');
  const selections = [1, 1, 2, 3].map((page, i) => ({ kind: 'selection', path, page, text: 'same',
    spans: [{ ...range(page, 10, i, i), screenshots: [2, 0, null, 1][i] }] }));
  const replay = selectionSnapshots(selections, [{ path, content: 'region', pages: [1] }]);
  assert.deepEqual(replay.map(s => s.screenshotState), ['attached', 'attached', 'none', 'none']);
});

for (const type of ['table', 'figure']) test('a selected item brings along an ignored ' + type + ' without changing the page', async t => {
  const box = [10, 10, 110, 40];
  const p = sample([['These five words stay as text', 20, 25, 80]], [{ type, box }]);
  const { input, detection, em } = p.data;
  const { finishPdfPage } = require('../src/quick-ask/pdf-regions');
  const whole = pdfRegionLines(p.page, input, detection, em);
  assert.equal(whole.regions[0].treatment, 'none');
  assert.deepEqual(finishPdfPage(whole).regions, []);
  const { run } = setup(t, [p]);
  const result = await run([range(1, 1)], [range(1, 1)]);
  assert.deepEqual(result.states, ['attached', 'attached']);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].regions), [[{ id: 'r1', box }]]);
});

test('a failed cross-page selection does not leave partial crops in the successful result', async t => {
  t.mock.method(console, 'warn', () => {});
  const one = sample([['first', 20, 30, 10], ['second', 20, 60, 10]], [], 1);
  const { run } = setup(t, [one, one]);
  const result = await run([range(1, 2, 0, 0)], [range(1, 2, 1, 1), range(2, 3)]);
  assert.deepEqual(result.states, ['attached', { error: 'mismatch' }]);
  assert.deepEqual(result.pdfs.map(pdf => pdf.pages[0].regions[0].box), [[14, 16, 36, 38]]);
});

test('text beside a figure does not bring it, and any part of its caption does', async t => {
  const page = sample([['Body beside the figure', 130, 60, 200], ['Figure 4: Caption (left)', 20, 108, 240]],
    [{ type: 'figure', box: [10, 40, 150, 100] }]);
  const { run } = setup(t, [page]);
  const result = await run([range(1, 2, 0, 0)], [{ ...range(1, 2, 1), start: 18, end: 24 }]);
  assert.deepEqual(result.states, ['none', 'attached']);
});

test('a crop that repeats another column is merged with it', async t => {
  // The order returns to a line below the left column after the right one.
  const page = sample([['A', 20, 60, 100], ['B', 20, 300, 100], ['C', 240, 40, 100], ['D', 20, 320, 320]], [], 1);
  const { run } = setup(t, [page]);
  const result = await run([range(1, 4)]);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].regions[0].box), [[14, 26, 346, 328]]);
});

test('partial runs measure only selected heat, and touching one character of a block suffices', async t => {
  const line = [['word  x+y=', 20, 28, 100]];
  const hot = sample(line);
  hot.data.detection.inline.data.fill(1, 88, 92);
  const wide = sample(line, [{ type: 'formula', box: [60, 20, 120, 30] }]);
  const { run } = setup(t, [hot, wide]);
  const pick = (page, start, end) => [{ ...range(page, 1), start, end }];
  const result = await run(pick(1, 0, 4), pick(1, 6, 9), pick(2, 0, 4), pick(2, 3, 5));
  assert.deepEqual(result.states, ['none', 'attached', 'none', 'attached']);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].regions[0].box), [[74, 14, 116, 36], [60, 20, 120, 30]]);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].size), Array(2).fill([400, 600]));
});

test('page-wide heat threshold produces one crop per column and keeps scripts and gaps together', async t => {
  const rows = [['A', 20, 300, 100], ['x', 20, 320], ['2', 40, 310], ['y', 120, 320],
    ['B', 220, 40, 140], ['C', 220, 60, 100]];
  const column = sample(rows, [], 0.03);
  const heading = sample([['Heading', 20, 15, 340], ...rows], [], 1);
  const { run } = setup(t, [column, heading]);
  const result = await run([{ ...range(1, 6), start: 0, end: 1 }], [range(2, 7)]);
  assert.deepEqual(result.pdfs.map(p => p.pages[0].regions[0].box), [
    [14, 286, 146, 328], [214, 26, 366, 68],
    [14, 1, 366, 23], [14, 286, 146, 328], [214, 26, 366, 68],
  ]);
});

test('a changed endpoint length fails just its selection using the existing mismatch state', async t => {
  t.mock.method(console, 'warn', () => {});
  const { run } = setup(t, [sample([['word', 20, 30]], [], 1)]);
  const span = range(1, 1);
  const result = await run([{ ...span, start: 4 }], [{ ...span, end: 5 }], [span]);
  assert.deepEqual(result.states, [{ error: 'mismatch' }, { error: 'mismatch' }, 'attached']);
  assert.equal(result.pdfs.length, 1);
});

test('selection references follow reading order across inline crops, blocks and shared pages', async t => {
  const page = sample([['a', 20, 30], ['x', 20, 70]], [{ type: 'formula', box: [10, 50, 80, 80] }], 1);
  const { run } = setup(t, [page, page]);
  const result = await run([range(2, 2, 1)], [range(1, 2), range(2, 2)]);
  const ids = [...result.bySelection.values()].map(pdfs => pdfs.map(p => p.pages[0].images[0].image.path));
  assert.deepEqual(ids, [[path + '#page=2-r1'], [path + '#page=1-r2', path + '#page=1-r1',
    path + '#page=2-r2', path + '#page=2-r1']]);
  assert.equal(result.pdfs.length, 4);
});
