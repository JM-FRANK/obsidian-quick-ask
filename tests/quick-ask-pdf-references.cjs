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

test("small numbered footnotes survive a page break inside the bibliography", () => {
  const p = page(1, heading, first, ["2Author, A. 2022. Study.", "body", 8],
    ["2022.10011808.", "body", 8], ["20正文说明", "note", 8, 21, 80], ["21http://example.org", "note", 8, 21, 70], ["1"]);
  const visible = omitPdfReferences([p, page(2, last)]);
  assert.deepEqual(visible[0].slice(1), p.lines.slice(4, 6));
  assert.ok(visible[1].every(l => !l.text));
});

test("headed references keep footnotes at both a column break and a page break", () => {
  for (const title of ["References", "R E F E R E N C E S"]) {
    const rows = [["We excluded the control arm.¹", "body", 10, 62, 265], [title, "head", 11, 62, 238],
      ["[1] A. Shah, Phys. Rev. A 20, 15 (2024).", "main", 9, 62, 215],
      ["[2] B. Smith, Science 212, 3 (2020).", "main", 9, 62, 204],
      ["1Only the high-dose group was included.", "main", 8, 62, 165],
      ["[3] P. Lee, Science 42, 13 (2019).", "main", 9, 317, 740],
      ["[4] R. Brown, Nature 42, 15 (2018).", "main", 9, 317, 729]];
    const p = page(8, ...rows);
    const [left] = omitPdfReferences([p]);
    assert.deepEqual(left.map(l => l.text), [p.lines[0].text, "[References, page 8: call read-pdf-pages to read them]",
      p.lines[4].text, ""]);
    const q = page(8, ...rows, ["2See the protocol.", "main", 8, 317, 80]);
    const [both] = omitPdfReferences([q, page(9, ["[5] J. Lee, Science 12 (2023).", "main", 9])]);
    assert.deepEqual(both.slice(2), [q.lines[4], q.lines[7]]);
  }
});

test("a footnote link that differs from an earlier one only in digits is no running footer", () => {
  const note = n => ["3https://indico.example/event/" + n + "/", "note", 8, 20, 60];
  const body = Array.from({ length: 5 }, (_, i) => ["Body line " + "abcde"[i] + "."]);
  const [, visible] = omitPdfReferences([page(1, ...body, note(1586571)),
    page(2, ...body.map(([t]) => ["More " + t]), heading, first, note(1642882)), page(3, last)]);
  assert.ok(visible.some(l => l.text.includes("1642882")));
});

test("a fraction inside a footnote is not a column break", () => {
  const p = page(1, heading, first, ["1We define odds as", "note", 8, 20, 162], ["p", "note", 6, 145, 166],
    ["1 - p", "note", 6, 145, 159], ["for treated patients only.", "note", 8, 270, 165]);
  const [visible] = omitPdfReferences([p, page(2, last)]);
  assert.match(visible.map(l => l.text).join(" "), /for treated patients only/);
});

test("the first footnote number protects the entire smaller block, including wrapped lines", () => {
  const p = page(1, heading, first, ["20The 2019 release is described", "note", 8, 21, 90],
    ["in the documentation.", "note", 8, 21, 80], ["21Code is available at", "note", 8, 21, 70],
    ["https://example.org/code", "note", 8, 21, 60]);
  const [visible] = omitPdfReferences([p, page(2, last)]);
  assert.deepEqual(visible.slice(1), p.lines.slice(2, 6));
});

test("spaced and traditional headings and author-year keys stop before the appendix", () => {
  for (const title of ["参 考 文 献", "參考文獻", "R E F E R E N C E S", "References"]) {
    const p = page(1, [title, "section", 12], ["[BJ20] H. Blum, A study (2020)."],
      ["[Che08] I. Chen, A paper (2008)."], ["Appendix"], ["More data."]);
    assert.deepEqual(omitPdfReferences([p])[0].slice(1), p.lines.slice(3));
  }
});

test("a headingless bibliography leaves explanatory notes and the material after it", () => {
  const entries = Array.from({ length: 12 }, (_, i) => ["[" + (i + 1) + "] A. Author, Journal 12, 1 (2020)."]);
  entries[5] = ["[6] For example, consider this equation."];
  const p = page(1, ["See [2] and [3]."], ...entries, ["End Matter"], ["Keep this paragraph."]);
  const [visible] = omitPdfReferences([p]);
  assert.deepEqual(visible.map(l => l.text), ["See [2] and [3].", "[References, page 1: call read-pdf-pages to read them]",
    entries[5][0], "End Matter", "Keep this paragraph.", ""]);
});

test("consecutive body lists with years and citations do not start a bibliography", () => {
  for (const text of ["Step", "Question", "Theorem", "Our contribution", "Example prompt", "A. What happened"]) {
    const p = page(1, ["See [2] and [3]."], ["[1] A. Author, Journal 12, 1 (2020)."], ...Array.from({ length: 19 }, (_, i) =>
      ["[" + (i + 2) + "] " + text + " in 2020, according to Smith (2021)?"]));
    assert.equal(omitPdfReferences([p])[0], p.lines);
  }
});

test("even a list of bibliography examples needs earlier citations in the paper", () => {
  const p = page(1, ["See [2]."], ...Array.from({ length: 12 }, (_, i) =>
    ["[" + (i + 1) + "] A. Author, Journal 12, 1 (2020)."]));
  assert.equal(omitPdfReferences([p])[0], p.lines);
});

test("citation-shaped prompts and examples inside prose are retained", () => {
  const entries = Array.from({ length: 12 }, (_, i) => ["[" + (i + 1) + "] A. Author, Journal 12, 1 (2020)."]);
  for (const rows of [[["Appendix B. Prompts"], ...entries], [...entries, ["Our evaluation continues."]]]) {
    const p = page(1, ["Compare [1] and [2]."], ...rows);
    assert.equal(omitPdfReferences([p])[0], p.lines);
  }
});

test("an unpunctuated last reference cannot absorb prose in a new column or page", () => {
  const rows = [["See [2] and [3]."], ...Array.from({ length: 10 }, (_, i) =>
    ["[" + (i + 1) + "] A. Author, A study (2020)."])];
  for (const source of ["(2020)", "arXiv:2101.00001", "https://doi.org/10.1000/182"]) {
    const last = ["[11] B. Author, A study, " + source];
    const prose = ["All authors discussed the results.", "body", 10, 260, 740];
    for (const pages of [
      [page(1, ...rows, last, prose, ["Appendix A"])],
      [page(1, ...rows, last), page(2, prose, ["They wrote the paper together."])],
    ]) {
      assert.deepEqual(omitPdfReferences(pages), pages.map(p => p.lines));
    }
  }
});

test("a paragraph gap after a DOI keeps the entire headingless list and indented prose", () => {
  const rows = [["See [2] and [3]."], ...Array.from({ length: 10 }, (_, i) =>
    ["[" + (i + 1) + "] A. Author, A study (2020).", "body", 9, 317, 243 - i * 12]),
    ["[11] B. Author, Review B 13 (1976). doi:10.1103/PhysRevB.13.316.", "body", 9, 317, 123]];
  const list = page(11, ...rows);
  assert.match(omitPdfReferences([list])[0][1].text, /^\[References,/);
  const p = page(11, ...rows, ["The data exclude all failed runs.", "body", 9, 327, 95]);
  assert.equal(omitPdfReferences([p])[0], p.lines);
});

test("a later number confirms a middle reference continued across a page break", () => {
  const p = page(1, ["See [2] and [3]."], ["[1] A. Author, A study, arXiv:2101.00001"]);
  const q = page(2, ["revised edition."], ...Array.from({ length: 10 }, (_, i) =>
    ["[" + (i + 2) + "] B. Author, Journal (2021)."]));
  const visible = omitPdfReferences([p, q]);
  assert.match(visible[0][1].text, /^\[References, pages 1-2:/);
  assert.ok(visible[1].every(l => !l.text));
});
