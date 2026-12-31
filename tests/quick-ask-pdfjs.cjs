// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { openDocument, viewer } = require("../src/quick-ask/pdfjs/index");

test("Quick Ask uses pdf.js only inside the adapter and pinned 008", () => {
  const root = path.join(__dirname, "../src/quick-ask");
  const internals = /\b(?:getDocument|getPage|numPages|getOutline|getDestination|getPageIndex|getTextContent|getViewport|getOperatorList|OPS|AnnotationMode|commonObjs|fnArray|argsArray|normalizeUnicode|imageCoordinates|PasswordException|InvalidPDFException)\b/;
  const viewerDom = /\b(?:markedContent|endOfContent|textLayer|pageNumber|data-page-number)\b|["'`]\.page\b/;
  for (const file of fs.readdirSync(root, { recursive: true })) {
    const name = file.replaceAll(path.sep, "/");
    if (!/\.[cm]?js$/.test(name) || name.startsWith("pdfjs/") || name === "pdf-layout-008/index.mjs") continue;
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, internals, name);
    assert.doesNotMatch(source, viewerDom, name);
    assert.doesNotMatch(source, /require\(["']\.\/pdfjs\/(?!index["'])/, name);
  }
});

test("a text layer without a page number still identifies a PDF drag target", () => {
  const page = { dataset: {}, querySelector: selector => selector === ".textLayer" ? {} : null };
  const target = { nodeType: 3, parentElement: { closest: selector => selector === ".page" ? page : null } };
  assert.equal(viewer.isPdfTarget(target), true);
  assert.equal(viewer.numberedPageAt(target), null);
  page.dataset.pageNumber = "7";
  assert.equal(viewer.numberedPageAt(target), page);
});

test("viewer spans skip empty items but keep spaces and runs omitted by layout", () => {
  const items = ["", "one", " ", "", "two", "three"].map(str => ({ str }));
  assert.deepEqual(viewer.spanLengths(items), [3, 1, 3, 5]);
  assert.deepEqual(viewer.spanRuns(items, [1, 5]), [0, null, null, 1]);
});

test("opening uses the viewer's local assets and retains font encodings", async () => {
  const pdf = await openDocument(Uint8Array.of(1), async () => ({
    getDocument(options) {
      assert.deepEqual(options, {
        data: Uint8Array.of(1), fontExtraProperties: true, cMapPacked: true,
        cMapUrl: "/lib/pdfjs/cmaps/", standardFontDataUrl: "/lib/pdfjs/standard_fonts/",
        wasmUrl: "/lib/pdfjs/wasm/", iccUrl: "/lib/pdfjs/iccs/",
      });
      return { promise: Promise.resolve({ numPages: 2 }), destroy() {} };
    },
  }));
  assert.equal(pdf.totalPages, 2);
  assert.ok(!("document" in pdf || "pdfjs" in pdf));
  await pdf.release();
});

test("one visit shares operators across visibility, fonts and glyphs and releases on failure", async t => {
  const font = { name: "ABCDEF+Times", differences: { 12: "fi" } };
  const waited = [];
  const cleanup = t.mock.fn();
  const operators = t.mock.fn(async () => ({
    fnArray: [1, 2, 3],
    argsArray: [["f", 10], [1, 0, 0, 1, 20, 40], [[{ unicode: "ﬁ", originalCharCode: 12, width: 500 }]]],
  }));
  const page = {
    getTextContent: async () => ({ items: [{ str: "fi", fontName: "f" }] }),
    getOperatorList: operators,
    commonObjs: { has: () => true, get(id, ready) {
      if (!ready) return font;
      waited.push(id);
      ready(font);
    } },
    cleanup,
  };
  const failure = Error("broken destination");
  const pdf = await openDocument(new Uint8Array(), async () => ({
    OPS: { setFont: 1, setTextMatrix: 2, showText: 3 }, AnnotationMode: { DISABLE: 0 },
    normalizeUnicode: char => char.normalize("NFKC"),
    getDocument: () => ({ destroy() {}, promise: Promise.resolve({
      numPages: 1, getPage: async () => page,
      getOutline: async () => [{ title: "Chapter", dest: "chapter" }],
      getDestination: async () => { throw failure; },
    }) }),
  }));
  t.after(() => pdf.release());
  await assert.rejects(pdf.outline(), error => error === failure);
  await pdf.withTextPage(1, data => assert.equal(data.items[0].str, "fi"));
  assert.equal(operators.mock.callCount(), 0);
  assert.deepEqual(waited, []);
  const result = await pdf.withTextPage(1, async data => {
    assert.equal(await data.mostlyInvisible(), false);
    assert.equal((await data.fontNames(["f"])).get("f"), "Times");
    return data.glyphsAndRules();
  });
  assert.equal(operators.mock.callCount(), 1);
  assert.deepEqual(waited, ["f"]);
  assert.deepEqual(result, { rules: [], glyphs: [{
    index: 0, code: 12, difference: "fi", char: "ﬁ", text: "fi", font: "Times", fontId: "f",
    size: 10, x: 20, y: 40, width: 5, rotated: false, type3: false,
  }] });
  page.getOperatorList = async () => { throw Error("bad operators"); };
  await assert.rejects(pdf.withTextPage(1, data => data.glyphsAndRules()), /bad operators/);
  assert.equal(cleanup.mock.callCount(), 3);
});
