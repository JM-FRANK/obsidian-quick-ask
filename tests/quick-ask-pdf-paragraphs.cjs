// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pdfItemLines, joinPdfLines, omitPdfReferences } = require("../src/quick-ask/pdf-text");
const { pdfRegionLines, finishPdfPage } = require("../src/quick-ask/pdf-regions");
const { textPage } = require("../src/quick-ask/pdf-page");
const { renderPdfText } = require("../src/quick-ask/prompt-renderer");
const { selectedRegions } = require("../src/quick-ask/pdf-selection-layout");

function sample(rows, regions = []) {
  const items = rows.map(([str, x, top, width = 100, height = 10, hasEOL = true]) =>
    ({ str, width, height, hasEOL, transform: [height, 0, 0, height, x, 300 - top - height] }));
  const lines = pdfItemLines(items);
  const page = { number: 3, kind: "text", items, display: items, lines, text: joinPdfLines(lines) };
  const input = { page: { width: 300, height: 300 }, items: rows.filter(([str]) => str.trim())
    .map(([text, x, top, width = 100, size = 10]) =>
      ({ text, box: [x, top, x + width, top + size], size, baseline: [x, top + size] })) };
  const blocks = regions.map(({ type, box }, i) => ({ type, box, crop: { box }, members: [i] }));
  const inline = { step: 1, width: 300, height: 300, data: new Float32Array(90000) };
  function heat(x, y, width, height) {
    for (let i = y; i < y + height; i++) inline.data.fill(1, i * 300 + x, i * 300 + x + width);
  }
  const layout = selection => pdfRegionLines(page, input, { blocks, regions, inline, masks: [] }, 10, selection);
  return { page, input, heat, layout };
}

const note = id => '[Formulas in this paragraph may be garbled, region p3-' + id + ': call read-pdf-region if you need to see it]';
const paragraph = (at, region = "r1") => ({ at, type: "paragraph", region, labels: [] });

test("7% of line area counts, excluding the ragged margin and interline space", () => {
  const s = sample([["where x i is", 20, 20, 80], ["given.", 20, 32, 20]]);
  s.heat(40, 32, 60, 10);
  s.heat(20, 30, 80, 2);
  s.heat(20, 32, 6, 10);
  assert.deepEqual(textPage(s.layout()), { number: 3, kind: "text", text: s.page.text });
  s.heat(26, 32, 1, 10);
  const page = textPage(s.layout());
  assert.equal(page.text, "where x i is given.\n");
  assert.deepEqual(page.marks, [paragraph("where x i is given.".length)]);
  assert.deepEqual(page.regions, [{ id: "r1", box: [14, 14, 106, 48], treatment: "placeholder" }]);
  assert.equal(renderPdfText(page), "where x i is given.\n" + note("r1") + "\n");
  assert.equal(renderPdfText(page, false), s.page.text);
});

test("script fragments form one row and cannot qualify alone", () => {
  const fragments = [["where x", 20, 20, 40], ["i", 60, 26, 6, 7], ["is defined", 66, 20, 54]];
  for (const more of [[], [["", 0, 0], ["elsewhere.", 20, 32]]]) {
    const s = sample([...fragments, ...more]);
    s.heat(20, 20, 100, 10);
    assert.equal(textPage(s.layout()).marks, undefined);
  }
  const s = sample([...fragments, ["as follows.", 20, 32]]);
  s.heat(20, 20, 100, 10);
  const result = textPage(s.layout());
  assert.equal(result.text, s.page.text);
  assert.deepEqual(result.marks, [paragraph(result.text.trimEnd().length)]);
});

test("a row ending in a short hyphenated fragment keeps its continuation in the crop", () => {
  const s = sample([["we use the", 20, 20], ["value x", 20, 32, 60], ["in-", 80, 32, 40],
    ["structions here.", 20, 44], ["next section.", 20, 88]]);
  s.page.display = s.page.items.slice();
  s.heat(20, 20, 100, 10);
  const layout = s.layout();
  assert.equal(layout.lines[2].joinHyphen, false);
  const page = textPage(layout);
  const first = "we use the value x\nin-\nstructions here.";
  assert.equal(page.text, first + "\nnext section.\n");
  assert.deepEqual(page.marks, [paragraph(first.length)]);
  assert.equal(renderPdfText(page), [first, note("r1"), "next section.", ""].join("\n"));
  assert.deepEqual(page.regions[0].box, [14, 14, 126, 60]);
});

test("two columns keep the original joined words, order and UTF-16 offsets", () => {
  const s = sample([["😀 a para-", 20, 80], ["graph ends.", 20, 92],
    ["another para-", 160, 20], ["graph ends.", 160, 32], ["next line.", 160, 72]]);
  s.heat(20, 80, 100, 10);
  s.heat(160, 32, 100, 10);
  const result = textPage(s.layout());
  const first = "😀 a paragraph ends.", second = "another paragraph ends.";
  assert.equal(result.text, s.page.text);
  assert.deepEqual(result.marks, [paragraph(first.length), paragraph(first.length + 1 + second.length, "r2")]);
  assert.equal(renderPdfText(result), [first, note("r1"), second, note("r2"), "next line.", ""].join("\n"));
  assert.deepEqual(result.regions.map(r => r.box), [[14, 74, 126, 108], [154, 14, 266, 48]]);
});

test("tall fractions widen baseline spacing without ending a hyphenated word", () => {
  const s = sample([["we compute", 20, 20], ["the sum x", 20, 32, 70], ["i", 90, 38, 6, 8],
    ["covari-", 96, 32, 24], ["ance matrix.", 20, 48], ["j", 76, 44, 6, 8], ["next section.", 20, 84]]);
  s.page.display = s.page.items.slice();
  s.heat(20, 32, 100, 10);
  const page = textPage(s.layout());
  assert.equal(page.text, s.page.text);
  assert.equal(renderPdfText(page), page.text.replace("j\n", "j\n" + note("r1") + "\n"));
  assert.deepEqual(page.regions[0].box, [14, 14, 126, 64]);
});

test("a cross-column continuation never gets a reminder inside the joined line", () => {
  const s = sample([["we use x i", 20, 80], ["in a para-", 20, 92],
    ["graph here.", 160, 20], ["next section.", 160, 60]]);
  s.heat(20, 80, 100, 10);
  const page = textPage(s.layout());
  assert.equal(page.text, s.page.text);
  assert.equal(renderPdfText(page), "we use x i in a paragraph here.\n" + note("r1") + "\nnext section.\n");
  assert.deepEqual(page.regions[0].box, [14, 74, 126, 108]);
});

test("two dense columns of one paragraph keep separate crops in reading order after the final word", () => {
  const s = sample([["we use x i", 20, 80], ["in a para-", 20, 92],
    ["graph with", 160, 20], ["several terms.", 160, 32], ["next section.", 160, 72]]);
  s.heat(20, 80, 100, 10);
  s.heat(160, 32, 100, 10);
  const page = textPage(s.layout());
  const first = "we use x i in a paragraph with several terms.";
  assert.equal(page.text, s.page.text);
  assert.deepEqual(page.marks, [paragraph(first.length), paragraph(first.length, "r2")]);
  assert.equal(renderPdfText(page), [first, note("r1"), note("r2"), "next section.", ""].join("\n"));
  assert.deepEqual(page.regions.map(r => r.box), [[14, 74, 126, 108], [154, 14, 266, 48]]);
});

test("a reminder between blocks keeps both offsets and disappears on text-only replay", () => {
  const s = sample([["x", 20, 10], ["where x i is", 20, 60], ["given.", 20, 72], ["y", 20, 110]],
    [10, 110].map(y => ({ type: "formula", box: [16, y - 4, 130, y + 12] })));
  const before = textPage(s.layout());
  s.heat(20, 60, 100, 10);
  const after = textPage(s.layout());
  assert.equal(after.text, before.text);
  assert.deepEqual(after.marks, [before.marks[0], paragraph("\nwhere x i is given.".length, "r3"), before.marks[1]]);
  assert.equal(renderPdfText(after, false), renderPdfText(before, false));
  assert.equal(renderPdfText(after), renderPdfText(before).replace("given.", "given.\n" + note("r3")));
});

test("checked glyph boxes and all changed text items are erased only for paragraph measurement", () => {
  const s = sample([["where ", 20, 20, 20, 10, false], ["x", 40, 20, 30, 10, false],
    ["i", 70, 22, 10, 8, false], [" is used", 80, 20, 40], ["in the loss.", 20, 32]]);
  s.heat(40, 20, 40, 10);
  s.heat(40, 32, 30, 10);
  const { items } = s.page;
  s.page.display = items.slice();
  s.page.display[1] = { ...items[1], str: "$x_i$", formulaEnd: 2 };
  s.page.display[2] = { ...items[2], str: "" };
  s.page.lines = pdfItemLines(items, s.page.display);
  s.page.text = joinPdfLines(s.page.lines);
  assert.deepEqual(textPage(s.layout()).marks, [paragraph(s.page.text.trimEnd().length)]);
  s.input.checkedBoxes = [[40, 32, 70, 42]];
  const selection = {};
  const layout = s.layout(selection);
  assert.deepEqual(textPage(layout), { number: 3, kind: "text", text: "where $x_i$ is used in the loss.\n" });
  assert.deepEqual(selectedRegions(layout, selection, [{ first: 1, last: 2 }]), [{ id: "r1", box: [34, 14, 86, 36] }]);
});

test("omitting references drops their reminder and crop, reading that page in full retains both", () => {
  const s = sample([["References", 20, 20], ["[1] Author, A. 2020,", 20, 32], ["paper title.", 30, 44],
    ["Appendix", 20, 78], ["take x i", 20, 100], ["as given.", 20, 112]]);
  s.heat(20, 32, 100, 10);
  s.heat(20, 100, 100, 10);
  const page = s.layout();
  const [visible] = omitPdfReferences([page]);
  const full = textPage(page, visible);
  assert.equal(full.text, "[References, page 3: call read-pdf-pages to read them]\nAppendix\ntake x i as given.\n");
  assert.deepEqual(full.regions.map(r => r.box), [[14, 94, 126, 128]]);
  assert.equal(full.marks.length, 1);
  assert.equal(full.marks[0].region, "r2");
  assert.deepEqual(textPage(page).regions.map(r => r.box), [[14, 26, 136, 60], [14, 94, 126, 128]]);
});

test("a reference wrapped into the appendix by the joiner cannot leave a reminder behind", () => {
  const s = sample([["References", 20, 20], ["[1] Author, A. 2020,", 20, 32], ["appendix data", 20, 44]]);
  s.heat(20, 32, 100, 10);
  const page = s.layout();
  const [visible] = omitPdfReferences([page]);
  assert.equal(textPage(page).marks.length, 1);
  assert.deepEqual(textPage(page, visible), {
    number: 3, kind: "text", text: "[References, page 3: call read-pdf-pages to read them]\nappendix data\n",
  });
});

for (const type of ["formula", "table", "figure"]) test("retained " + type + " text contributes neither rows nor heat", () => {
  const s = sample([["these five words stay in place", 20, 20], ["even when hot.", 20, 32],
    ["take x i", 20, 80], ["as given.", 20, 92]], [{ type, box: [15, 15, 125, 48] }]);
  const before = finishPdfPage(s.layout());
  s.heat(20, 20, 100, 22);
  assert.deepEqual(finishPdfPage(s.layout()), before);
  s.heat(20, 80, 100, 10);
  const after = finishPdfPage(s.layout());
  assert.equal(after.text, before.text);
  assert.deepEqual(after.marks.slice(0, -1), before.marks);
  assert.equal(after.marks.at(-1).type, "paragraph");
  assert.deepEqual(after.regions.at(-1).box, [14, 74, 126, 108]);
});

test("a checked TeX-body formula removes the dense reminder, but a rejected one leaves it", async () => {
  const { formulaItems } = require("../src/quick-ask/pdf-math-items");
  const s = sample([["let ", 20, 20, 20, 10, false], ["x", 40, 20, 5, 10, false],
    [" be", 50, 20, 12], ["given.", 20, 32, 18]]);
  const { items } = s.page;
  const glyphs = [];
  for (const [i, item] of items.entries()) {
    item.fontName = i === 1 ? "math" : "body";
    for (const [j, char] of [...item.str].entries()) {
      if (char === " ") continue;
      glyphs.push({ index: glyphs.length, text: char, char, code: char.charCodeAt(0), size: 10, width: 5,
        fontId: item.fontName, font: i === 1 ? "CMMI10" : "CMR10", x: item.transform[4] + j * 5, y: item.transform[5] });
    }
  }
  const page = { items, fontNames: async () => [["body", "CMR10"], ["math", "CMMI10"]],
    glyphsAndRules: async () => ({ glyphs, rules: [] }) };
  s.heat(40, 20, 5, 10);
  async function render(check) {
    const { display } = await formulaItems(page, new Map(), check);
    s.page.display = display;
    s.page.lines = pdfItemLines(items, display);
    s.page.text = joinPdfLines(s.page.lines);
    return textPage(s.layout());
  }
  assert.equal((await render(() => [])).marks[0].type, "paragraph");
  const restored = await render(formulas => formulas);
  assert.match(restored.text, /let \$x\$ be/);
  assert.equal(restored.marks, undefined);
});
