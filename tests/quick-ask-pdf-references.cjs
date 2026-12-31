// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pdfItemLines, omitPdfReferences } = require("../src/quick-ask/pdf-text");

function page(number, ...rows) {
  const items = rows.map(([str, fontName = "body", height = 10, x = 20, y], i) =>
    ({ str, fontName, height, width: 120, transform: [height, 0, 0, height, x, y ?? 700 - 12 * i], hasEOL: true }));
  return { number, kind: "text", lines: pdfItemLines(items) };
}

const heading = ["References", "section", 12];
const first = ["[1] A. One. 2020. A study."];
const last = ["[3] C. Three. 2022. Another study."];

test("a distinct level spans a page, a column and a split entry, up to the next peer", () => {
  const pages = [
    page(9, ["Conclusion."], heading, first, ["[2] B. Two. In Proceedings of"]),
    page(10, ["the annual meeting, 2021."], ["[3] C. Three."], ["In Proceedings of", "body", 10, 260, 730],
      ["the third meeting, 2022.", "body", 10, 260, 718], ["More data", "section", 12], ["[4] Retain this 2023 example."]),
  ];
  const visible = omitPdfReferences(pages);
  assert.deepEqual(visible[0].map(l => l.text), ["Conclusion.", "[References, pages 9-10: call read-pdf-pages to read them]"]);
  assert.deepEqual(visible[1].slice(1), pages[1].lines.slice(4));
  assert.equal(pages[1].lines[0].text, "the annual meeting, 2021.");
});

test("matching just the size or the font in an entry does not close the section", () => {
  for (const [font, size] of [["section", 10], ["body", 12]]) {
    const p = page(1, heading, first, ["[2] A. Two, 2021."], ["Journal of Examples", font, size, 35], last);
    assert.deepEqual(omitPdfReferences([p])[0].map(l => l.text), ["[References, page 1: call read-pdf-pages to read them]", ""]);
  }
});

test("widely spaced and split-digit citations need corroboration, contents and lists do not qualify", () => {
  for (const label of ["[1]", "[ I ]"]) {
    const p = page(1, heading, [label + " A. One. A study."], ["Press, 1 992.", "body", 10, 35, 670],
      ["[2] B. Two. In Proceedings of the meeting, 1995."]);
    assert.match(omitPdfReferences([p])[0][0].text, /^\[References, page 1:/);
  }
  for (const rows of [[["1. A photo."], ["2. A dog."]], [["An explanation."], ["Appendix"], first]]) {
    const p = page(1, heading, ...rows);
    assert.equal(omitPdfReferences([p])[0], p.lines);
  }
});

test("unknown or indistinguishable levels retain the existing conservative stop", () => {
  for (const title of [["References"], ["References", null, 12]]) {
    const p = page(1, title, first, last);
    assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(2));
  }
});

test("a cover, a floating figure, a biography or another section before a peer survives", () => {
  for (const tail of [
    [["A new study", "title", 16], ["Supplementary material"], ["Contents"], ["[4] A. Example 2024."]],
    [["Model Score"], ["Sample 0.5"], ["Table 1: Data from 2023."]],
    [["score"], ["Figure 2: Overview."], ["A caption in 2024."]],
    [["Alice Example received her Ph.D. in 2024."], ["Her interests include design."]],
    [["Acknowledgements", "subtitle"], ["We thank our 2024 supporters."]],
    [["Appendix B", "subtitle"], ["[4] A. Example 2024."]],
  ]) {
    const p = page(1, heading, first, last, ...tail, ["Details", "section", 12]);
    assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(3));
  }
});

test("an identifiable float stays between omitted entries, with just one marker", () => {
  const p = page(2, heading, first, ["A B C"], ["Figure 1: Values in 2024."], ["Caption continued."],
    ["[2] B. Two. 2021."], last, ["Appendix"]);
  const [visible] = omitPdfReferences([p]);
  assert.deepEqual(visible.map(l => l.text), [
    "[References, page 2: call read-pdf-pages to read them]", "A B C", "Figure 1: Values in 2024.",
    "Caption continued.", "Appendix", "",
  ]);
});

test("an unnumbered list ends after the last hanging link, before prose citing a year", () => {
  const p = page(2, heading, ["Smith, A. 2020. One."], ["Jones, B. 2023. Two. https:"],
    ["//example.org", "body", 10, 30], ["Alice Jones received her doctorate in 2024.", "body", 10, 20, 600]);
  assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(4));
});

test("a numbered peer or an appendix in a different style may contain its own citations", () => {
  for (const row of [["2. Methods", "section", 12], ["A Extended results", "subtitle", 11], ["A. Proof", "body"]]) {
    const p = page(2, heading, first, row, ["We compare two models."], last);
    assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(2));
  }
});

test("prose mentioning a year is not another unnumbered entry", () => {
  const p = page(4, heading, ["Smith, A. 2020. One."], ["Jones, B. 2021. Two."],
    ["Additional Experiments", "subtitle", 11], ["We follow Chen (2022) and compare both models."]);
  assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(3));
});

test("a separate heading in a new style stops the backward search before author-like prose", () => {
  const entries = [["Smith, A. 2020. One."], ["Jones, B. 2021. Two."]];
  const title = ["Additional Experiments", "subtitle", 11, 90];
  const prose = ["In Table 3 we compare with Smith (2021)."];
  const p = page(4, heading, ...entries, title, prose);
  assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(3));
});

test("a journal line in a previously used entry style does not bound the backward search", () => {
  const p = page(4, heading, first, ["Journal of Data", "journal", 11, 35],
    ["[2] B. Two. 2021."], ["Journal of Examples", "journal", 11, 35],
    ["In Proceedings of the annual meeting.", "body", 10, 35], last);
  assert.deepEqual(omitPdfReferences([p])[0].map(l => l.text), ["[References, page 4: call read-pdf-pages to read them]", ""]);
});

test("a styled list keeps the projected marks of a floating table and the appendix", () => {
  const p = page(1, heading, first, ["Table 2: Values."], last, ["Appendix"]);
  p.originalLines = p.lines.map((l, start) => ({ ...l, start }));
  p.lines = p.originalLines.map(({ start }) => ({ text: "", start, mark: { region: "r" + start } }));
  const [visible] = omitPdfReferences([p]);
  assert.deepEqual(visible.map(l => l.mark?.region), [undefined, "r2", "r4", "r5"]);
});

test("a new level can use numbers but an emphasized bracketed citation is not a heading", () => {
  const p = page(1, heading, first, ["[2] B. Two. 2021.", "section", 12], last, ["2. Methods", "section", 12]);
  assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(4));
});

test("the last citation can finish in a new column or on another page without repeating its year", () => {
  const continued = ["the annual meeting.", "body", 10, 260, 740];
  const entry = ["[2] Example, B. 2024. In Proceedings of"];
  for (const pages of [
    [page(1, heading, first, entry, continued, ["Appendix"])],
    [page(1, heading, first, entry), page(2, continued, ["Appendix"])],
  ]) {
    const visible = omitPdfReferences(pages);
    assert.equal(visible[0][0].text, "[References, " + (pages.length === 1 ? "page 1" : "pages 1-2") +
      ": call read-pdf-pages to read them]");
    assert.deepEqual(visible.at(-1).slice(1).map(l => l.text), ["Appendix", ""]);
  }
});
