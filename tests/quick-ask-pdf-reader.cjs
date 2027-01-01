// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateText } = require('../src/quick-ask/tokens');
const { openPdf, pdfItemText, readPdfContent, readPdfOutline } = require('../src/quick-ask/pdf-reader');
const { pdfItemLines, joinPdfLines, omitPdfReferences } = require('../src/quick-ask/pdf-text');

const OPS = { save: 1, restore: 2, setTextRenderingMode: 3, showText: 4 };

function fakeLoader(document, released, error) {
  return async () => ({
    OPS,
    AnnotationMode: { DISABLE: 0 },
    getDocument({ data }) {
      structuredClone(data, { transfer: [data.buffer] });
      return {
        promise: error ? Promise.reject(error) : Promise.resolve(document),
        destroy: async () => released.push(true),
      };
    },
  });
}

test('openPdf keeps the caller buffer intact and releases every loading task', async () => {
  const released = [];
  const bytes = new TextEncoder().encode('%PDF-1.7');
  const pdf = await openPdf(bytes.buffer, fakeLoader({ numPages: 1 }, released));
  assert.equal(pdf.totalPages, 1);
  assert.equal(bytes.length, 8);
  await pdf.release();
  for (const [input, name, result] of [
    [bytes, 'PasswordException', 'password'],
    [bytes, 'InvalidPDFException', 'damaged'],
    [Buffer.from('other'), 'InvalidPDFException', 'not-pdf'],
  ]) {
    const failure = await openPdf(input, fakeLoader(null, released, { name }));
    assert.deepEqual(failure, { error: result });
    assert.ok(input.byteLength);
  }
  const workerError = new Error('Worker failed to start');
  await assert.rejects(openPdf(bytes, fakeLoader(null, released, workerError)), error => error === workerError);
  assert.equal(released.length, 5);
});

test('every page loads operators once but only 100 through 299 tokens need glyph visibility', async () => {
  const loaded = [], checked = [];
  const counts = [99, 100, 299, 300, 100];
  const pdf = await openPdf(new Uint8Array(), fakeLoader({
    numPages: counts.length,
    async getPage(number) {
      return {
        view: [0, 0, 600, 800],
        getTextContent: async () => ({ items: [{ ...item('a '.repeat(counts[number - 1]), 700), hasEOL: false }] }),
        async getOperatorList({ annotationMode }) {
          assert.equal(annotationMode, 0);
          loaded.push(number);
          const hidden = { get 0() { checked.push(number); return [{}, 20, {}]; } };
          return {
            fnArray: [OPS.save, OPS.setTextRenderingMode, OPS.showText, OPS.restore, OPS.showText],
            argsArray: [null, [3], hidden, null, [number === 3 ? [{}] : [{}, {}]]],
          };
        },
        cleanup() {},
      };
    },
  }, []));
  const { pages, tokens } = await readPdfContent(pdf);
  assert.deepEqual(pages.map(p => p.tokens), counts);
  assert.deepEqual(pages.map(p => p.kind), ['image', 'text', 'image', 'text', 'text']);
  assert.deepEqual(loaded, [1, 2, 3, 4, 5]);
  assert.deepEqual(checked, [2, 3, 5]);
  assert.equal(tokens, 5500);
  await pdf.release();
});

function item(str, y, x = 40, width = 200, height = 10) {
  return { str, transform: [height, 0, 0, height, x, y], width, height, hasEOL: true };
}

function lines(...items) {
  items.at(-1).hasEOL = false;
  return pdfItemLines(items);
}

test('clip only complete, uniquely matched items and keep the original text layer indices', async () => {
  const ops = { ...OPS, clip: 5, constructPath: 6, setFont: 7, setTextMatrix: 8,
    paintFormXObjectBegin: 9, paintFormXObjectEnd: 10, beginGroup: 11, endGroup: 12 };
  const items = [item('body '.repeat(320), 700)];
  const fnArray = [], argsArray = [];
  function op(code, ...args) {
    fnArray.push(code);
    argsArray.push(args);
  }
  function text(str, x, y, painted = str) {
    items.push({ ...item(str, y, x, str.length * 5), fontName: 'f' });
    op(ops.setTextMatrix, [1, 0, 0, 1, x, y]);
    op(ops.showText, Array.from(painted, unicode => ({ unicode, width: 500 })));
  }
  const bounds = [40, 20, 120, 80];
  op(ops.setFont, 'f', 10);
  op(ops.save);
  op(ops.clip);
  op(ops.constructPath, 28, [[0, 40, 20, 1, 120, 20, 1, 120, 80, 1, 40, 80, 3]], bounds);
  text('old', 10, 50);
  text('shifted', -10, 10, 'xxshifted');
  items.at(-1).transform[4] = 2;
  text('width', 170, 30);
  items.at(-1).width++;
  text('position', 170, 35);
  items.at(-1).transform[4]++;
  text('partial', 20, 60);
  text('descender', 60, 81);
  text('mismatch', 170, 40, 'mismatcX');
  text('twice', 170, 50);
  op(ops.restore);
  text('twice', 170, 50);
  op(ops.paintFormXObjectBegin, [1, 0, 0, 1, 100, 0], bounds);
  text('form', 60, 50);
  items.at(-1).transform[4] += 100;
  text('outside', 180, 60);
  items.at(-1).transform[4] += 100;
  op(ops.paintFormXObjectEnd);
  op(ops.beginGroup, { bbox: bounds });
  text('group text', 170, 70);
  op(ops.endGroup);
  op(ops.clip);
  op(ops.constructPath, 28, [[0, 40, 20, 1, 120, 20, 1, 40, 80, 3]], bounds);
  text('uncertain', 170, 90);
  op(ops.setTextRenderingMode, 7);
  text('mask', 170, 100);
  const font = { name: 'Times', fontMatrix: [0.001, 0, 0, 0.001, 0, 0], bbox: [-100, -300, 1000, 900] };
  const load = fakeLoader({ numPages: 1, getPage: async () => ({
    view: [0, 0, 600, 800], getTextContent: async () => ({ items }),
    getOperatorList: async () => ({ fnArray, argsArray }),
    commonObjs: { has: () => true, get: (_, done) => done ? done(font) : font },
    cleanup() {},
  }) }, []);
  const pdf = await openPdf(new Uint8Array(), async () => ({ ...await load(), OPS: ops, normalizeUnicode: s => s }));
  const page = await pdf.readPage(1);
  assert.equal(page.items, items);
  assert.deepEqual(page.display.slice(1).map(t => t.str),
    ['', '', 'width', 'position', 'partial', 'descender', 'mismatch', 'twice', 'twice', 'form', '', '', 'uncertain', 'mask']);
  assert.doesNotMatch(page.text, /old|outside|group/);
  assert.equal(page.items[1].str, 'old');
  await pdf.release();
});

test('page and document use the same display path, count raw text and keep original items', async () => {
  const body = [item('An inter-', 700), item('national team.', 688, 40, 90)];
  const refs = [item('References', 660), item('[1] Smith, 2020. ' + 'a '.repeat(350), 648)];
  const items = [...body, ...refs];
  const pdf = await openPdf(new Uint8Array(), fakeLoader({
    numPages: 1,
    getPage: async () => ({ getTextContent: async () => ({ items }), cleanup() {} }),
  }, []));
  const page = await pdf.readPage(1);
  const raw = 'An inter-\nnational team.\nReferences\n[1] Smith, 2020. ' + 'a '.repeat(350) + '\n';
  assert.equal(page.tokens, estimateText(raw));
  assert.equal(page.items[0].transform[4], 40);
  assert.equal(pdfItemText(page.items), raw);
  assert.equal(page.text, 'An international team.\nReferences\n[1] Smith, 2020. ' + 'a '.repeat(350) + '\n');
  const whole = await readPdfContent(pdf);
  assert.equal(whole.tokens, page.tokens);
  assert.equal(whole.pages[0].text, 'An international team.\n[References, page 1: call read-pdf-pages to read them]\n');
  assert.equal((await pdf.readPage(1)).text, page.text);
  await pdf.release();
});

test('50,000 is full and the first excess token stops reading', async () => {
  const pdf = {
    totalPages: 20,
    readPage: async number => {
      assert.ok(number <= 21);
      if (number === 20) return { kind: 'text', tokens: 2400, lines: [] };
      if (number === 21) return { kind: 'text', tokens: 101 };
      return { kind: 'image', tokens: 5, lines: [] };
    },
  };
  assert.equal((await readPdfContent(pdf)).tokens, 49900);
  pdf.totalPages = 30;
  assert.deepEqual(await readPdfContent(pdf), { content: 'outline', tokens: 50001 });
  pdf.totalPages = 20;
  pdf.readPage = async () => ({ kind: 'image', tokens: 0, lines: [] });
  const full = await readPdfContent(pdf);
  assert.equal(full.content, 'full');
  assert.equal(full.tokens, 50000);
});

async function readOutline(document) {
  const pdf = await openPdf(new Uint8Array(), fakeLoader(document, []));
  try {
    return await readPdfOutline(pdf);
  } finally {
    await pdf.release();
  }
}

test('bookmarks resolve physical pages, retain broken destinations and distinguish no outline', async () => {
  assert.equal(await readOutline({ getOutline: async () => null }), null);
  const ref = { num: 22 };
  const text = await readOutline({
    numPages: 18,
    getOutline: async () => [
      { title: '1 Introduction', dest: [0], items: [
        { title: 'Missing', dest: 'missing' }, { title: 'Broken', dest: [{}] },
      ] },
      { title: '2 Foundations', dest: 'chapter' },
    ],
    getDestination: async name => name === 'chapter' ? [ref] : null,
    async getPageIndex(target) {
      if (target !== ref) throw new Error('bad ref');
      return 17;
    },
  });
  assert.equal(text, '1 Introduction p.1\n  Missing\n  Broken\n2 Foundations p.18');
});

test('outline removes complete deepest levels before cutting top-level entries with a count', async () => {
  const large = { title: 'a '.repeat(2001) };
  const child = { title: 'Child', items: [large] };
  const document = { getOutline: async () => [{ title: 'Root', items: [child] }, { title: 'Next' }] };
  assert.equal(await readOutline(document), 'Root\n  Child\nNext');
  child.title = large.title;
  assert.equal(await readOutline(document), 'Root\nNext');
  const cut = await readOutline({ getOutline: async () => [{ title: 'First' }, large, { title: 'Last' }] });
  assert.equal(cut, 'First\n[2 entries not listed]');
  assert.ok(estimateText(cut) <= 2000);
});

test('local spacing, first-line indent, short final lines and headings preserve paragraphs', () => {
  const page = lines(
    item('Why this matters', 750, 40, 200, 14),
    item('The first paragraph', 736), item('continues here.', 724, 40, 84),
    item('Another paragraph', 712), item('runs to the margin.', 700),
    item('An indented opening', 688, 55, 185), item('returns to the margin.', 676),
    item('After a larger gap', 658), item('one final line.', 646)
  );
  assert.equal(joinPdfLines(page), [
    'Why this matters', 'The first paragraph continues here.', 'Another paragraph runs to the margin.',
    'An indented opening returns to the margin.', 'After a larger gap one final line.',
  ].join('\n'));
});

test('column change joins a clear continuation without reordering or joining an upward reset', () => {
  const page = lines(
    item('The left column ends', 80), item('in the middle of', 68),
    item('a sentence.', 700, 270, 80), item('Next paragraph.', 688, 280, 120),
    item('a fresh block', 730, 270)
  );
  assert.equal(joinPdfLines(page), 'The left column ends in the middle of a sentence.\nNext paragraph.\na fresh block');
  assert.equal(joinPdfLines(lines(item('Complete.', 68), item('new column', 700, 270))), 'Complete.\nnew column');
});

test('headings, authors, captions, list items and uncertain geometry stay separate', () => {
  const rotated = { ...item('rotated', 604), transform: [0, 10, -10, 0, 40, 604] };
  const page = lines(
    item('Anne Baker', 700), item('North University', 688), item('I. INTRODUCTION', 676),
    item('Text in the body.', 664), item('Figure 1: Data.', 652), item('Following prose.', 640),
    item('• first item', 628), item('• second item', 616), rotated, item('other words', 592),
    { str: 'missing coordinates', hasEOL: true }, item('last line', 568)
  );
  assert.equal(joinPdfLines(page), page.map(line => line.text).join('\n'));
});

test('a baseline jump without EOL keeps a footer separate from the last entry', () => {
  const items = [
    { ...item('Footer', 30), hasEOL: false }, item('Title', 740),
    item('References', 200), { ...item('[1] Smith, 2020.', 185), hasEOL: false },
    { ...item('1234', 30), hasEOL: false },
  ];
  const page = { number: 1, lines: pdfItemLines(items) };
  assert.equal(pdfItemText(items), 'FooterTitle\nReferences\n[1] Smith, 2020.1234');
  assert.equal(joinPdfLines(page.lines), 'Footer\nTitle\nReferences\n[1] Smith, 2020.\n1234');
  assert.equal(joinPdfLines(omitPdfReferences([page])[0]),
    'Footer\nTitle\n[References, page 1: call read-pdf-pages to read them]\n1234');
});

test('Chinese and Japanese wraps add no space, real hyphens survive', () => {
  assert.equal(joinPdfLines(lines(item('研究', 700), item('结果。', 688), item('下一段', 676, 60))), '研究结果。\n下一段');
  assert.equal(joinPdfLines(lines(item('これは', 700), item('テスト', 688), item('です。', 676))), 'これはテストです。');
  assert.equal(joinPdfLines(lines(item('state-of-the-', 700), item('art GPT-', 688),
    item('4 state-', 676), item('of-the-art', 664))), 'state-of-the-art GPT-4 state-of-the-art');
});

function page(number, text) {
  return { number, lines: lines(...text.split('\n').map((str, i) => item(str, 700 - 12 * i))) };
}

test('numbered entries span physical pages without losing the appendix or the original entries', () => {
  const pages = [
    page(9, 'End.\nVII. REFERENCES\n[1] A. Smith, 2023.'),
    page(10, '[2] B. Li, 2024.'),
    page(11, '[3] C. Wu, 2025.\nAppendix A\nMore text in 2026.'),
  ];
  assert.deepEqual(omitPdfReferences(pages).map(joinPdfLines), [
    'End.\n[References, pages 9-11: call read-pdf-pages to read them]', '', '\nAppendix A\nMore text in 2026.',
  ]);
  assert.match(joinPdfLines(pages[1].lines), /\[2\] B. Li/);
});

test('reference headings require entries and stop at a new section, biography or supplement', () => {
  const omit = text => joinPdfLines(omitPdfReferences([page(9, text)])[0]);
  const marker = '[References, page 9: call read-pdf-pages to read them]';
  assert.equal(omit('2. 参考文献\n[1] 张三，2023。\n作者简介\n张三'), marker + '\n作者简介\n张三');
  assert.equal(omit('Works Cited\nhttps://example.org\nhttps://example.net\nSupplementary Material'),
    marker + '\nSupplementary Material');
  assert.equal(omit('Bibliography\nSmith, J. (2020). Title.\nVIII. Further Work\nMore.'), marker + '\nVIII. Further Work\nMore.');
  const section = 'Additional Experiments\nWe follow Chen (2021) and double the learning rate.';
  assert.equal(omit('References\nSmith, J. (2020). Title.\n' + section), marker + '\n' + section);
  for (const text of ['References\nThis section explains a concept.', 'More References\n[1] Smith 2022.', '参考资料']) {
    assert.equal(omit(text), text);
  }
});

test('a page number without EOL cannot hide the start of an appendix', () => {
  for (const title of ['Appendices', 'A', 'A. Proof of Theorem 1', 'A. Additional experiments']) {
    const appendix = { number: 11, lines: lines(
      { ...item('4646', 50), hasEOL: false }, item(title, 740),
      item('Here, we use the results of Smith (2023).', 728)
    ) };
    const visible = omitPdfReferences([page(10, 'References\nSmith, J. 2020. Title.'), appendix]);
    assert.match(joinPdfLines(visible[0]), /References, page 10:/);
    assert.equal(visible[1], appendix.lines);
  }
});

test('larger type, a column heading and uncertain prose end the last supported entry', () => {
  for (const next of [
    item('Study Results in 2024', 664, 40, 100, 12), item('Extra Results', 740, 300),
    item('A. Additional experiments', 664), item('In our study, we compared', 664),
  ]) {
    const body = item('Smith, J. (2025) reports another result.', next.transform[5] - 12, next.transform[4]);
    const original = lines(item('References', 700), item('Alice Smith and John Lee.', 688),
      item('2020. A long title.', 676, 50), next, body);
    const [visible] = omitPdfReferences([{ number: 3, lines: original }]);
    assert.match(visible[0].text, /References, page 3:/);
    assert.deepEqual(visible.slice(1), original.slice(3));
  }
});

test('numbered captions and contents do not mask the real reference list', () => {
  const captions = page(5, 'References:\n1. A woman holding a remote.\n2. Two dogs.');
  const contents = page(6, '4. References\n5. Appendix\n6. Questions');
  const refs = page(7, 'References\n[1] Smith, J. (2023). Study.\n[3] Uncertain.');
  const visible = omitPdfReferences([captions, contents, refs]);
  assert.equal(visible[0], captions.lines);
  assert.equal(visible[1], contents.lines);
  assert.equal(joinPdfLines(visible[2]), '[References, page 7: call read-pdf-pages to read them]\n[3] Uncertain.');
});

test('images are unchanged and the first affected text page names only affected text pages', () => {
  const pages = [
    { ...page(8, 'References\n[1] Smith, 2020.'), kind: 'image' },
    page(9, '[2] Jones, 2021.'),
    { ...page(10, '[3] Li, 2022.'), kind: 'image' },
    page(11, '[4] Brown, 2023.\nAppendix A'),
    { ...page(12, 'Other material.'), kind: 'image' },
  ];
  const visible = omitPdfReferences(pages);
  for (const i of [0, 2, 4]) assert.equal(visible[i], pages[i].lines);
  assert.equal(joinPdfLines(visible[1]), '[References, pages 9, 11: call read-pdf-pages to read them]');
  assert.equal(joinPdfLines(visible[3]), '\nAppendix A');
  assert.equal(omitPdfReferences(pages.slice(0, 3))[1][0].text, '[References, page 9: call read-pdf-pages to read them]');
});

test('page-local spellings survive omission and override the lowercase split default', async () => {
  const items = [
    item('A human-', 700), item('machine and bias-', 688), item('variance with k-', 676),
    item('sparse, Open-', 664), item('AI and OpenAI.', 652),
    item('References', 620), item('[1] Smith, 2020. Human-machine bias-variance inter-national. ' + 'a '.repeat(320), 608),
  ];
  const other = [item('The inter-', 700), { ...item('national team.', 688), hasEOL: false }];
  const pdf = await openPdf(new Uint8Array(), fakeLoader({
    numPages: 2,
    getPage: async number => ({
      getTextContent: async () => ({ items: number === 1 ? items : other }),
      cleanup() {},
    }),
  }, []));
  const sentence = 'A human-machine and bias-variance with k-sparse, OpenAI and OpenAI.';
  assert.equal((await pdf.readPage(1)).text.split('\n')[0], sentence);
  assert.equal((await readPdfContent(pdf)).pages[0].text.split('\n')[0], sentence);
  assert.equal((await pdf.readPage(2)).text, 'The international team.');
  assert.equal((await readPdfContent(pdf)).pages[1].text, 'The international team.');
  await pdf.release();
});

test('a single page and a full read share checked formulas, geometry and original budgets', async () => {
  const ops = { ...OPS, setFont: 5, setTextMatrix: 6 };
  const calls = [], fonts = new Map([['body', { name: 'Times' }], ['math', { name: 'ABCDEF+CMMI10' }]]);
  const parts = [
    { ...item('abc ', 700, 0, 20), fontName: 'body', hasEOL: false },
    { ...item('x', 700, 20, 6), fontName: 'math', hasEOL: false },
    { ...item(', after', 700, 26, 30), fontName: 'body' },
    { ...item('a '.repeat(320), 688), fontName: 'body' },
  ];
  const glyphs = str => [...str].map(c => ({ unicode: c, originalCharCode: c.charCodeAt(0), width: 500 }));
  // The browser finishes loading fonts some time after the operator list arrives.
  let loaded;
  const commonObjs = {
    has: id => !!loaded?.done && fonts.has(id),
    get(id, callback) {
      if (callback) loaded.then(() => callback(fonts.get(id)));
      else if (this.has(id)) return fonts.get(id);
      else throw Error('not resolved yet');
      return null;
    },
  };
  const doc = {
    numPages: 3,
    async getPage(n) {
      return {
        commonObjs,
        getTextContent: async () => ({ items: n === 2 ? parts : parts.slice(-1) }),
        getOperatorList: async () => {
          calls.push(n);
          const loading = loaded = new Promise(resolve => setTimeout(resolve, 5)).then(() => { loading.done = true; });
          return {
            fnArray: [5, 6, 4, 5, 6, 4],
            argsArray: [['body', 10], [1, 0, 0, 1, 0, 700], [glyphs('abc')],
              ['math', 10], [1, 0, 0, 1, 20, 700], [glyphs('x')]],
          };
        },
        cleanup() {},
      };
    },
  };
  const load = async () => ({ ...await fakeLoader(doc, [])(), OPS: ops, normalizeUnicode: s => s });
  const open = () => openPdf(new Uint8Array(), load, async formulas => formulas);
  const first = await open();
  const alone = await first.readPage(2);
  await first.release();
  const second = await open();
  const full = await readPdfContent(second);
  assert.equal(full.pages[1].text, alone.text);
  assert.match(alone.text, /^abc \$x\$, after/);
  assert.equal(alone.tokens, estimateText(pdfItemText(parts)));
  assert.equal(alone.items, parts);
  assert.equal(alone.lines[0].right, 56);
  assert.deepEqual(calls, [2, 1, 2]);
  // Use the checker's TeX metrics for the x, not the PDF text item's advance.
  assert.deepEqual(alone.checkedBoxes, [[20.07, 702.62, 20.07 + 5.74, 702.62 + 0.7 * 10.04]]);
  const unavailable = await openPdf(new Uint8Array(), load, async () => []);
  const unchecked = await unavailable.readPage(2);
  assert.deepEqual(unchecked.checkedBoxes, []);
  assert.equal(unchecked.text, joinPdfLines(pdfItemLines(parts)));
  await unavailable.release();
  fonts.get('body').name = 'LMRoman10-Regular';
  const third = await open();
  assert.equal((await third.readPage(2)).text, alone.text);
  await second.release();
  await third.release();
});
