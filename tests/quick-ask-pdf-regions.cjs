// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pdfItemLines, joinPdfLines, omitPdfReferences } = require("../src/quick-ask/pdf-text");
const { pdfRegionLines, finishPdfPage, defaultTreatment } = require("../src/quick-ask/pdf-regions");
const { pdfCaptions } = require("../src/quick-ask/pdf-captions");

function prepare(rows, regions, groups = regions.map((_, i) => [i]), masks = [], angle = 0) {
  const items = rows.map(([str, x, y, width = str.length * 5, , hasEOL = true]) =>
    ({ str, width, height: 10, transform: [10, 0, 0, 10, x, 800 - y], hasEOL }));
  const display = items.map((item, i) => ({ ...item, str: rows[i][4] ?? item.str }));
  const lines = pdfItemLines(items, display);
  const input = {
    page: { width: 600, height: 800 },
    items: rows.filter(([text]) => text.trim()).map(([text, x, y, width = text.length * 5, , , skew = 0]) =>
      ({ text, baseline: [x, y], angle: skew, box: [x, y - 8, x + width, y + 2] })),
  };
  if (angle) {
    const rotate = ([x, y]) => angle > 0 ? [800 - y, x] : [y, 600 - x];
    const bounds = ([l, t, r, b]) => {
      const [x, y] = rotate([l, t]), [u, v] = rotate([r, b]);
      return [Math.min(x, u), Math.min(y, v), Math.max(x, u), Math.max(y, v)];
    };
    input.items = input.items.map(item => ({ ...item, angle, box: bounds(item.box), baseline: rotate(item.baseline) }));
    regions = regions.map(r => ({ ...r, box: bounds(r.box), crop: r.crop && bounds(r.crop) }));
    masks = masks.map(m => ({ ...m, box: bounds(m.box) }));
  }
  const blocks = groups.map(members => {
    const { type, box, crop } = regions[members[0]];
    return { members, type, box, crop: { box: crop ?? [box[0] - 6, box[1] - 6, box[2] + 6, box[3] + 6] } };
  });
  const page = { items, display, lines, text: joinPdfLines(lines), kind: "text", number: 1 };
  return pdfRegionLines(page, input, { regions, blocks, masks }, 10);
}

test("formula masks do not shred math, even with skipped items, raw controls and outside numbers", () => {
  const box = [20, 20, 180, 40];
  const page = prepare([
    ["x", 20, 10, 5, "$x$"], ["", 0, 0], [" ", 0, 0],
    ["arg max if otherwise \x01", 20, 30, 120, "wrong"], ["(A.1)", 178, 30, 10], ["x", 20, 60],
  ], [{ type: "formula", box }], [[0]], [{ region: 0, box: [80, 20, 110, 40] }]);
  assert.deepEqual(finishPdfPage(page), {
    text: "$x$\n\nx",
    regions: [{ id: "r1", box: [14, 14, 186, 46], treatment: "image" }],
    marks: [{ at: 4, region: "r1", type: "formula", labels: ["A.1"] }],
  });
});

test("prose anywhere in the box keeps the entire formula and tag regardless of masks", () => {
  for (const prose of ["PROBLEM STATEMENT", "according to", "is used:", "Été très", "tre\u0300s e\u0301leve\u0301", "при этом", "因此得到", "ここでは", "이 경우"]) {
    const box = [20, 20, 180, 40];
    const rows = [
      [prose, 20, 30], ["x+y", 100, 30, 15, "$x+y$"], ["(2.14)", 177, 30, 10],
    ];
    const run = masks => finishPdfPage(prepare(rows, [{ type: "formula", box }], [[0]], masks));
    const result = run([{ region: 0, box }]);
    assert.deepEqual(run([]), result);
    assert.equal(result.text, prose + "\nx+y\n(2.14)\n");
    assert.deepEqual(result.marks, [{ at: result.text.length, region: "r1", type: "formula", labels: ["2.14"] }]);
  }
});

test("Greek symbols do not count as prose", () => {
  const result = finishPdfPage(prepare([["αβ γδ εζ.", 20, 30]], [{ type: "formula", box: [20, 20, 180, 40] }]));
  assert.equal(result.text, "");
  assert.equal(result.marks.length, 1);
});

test("adjacent formulas share a mark until intervening body text, even in reverse detector order", () => {
  const rows = [["a", 10, 30], ["(1)", 85, 30], ["b", 10, 50], ["(2)", 85, 50],
    ["Then", 10, 70], ["c", 10, 90], ["(3)", 85, 90], ["d", 10, 130]];
  const regions = [130, 90, 50, 30].map(y => ({ type: "formula", box: [10, y - 10, 100, y + 5] }));
  const result = finishPdfPage(prepare(rows, regions, [[0], [1, 2, 3]]));
  assert.equal(result.text, "\nThen\n\n");
  assert.deepEqual(result.marks, [
    { at: 0, region: "r1", type: "formula", labels: ["1", "2"] },
    { at: 6, region: "r1", type: "formula", labels: ["3"] },
    { at: 7, region: "r2", type: "formula", labels: [] },
  ]);
});

test("larger caption lines reach the right table but stop before a paragraph break", () => {
  const line = (text, y, height = 10) => ({ text, baseline: [72, y], box: [72, y - height + 2, 540, y + 2] });
  const items = [line("Table 12: Random split", 467), line("test data", 480.5),
    line("and study data", 494), line("in this experiment.", 507.5),
    line("Table 13: Cancer-blind", 608), line("test data", 621.5),
    line("and study data", 635), line("in this experiment.", 648.5)];
  const blocks = [517, 658].map(top => ({ type: "table", members: [], box: [67, top, 545, top + 56] }));
  const { matches } = pdfCaptions(items, blocks, [], 7);
  assert.deepEqual(matches.map(group => group.map(c => c.label)), [["12"], ["13"]]);
  const below = [line("Table 5: Statistics", 710, 12), line("for each dataset.", 722, 12),
    line("The statistics are presented below.", 741, 13)];
  assert.deepEqual(pdfCaptions(below, [blocks[1]], [], 10).matches[0][0].indices, [0, 1]);
});

test("a table header cannot bring the preceding caption closer during matching", () => {
  const line = (text, y, height = 10) => ({ text, baseline: [72, y], box: [72, y - height + 2, 350, y + 2] });
  const items = [line("Table 1: Measured errors for both models", 113),
    line("Method    A    B    C    D    E    F    G", 128, 7),
    ...Array.from({ length: 6 }, (_, i) => line("Baseline    0.02    0.15    0.12", 136 + 8 * i, 7)),
    line("Table 2: Test errors.", 195)];
  const table = { type: "table", members: [0], box: [70, 122, 360, 184] };
  const { matches } = pdfCaptions(items, [table], [table], 7);
  assert.deepEqual(matches[0].map(c => c.label), ["2"]);
});

test("a caption above its table cannot reach through it to the table below", () => {
  const line = (text, y, height = 10) => ({ text, baseline: [72, y], box: [72, y - height + 2, 350, y + 2] });
  const rows = y => Array.from({ length: 7 }, (_, i) => line("Baseline    0.02    0.15    0.12", y + 14 + 8 * i, 7));
  const items = [line("Table 1: Training errors", 110), ...rows(110), line("Table 2: Test errors", 193), ...rows(193)];
  const tables = [110, 193].map((y, i) => ({ type: "table", members: [i], box: [70, y + 10, 360, y + 72] }));
  const { matches } = pdfCaptions(items, tables, tables, 7);
  assert.deepEqual(matches.map(group => group.map(c => c.label)), [["1"], ["2"]]);
});

test("a row shared with a table in the next column does not end a caption", () => {
  const line = (text, x, y, right) => ({ text, baseline: [x, y], box: [x, y - 8, right, y + 2] });
  const items = [line("Figure 1: Errors by dose.", 50, 100, 290), line("Lower is better.", 50, 112, 290),
    line("Error bars denote", 50, 124, 290), line("Method", 302, 124, 400), line("Ours", 302, 136, 400), line("95% intervals.", 50, 136, 200)];
  const regions = [{ type: "figure", box: [50, 20, 290, 85] }, { type: "table", box: [298, 114, 540, 200] }];
  const blocks = regions.map((r, i) => ({ ...r, members: [i] }));
  const { matches } = pdfCaptions(items, blocks, regions, 10);
  assert.deepEqual(matches[0][0].indices.map(i => items[i].text).filter(t => t !== "Method"),
    ["Figure 1: Errors by dose.", "Lower is better.", "Error bars denote", "95% intervals."]);
});

test("kept region text cannot restore clipped items or claim their caption", () => {
  const items = ["Table 4: Old", "clipped", "visible"].map((str, i) =>
    ({ str, width: 85, height: 10, transform: [10, 0, 0, 10, 20, 780 - i * 20], hasEOL: true }));
  const visible = items.map((t, i) => i === 2 ? t : { ...t, str: "" });
  const input = { page: { width: 600, height: 800 }, items: items.map(({ str }, i) =>
    ({ text: str, box: [20, 12 + i * 20, 105, 22 + i * 20], baseline: [20, 20 + i * 20] })) };
  const box = [10, 30, 120, 80];
  const block = { box, type: "table", members: [0], crop: { box } };
  const selection = {};
  const result = pdfRegionLines({ items, visible, display: visible }, input,
    { blocks: [block], regions: [block], masks: [] }, 10, selection);
  assert.deepEqual(selection.indices, [0, 1, 2]);
  assert.deepEqual(selection.input.items.map(t => t.text), ["", "", "visible"]);
  assert.deepEqual(result.lines.map(l => l.text).filter(Boolean), ["visible"]);
  assert.equal(result.lines.some(l => l.mark), false);
});

test("a raster table with only clipped text still gets an image and a mark", () => {
  const items = ["Old data", "Visible explanation."].map((str, i) =>
    ({ str, width: 85, height: 10, transform: [10, 0, 0, 10, 20, 760 - i * 80], hasEOL: true }));
  const visible = [{ ...items[0], str: "" }, items[1]];
  const input = { page: { width: 600, height: 800 }, items: items.map(({ str }, i) =>
    ({ text: str, box: [20, 32 + i * 80, 105, 42 + i * 80], baseline: [20, 40 + i * 80] })) };
  const box = [10, 30, 120, 80];
  const block = { box, type: "table", members: [0], crop: { box } };
  const result = finishPdfPage(pdfRegionLines({ items, visible, display: visible }, input,
    { blocks: [block], regions: [block], masks: [] }, 10));
  assert.equal(result.text.trim(), "Visible explanation.");
  assert.deepEqual(result.regions, [{ box, id: "r1", treatment: "image" }]);
  assert.deepEqual(result.marks, [{ at: 0, region: "r1", type: "table", labels: [] }]);
});

test("captions override the detector and survive overlapping masks, including split labels", () => {
  for (const [head, label] of [["Extended Data Figure ", "S2"], ["图 ", "3-2"], ["Fig. ", "A.1"]]) {
    const box = [20, 20, 250, 85];
    const page = prepare([["axis", 20, 30], ["12", 20, 60],
      [head, 20, 80], [label + ": Caption", 20 + head.length * 5, 80]],
    [{ type: "table", box }], [[0]], [{ region: 0, box }]);
    const result = finishPdfPage(page);
    assert.equal(result.marks[0].type, "figure");
    assert.equal(result.regions[0].treatment, "placeholder");
    assert.deepEqual(result.marks, [{ at: 0, region: "r1", type: "figure", labels: [label] }]);
    assert.equal(result.text, "\n" + head + "\n" + label + ": Caption");
  }
});

test("tables remove entire items by centre even with a partial mask", () => {
  const box = [10, 20, 200, 100];
  const result = finishPdfPage(prepare([["Table IV: Scores", 10, 15], ["a𝛼bc", 10, 60, 40, "$wrong$"]],
    [{ type: "figure", box }], [[0]], [{ region: 0, box: [25, 50, 45, 60] }]));
  assert.equal(result.text, "Table IV: Scores\n");
  assert.equal(result.marks[0].type, "table");
  assert.deepEqual(result.marks[0].labels, ["IV"]);
});

test("table and figure marks have their own types and positions but share one image", () => {
  const box = [20, 30, 240, 200];
  const result = finishPdfPage(prepare([
    ["Table 2: Scores", 20, 22], ["Data", 20, 70], ["Interlude", 290, 105],
    ["Axis", 20, 155], ["Figure 4: Plot", 20, 210],
  ], [{ type: "figure", box }], [[0]], [
    { region: 0, box: [20, 30, 240, 80] }, { region: 0, box: [20, 140, 240, 200] },
  ]));
  assert.equal(result.text, "Table 2: Scores\n\nInterlude\n\nFigure 4: Plot");
  assert.deepEqual(result.marks, [
    { at: 16, region: "r1", type: "table", labels: ["2"] },
    { at: 27, region: "r1", type: "figure", labels: ["4"] },
  ]);
  assert.deepEqual(result.regions, [{ id: "r1", box: [14, 24, 246, 206], treatment: "image" }]);
});

test("side-by-side captions each anchor in PDF order, even when the gutter is narrow", () => {
  const box = [10, 20, 160, 100];
  for (const type of ["figure", "table"]) {
    const name = type === "figure" ? "Figure" : "Table";
    const result = finishPdfPage(prepare([
      ["R", 95, 50], [name + " 6: Right", 90, 110, 70],
      ["L", 15, 50], [name + " 5: Left", 10, 110, 70],
    ], [{ type, box }], [[0]], [{ region: 0, box }]));
    assert.equal(result.regions.length, 1);
    assert.equal(result.text, "\n" + name + " 6: Right\n\n" + name + " 5: Left");
    assert.deepEqual(result.marks, [
      { at: 0, region: "r1", type, labels: ["6"] },
      { at: result.text.indexOf("\n\n") + 1, region: "r1", type, labels: ["5"] },
    ]);
  }
});

test("two stacked figures share their crop and keep both captions", () => {
  const box = [10, 20, 200, 210];
  const result = finishPdfPage(prepare([
    ["Axis", 15, 50], ["Figure 1: First", 15, 110], ["Axis", 15, 150], ["Figure 2: Second", 15, 220],
  ], [{ type: "figure", box }], [[0]], [{ region: 0, box }]));
  assert.equal(result.text, "\nFigure 1: First\n\nFigure 2: Second");
  assert.deepEqual(result.marks.map(m => [m.region, m.type, m.labels]),
    [["r1", "figure", ["1"]], ["r1", "figure", ["2"]]]);
});

test("the preceding table's caption does not make the next figure a shared crop", () => {
  const result = finishPdfPage(prepare([
    ["Scores", 20, 75], ["Table 2: Scores", 20, 110], ["Axis", 20, 155], ["Figure 4: Plot", 20, 210],
  ], [{ type: "table", box: [20, 30, 240, 100] }, { type: "figure", box: [20, 120, 240, 200] }]));
  assert.deepEqual(result.marks.map(m => m.labels), [["2"], ["4"]]);
  assert.deepEqual(result.regions.map(r => r.treatment), ["image", "placeholder"]);
});

test("figures preserve sentences, with a single mark directly before the caption", () => {
  const box = [10, 20, 200, 100];
  for (const sentence of ["The answer is still unknown.", "La réponse est très élevée.", "Это уже вполне верное решение.", "这是图内的完整句子。"]) {
    const result = finishPdfPage(prepare([[sentence, 30, 50], ["Figure 2.14: Test", 10, 115]],
      [{ type: "figure", box }], [[0]], [{ region: 0, box }]));
    assert.equal(result.text, sentence + "\n\nFigure 2.14: Test");
    assert.deepEqual(result.marks, [{ at: sentence.length + 1, region: "r1", type: "figure", labels: ["2.14"] }]);
  }
});

test("uncaptioned treatment keeps contents text, attaches raster tables and masked figures, and applies the area threshold", () => {
  const page = { width: 100, height: 100 };
  const figure = { type: "figure", box: [0, 0, 10, 21] };
  const table = { ...figure, type: "table" };
  assert.equal(defaultTreatment(table, null, false, true, page), "none");
  assert.equal(defaultTreatment(table, null, false, false, page), "image");
  assert.equal(defaultTreatment(figure, null, true, true, page), "image");
  assert.equal(defaultTreatment(figure, null, false, true, page), "placeholder");
  assert.equal(defaultTreatment({ ...figure, box: [0, 0, 10, 20] }, null, false, false, page), "none");
});

test("an empty block anchors after the nearest text above it in its own column", () => {
  const result = finishPdfPage(prepare([["Left", 10, 40], ["Right", 300, 50], ["Below", 10, 150]],
    [{ type: "table", box: [10, 60, 180, 140] }]));
  assert.equal(result.text, "Left\n\nRight\nBelow");
  assert.equal(result.marks[0].at, 5);
});

test("omitting references removes their regions without renumbering appendix regions for later page reads", () => {
  const page = prepare([["References", 10, 30], ["[1] Doe, 2002.", 10, 42], ["x", 20, 56],
    ["[2] Doe, 2003.", 10, 70], ["Appendix", 10, 95], ["f", 10, 115]], [
    { type: "formula", box: [10, 48, 90, 60] }, { type: "formula", box: [10, 105, 90, 125] },
  ]);
  const [visible] = omitPdfReferences([page]);
  const full = finishPdfPage(page, visible), single = finishPdfPage(page);
  assert.match(single.text, /Doe/);
  assert.doesNotMatch(full.text, /Doe/);
  assert.match(full.text, /Appendix/);
  assert.deepEqual(full.regions.map(r => r.id), ["r2"]);
  assert.deepEqual(full.marks.map(m => m.region), ["r2"]);
  assert.deepEqual(single.regions.map(r => r.id), ["r1", "r2"]);
  assert.deepEqual(single.marks.map(m => m.region), ["r1", "r2"]);
  assert.equal(full.marks[0].at, full.text.length);
  assert.equal(single.marks[1].at, single.text.length);
});

test("no-region text is unchanged", () => {
  const empty = prepare([["inter-", 10, 20], ["nal", 10, 32], ["", 0, 0]], []);
  assert.deepEqual(finishPdfPage(empty), { text: empty.text, regions: [], marks: [] });
});

test("overlapping members claim each item once and leave no duplicate marks for one block", () => {
  const box = [10, 20, 70, 40];
  const regions = [0, 1].map(() => ({ type: "table", box }));
  const result = finishPdfPage(prepare([["abcdef", 10, 30, 60]], regions, [[0, 1]], [
    { region: 0, box: [10, 20, 40, 40] }, { region: 1, box: [20, 20, 60, 40] },
  ]));
  assert.equal(result.text, "");
  assert.deepEqual(result.marks, [{ at: 0, region: "r1", type: "table", labels: [] }]);
});

test("a sentence mentioning a figure cannot label a table", () => {
  const box = [10, 20, 200, 100];
  const result = finishPdfPage(prepare([["Figure 3 shows changes.", 10, 110]], [{ type: "table", box }]));
  assert.equal(result.marks[0].type, "table");
  assert.deepEqual(result.marks, [{ at: 0, region: "r1", type: "table", labels: [] }]);
  assert.equal(result.text, "\nFigure 3 shows changes.");
});

test("an ignored logo cannot consume the first visible id or alter the text", () => {
  const result = finishPdfPage(prepare([["Body", 10, 30], ["f", 10, 100]], [
    { type: "figure", box: [10, 10, 20, 20] }, { type: "formula", box: [10, 90, 90, 110] },
  ]));
  assert.equal(result.text, "Body\n");
  assert.equal(result.marks[0].region, "r1");
  assert.equal(result.marks[0].type, "formula");
  assert.equal(result.regions.length, 1);
});

test("the centre decides membership, not a clipped prefix or right edge", () => {
  const box = [20, 20, 100, 90];
  const page = prepare([["Heading", 0, 40, 30], ["x", 90, 60, 20], ["inside", 10, 80, 20]],
    [{ type: "table", box }], [[0]], [{ region: 0, box }]);
  assert.equal(finishPdfPage(page).text, "Heading\nx\n");
});

test("exponents inside the crop follow their formula but nearby prose does not", () => {
  const page = prepare([["we derive", 20, 19], ["2", 95, 21], ["x", 90, 27], ["(3)", 210, 27]],
    [{ type: "formula", box: [80, 20, 150, 35] }]);
  const result = finishPdfPage(page);
  assert.equal(result.text, "we derive\n\n(3)");
  assert.deepEqual(result.marks[0].labels, []);
});

test("inline fractions above and below a display keep both halves even across the box edge", () => {
  const rows = [
    ["we have", 10, 20, 30], ["1", 50, 16], ["21", 48, 24], ["as required", 68, 20],
    ["n", 54, 28], ["∑", 54, 38], ["(3)", 140, 38],
    ["Thus", 10, 50], [">", 34, 50], ["7", 50, 46], ["5m", 48, 54], ["so", 68, 50],
  ];
  for (const angle of [0, Math.PI / 2]) {
    const result = finishPdfPage(prepare(rows, [{ type: "formula", box: [42, 26, 160, 44] }], [[0]], [], angle));
    assert.deepEqual(result.text.split(/\s+/), ["we", "have", "1", "21", "as", "required", "Thus", ">", "7", "5m", "so"]);
    assert.deepEqual(result.marks.map(m => m.labels), [["3"]]);
  }
});

test("an inline limit across the crop edge cannot undo a decision to keep the display", () => {
  const result = finishPdfPage(prepare([
    ["x+y", 80, 30], ["(3)", 145, 30],
    ["We use", 10, 50], ["∫", 45, 47], ["∞", 50, 47], ["for this", 65, 50],
  ], [{ type: "formula", box: [58, 20, 160, 40] }]));
  assert.deepEqual(result.text.trim().split(/\s+/), ["x+y", "(3)", "We", "use", "∫", "∞", "for", "this"]);
});

test("whole tables keep five words in one cell or a maskless text layer", () => {
  const box = [20, 20, 220, 120];
  for (const text of ["one two three four five", "关掉这盏灯", "Algorithm"]) {
    const result = finishPdfPage(prepare([["Table 2", 20, 12], [text, 20, 45], ["42", 20, 90]],
      [{ type: "table", box }], [[0]], text === "Algorithm" ? [] : [{ region: 0, box }]));
    assert.equal(result.text, "Table 2\n" + text + "\n42\n");
    assert.equal(result.marks[0].at, result.text.length);
    assert.equal(result.regions[0].treatment, "image");
  }
});

test("a label cannot be claimed twice and a right-column caption starts a new row segment", () => {
  const boxes = [20, 130].map(x => ({ type: "figure", box: [x, 20, x + 100, 100] }));
  const result = finishPdfPage(prepare([["left column", 20, 110, 100], ["Figure 3: Right", 130, 110]], boxes));
  assert.equal(result.marks.filter(m => m.labels.includes("3")).length, 1);
  assert.equal(result.text, "left column\n\nFigure 3: Right");
  const shared = finishPdfPage(prepare([["Figure 8: Both panels", 20, 110, 210]], boxes));
  assert.equal(shared.marks.filter(m => m.labels.includes("8")).length, 1);
});

test("empty crops anchor after the complete source line", () => {
  const result = finishPdfPage(prepare([["Algorithm ", 10, 30, 60, undefined, false], ["Title", 75, 30]],
    [{ type: "table", box: [10, 60, 65, 110] }]));
  assert.equal(result.text, "Algorithm Title\n");
  assert.equal(result.marks[0].at, result.text.length);
});

test("a dropped line breaks a previously valid hyphen join, even with the mark elsewhere", () => {
  const box = [10, 36, 250, 46];
  const page = prepare([["sum-", 10, 30, 100], ["mary", 10, 42], ["which", 10, 54], ["Figure 4: Plot", 10, 80]],
    [{ type: "figure", box }], [[0]], [{ region: 0, box }]);
  assert.equal(finishPdfPage(page).text, "sum-\nwhich\n\nFigure 4: Plot");
});

test("body text outside the member survives a wider screenshot and partial masks", () => {
  const box = [10, 20, 100, 80];
  const result = finishPdfPage(prepare([["x", 30, 35], ["12", 50, 60], ["left column continues", 90, 70, 150]],
    [{ type: "table", box }], [[0]], [{ region: 0, box: [10, 20, 40, 40] }]));
  assert.equal(result.text, "\nleft column continues");
});

test("sentence-bearing uncaptioned figures keep text and do not attach an image", () => {
  const box = [20, 20, 250, 120];
  const result = finishPdfPage(prepare([["These five words stay together", 30, 50], ["axis", 30, 90]],
    [{ type: "figure", box }], [[0]], [{ region: 0, box }]));
  assert.equal(result.text, "These five words stay together\naxis\n");
  assert.equal(result.regions[0].treatment, "placeholder");
});

test("two boxes competing for one caption cannot strand a second available caption", () => {
  const result = finishPdfPage(prepare([["Table 1", 30, 15], ["Table 2", 30, 110]], [
    { type: "figure", box: [10, 25, 150, 102] }, { type: "table", box: [10, 120, 150, 210] },
  ]));
  assert.deepEqual(result.marks.map(m => m.labels), [["1"], ["2"]]);
  assert.deepEqual(result.regions.map(r => r.treatment), ["image", "image"]);
});

test("a continuous row crossing a box edge cannot lose just its first item", () => {
  const box = [10, 40, 65, 90];
  const result = finishPdfPage(prepare([["Start ", 10, 60, 50, undefined, false], ["here", 64, 60, 30]],
    [{ type: "table", box }], [[0]], [{ region: 0, box }]));
  assert.equal(result.text, "Start here\n");
  assert.deepEqual(result.regions, []);
});

test("a slightly skewed run stays on its line across a box edge", () => {
  const box = [10, 40, 65, 90];
  const result = finishPdfPage(prepare([
    ["Start ", 10, 60, 50, undefined, false], ["here", 64, 60, 30, undefined, true, 0.004],
    ["Other line", 10, 120, 50],
  ], [{ type: "table", box }], [[0]], [{ region: 0, box }]));
  assert.ok(result.text.includes("Start here"));
  assert.deepEqual(result.regions, []);
});

test("one caption above and one below resolve in their own columns", () => {
  const result = finishPdfPage(prepare([["Figure 2: Left", 20, 100, 95], ["Table 1: Right", 127, 100, 95]],
    [{ type: "figure", box: [125, 105, 230, 190] }, { type: "table", box: [15, 20, 118, 90] }]));
  assert.deepEqual(result.marks.map(m => [m.type, m.labels]), [["figure", ["2"]], ["table", ["1"]]]);
  assert.deepEqual(result.regions.map(r => r.treatment), ["placeholder", "image"]);
});

test("an overlapping brace extending past the crop keeps the complete last formula row", () => {
  const page = prepare([["⎪", 24, 26, 6], ["⎩", 24, 34, 6], ["x", 36, 34]],
    [{ type: "formula", box: [32, 30, 120, 48] }]);
  const result = finishPdfPage(page);
  assert.equal(result.text, page.text.replace(/\n*$/, "") + "\n");
  assert.equal(result.marks[0].at, result.text.length);
});

test("a raised prime touching prose stays with its base, while a formula still takes its limit", () => {
  const box = [20, 20, 160, 40];
  const result = finishPdfPage(prepare([
    ["n", 54, 21], ["∑", 54, 34], ["(3)", 150, 34],
    ["where x", 20, 52, 40, undefined, false], ["′", 60, 47, 3],
  ], [{ type: "formula", box }]));
  assert.equal(result.text, "\nwhere x′");
  assert.deepEqual(result.marks[0].labels, ["3"]);
});

test("crossing either end of a restored expression restores every source item exactly once", () => {
  const { placeFormulas } = require("../src/quick-ask/pdf-math-items");
  const items = ["x", "2", "z"].map((str, i) => ({
    str, fontName: "f", width: 5, height: 10, transform: [10, 0, 0, 10, 20 + i * 5, 760], hasEOL: i === 2,
  }));
  const glyphs = items.map(({ str }, index) => ({ index, char: str, text: str, fontId: "f", x: 20 + index * 5, y: 760 }));
  items[1].str += " ";
  const display = placeFormulas(items, glyphs, [
    { glyphs: glyphs.slice(0, 2), latex: "x^2" }, { glyphs: glyphs.slice(2), latex: "z" },
  ]);
  assert.equal(display[0].str, "$x^2$");
  const input = { page: { width: 600, height: 800 }, items: items.map(({ str }, i) =>
    ({ text: str, box: [20 + i * 5, 32, 25 + i * 5, 42], angle: 0, baseline: [20 + i * 5, 40] })) };
  for (const x of [20, 25]) {
    const box = [x, 30, x + 5, 42], region = { type: "table", box };
    const prepared = pdfRegionLines({ items, display }, input, {
      regions: [region], blocks: [{ ...region, members: [0], crop: { box } }], masks: [],
    }, 10);
    assert.equal(finishPdfPage(prepared).text, "x2 $z$\n");
  }
});

test("punctuation, single letters, row breaks and column gaps cannot make five words", () => {
  const box = [10, 20, 280, 150];
  for (const rows of [
    [["Smith et al.", 20, 30]], [["one two X three four", 20, 30]],
    [["one two three", 20, 30], ["four five", 20, 44]],
    [["one two three", 20, 30], ["four five", 160, 30]],
    [["中文", 20, 30], ["分两栏", 160, 30]],
  ]) {
    const result = finishPdfPage(prepare(rows, [{ type: "table", box }], [[0]], [{ region: 0, box }]));
    assert.equal(result.text, "");
    assert.equal(result.regions[0].treatment, "image");
  }
});

test("touching formulas share the decision to remove or keep, including a chain of three", () => {
  const regions = [10, 30, 50].map(x => ({ type: "formula", box: [x, 20, x + 20, 40] }));
  for (const last of ["c", "we obtain"]) {
    const result = finishPdfPage(prepare([["a", 10, 30, 18], ["b", 30, 30, 18], [last, 50, 30, 18]],
      regions, [[0, 1, 2]]));
    assert.equal(result.text, last === "c" ? "" : "a\nb\nwe obtain\n");
  }
});

test("region ids follow final line order when a before mark overtakes an after mark", () => {
  const result = finishPdfPage(prepare([
    ["we obtain", 20, 40, 60, undefined, false], ["x", 210, 40],
  ], [
    { type: "formula", box: [10, 30, 100, 50] },
    { type: "formula", box: [200, 30, 260, 50] },
  ]));
  assert.equal(result.text, "\nwe obtain\n");
  assert.deepEqual(result.marks.map(m => m.region), ["r1", "r2"]);
  assert.deepEqual(result.regions.map(r => [r.id, r.box[0]]), [["r1", 194], ["r2", 4]]);
});

test("a sum and its upper limit on a body line are not part of the display above", () => {
  const page = prepare([["a+b", 30, 28], ["where we sum", 20, 52, 65, undefined, false],
    ["∑", 88, 48, 8, undefined, false], ["n", 96, 48, 5]],
  [{ type: "formula", box: [20, 20, 140, 40] }]);
  assert.equal(finishPdfPage(page).text, "\nwhere we sum∑n");
});

test("a rotated line crossing a box stays intact in either direction", () => {
  const box = [10, 30, 60, 60];
  for (const angle of [Math.PI / 2, -Math.PI / 2]) {
    const result = finishPdfPage(prepare([["Start ", 10, 45, 45, undefined, false], ["here", 58, 45]],
      [{ type: "table", box }], [[0]], [{ region: 0, box }], angle));
    assert.equal(result.text, "Start here\n");
    assert.deepEqual(result.regions, []);
  }
});

test("rotated captions and adjacent cell words follow their common baseline", () => {
  const box = [10, 40, 225, 100];
  for (const angle of [0, Math.PI / 2, -Math.PI / 2]) {
    for (const y of [60, 74]) {
      const page = prepare([["Table 8: Values", 10, 35], ["one two", 20, 60, 40], ["three four five", 63, y]],
        [{ type: "figure", box }], [[0]], [{ region: 0, box }], angle);
      const result = finishPdfPage(page);
      assert.deepEqual(result.marks[0].labels, ["8"]);
      assert.equal(result.marks[0].type, "table");
      assert.equal(result.text.includes("one two"), y === 60);
    }
  }
});

test("non-Greek scripts count as words in formulas and tables", () => {
  const box = [10, 20, 280, 90];
  for (const text of ["هذه جملة كاملة من خمس كلمات", "यह वाक्य बहुत साफ लिखा गया"]) {
    for (const type of ["table", "formula"]) {
      const result = finishPdfPage(prepare([[text, 20, 40]], [{ type, box }], [[0]], [{ region: 0, box }]));
      assert.match(result.text, new RegExp(text));
    }
  }
  const result = finishPdfPage(prepare([["αβ γδ εζ ηθ ικ", 20, 40]], [{ type: "table", box }], [[0]], [{ region: 0, box }]));
  assert.equal(result.text, "");
});

test("a sideways column of individual characters counts along the baseline", () => {
  const box = [10, 40, 120, 100];
  const rows = Array.from("这是一个表", (char, i) => [char, 20 + 10 * i, 60, 10, undefined, i === 4]);
  const page = prepare(rows, [{ type: "table", box }], [[0]], [{ region: 0, box }], Math.PI / 2);
  assert.equal(finishPdfPage(page).text.trim(), "这是一个表");
});

test("the last citation can disappear entirely into a region before document omission", () => {
  const box = [10, 50, 150, 63];
  const page = prepare([["References", 10, 30], ["[1] Doe, 2002.", 10, 42], ["[2] Doe, 2003.", 10, 56],
    ["Appendix", 10, 85], ["x", 10, 110]], [
    { type: "table", box }, { type: "formula", box: [10, 100, 110, 120] },
  ], [[0], [1]], [{ region: 0, box }]);
  const [visible] = omitPdfReferences([page]);
  const full = finishPdfPage(page, visible), single = finishPdfPage(page);
  assert.doesNotMatch(full.text, /Doe/);
  assert.match(full.text, /Appendix/);
  assert.deepEqual(full.regions.map(r => r.id), ["r2"]);
  assert.deepEqual(full.marks.map(m => m.region), ["r2"]);
  assert.deepEqual(single.marks.map(m => m.region), ["r1", "r2"]);
});

test("textless formula members get their own mark only across intervening prose", () => {
  const regions = [30, 100].map(y => ({ type: "formula", box: [20, y - 10, 180, y + 5] }));
  for (const middle of [[], [["Then we have", 20, 70]]]) {
    const page = prepare([["x", 20, 30], ...middle], regions, [[0, 1]]);
    const result = finishPdfPage(page);
    assert.equal(result.regions.length, 1);
    assert.deepEqual(result.marks.map(m => m.region), middle.length ? ["r1", "r1"] : ["r1"]);
    if (middle.length) assert.equal(result.text, "\nThen we have\n");
  }
});

test("detached numbers use the nearest formula in the crop but citations stay in prose", () => {
  const crop = [10, 10, 260, 180];
  const regions = [30, 130].map(y => ({ type: "formula", crop, box: [20, y - 10, 170, y + 5] }));
  for (const angle of [0, Math.PI / 2, -Math.PI / 2]) {
    const page = prepare([["x", 20, 30], ["(13)", 230, 54], ["from ", 180, 80, 45, undefined, false],
      ["(3)", 226, 80], ["y", 20, 130], ["(28)", 230, 159]], regions, [[0, 1]], [], angle);
    const result = finishPdfPage(page);
    assert.equal(result.text, "\nfrom (3)\n");
    assert.deepEqual(result.marks.map(m => m.labels), [["13"], ["28"]]);
  }
});

test("round only the returned crop coordinates", () => {
  const crop = [0.1234, 17.987, 201.234, 69.997], box = [10, 20, 180, 60];
  const result = finishPdfPage(prepare([["x", 30, 30]], [{ type: "formula", box, crop }]));
  assert.deepEqual(result.regions[0].box, [0.12, 17.99, 201.23, 70]);
  assert.equal(crop[0], 0.1234);
});

test("two restored expressions sharing an item must also restore the far endpoint", () => {
  const { placeFormulas } = require("../src/quick-ask/pdf-math-items");
  const items = ["x", "2 y", "3"].map((str, i) => ({
    str, fontName: "f", width: 5, height: 10, transform: [10, 0, 0, 10, 20 + i * 10, 760], hasEOL: i === 2,
  }));
  const glyphs = Array.from("x2y3", (char, index) =>
    ({ index, char, text: char, fontId: "f", x: [20, 30, 35, 40][index], y: 760 }));
  const display = placeFormulas(items, glyphs, [
    { glyphs: glyphs.slice(0, 2), latex: "x^2" }, { glyphs: glyphs.slice(2), latex: "y^3" },
  ]);
  assert.deepEqual(display.map(item => item.str), ["$x^2$", " $y^3$", ""]);
  const input = { page: { width: 600, height: 800 }, items: items.map(({ str }, i) =>
    ({ text: str, box: [20 + i * 10, 32, 25 + i * 10, 42], angle: 0, baseline: [20 + i * 10, 40] })) };
  const box = [20, 30, 25, 42], region = { type: "table", box };
  const page = pdfRegionLines({ items, display }, input, {
    regions: [region], blocks: [{ ...region, members: [0], crop: { box } }], masks: [],
  }, 10);
  assert.equal(finishPdfPage(page).text, "x2 y3\n");
});

test("suppress uncertain table numbers only with a majority of at least five lower captions", () => {
  const { resolveTableLabels } = require("../src/quick-ask/pdf-regions");
  const table = (n, y) => prepare([["Table " + n + ": Data", 20, y], ["A B", 20, 70]],
    [{ type: "table", box: [15, 50, 150, 95] }]);
  const upper = table(1, 40);
  const original = finishPdfPage(upper);
  const lower = Array.from({ length: 5 }, (_, i) => table(i + 2, 110));
  resolveTableLabels([upper, ...lower.slice(0, 4)]);
  assert.deepEqual(finishPdfPage(upper).marks[0].labels, ["1"]);
  resolveTableLabels([upper, ...lower, ...Array.from({ length: 4 }, (_, i) => table(i + 7, 40))]);
  assert.deepEqual(finishPdfPage(upper).marks[0].labels, ["1"]);
  resolveTableLabels([upper, ...lower]);
  assert.deepEqual(original.marks[0].labels, ["1"]);
  const result = finishPdfPage(upper);
  assert.deepEqual(result.marks[0].labels, []);
  assert.match(result.text, /Table 1: Data/);
  assert.equal(result.regions[0].treatment, "image");
  assert.deepEqual(finishPdfPage(lower[0]).marks[0].labels, ["2"]);
});

test("single-page reads respect an unnumbered table at the same stored box", () => {
  const { numberPage, pageNumbers } = require("../src/quick-ask/pdf-region-index");
  const page = finishPdfPage(prepare([["Table 1: Example", 20, 40]], [{ type: "table", box: [15, 50, 150, 95] }]));
  const known = new Map([["r1", { type: "table", labels: [], box: page.regions[0].box }]]);
  const reread = numberPage(page, pageNumbers([], known), "a.pdf", known);
  assert.deepEqual(reread.marks[0].labels, []);
  assert.deepEqual(page.marks[0].labels, ["1"]);
});
