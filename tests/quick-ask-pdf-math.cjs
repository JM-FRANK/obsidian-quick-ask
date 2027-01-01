// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { glyphsAndRules } = require("../src/quick-ask/pdfjs/glyphs");
const { pdfMathBodySize, inlinePdfFormulas } = require("../src/quick-ask/pdf-math");
const { MATH_ONLY } = require("../src/quick-ask/pdf-math-fonts");

const OPS = {
  setFont: 1, setTextMatrix: 2, showText: 3, save: 4, restore: 5, transform: 6,
  paintSolidColorImageMask: 7, constructPath: 8, stroke: 9, setLineWidth: 10,
};

function page(...items) {
  const fonts = new Map();
  const fnArray = [], argsArray = [];
  function op(fn, ...args) {
    fnArray.push(fn);
    argsArray.push(args);
  }
  for (const item of items) {
    if (typeof item === "function") {
      item(op);
      continue;
    }
    const [name, text, x, y = 100, size = 10, code, difference] = item;
    const id = fonts.size;
    fonts.set(id, { name, differences: { [code]: difference } });
    op(OPS.setFont, id, size);
    op(OPS.setTextMatrix, [1, 0, 0, 1, x, y]);
    op(OPS.showText, [...text].map(char => ({
      unicode: char, originalCharCode: code ?? char.codePointAt(0), width: 500, isSpace: code === 32,
    })));
  }
  return glyphsAndRules({ fnArray, argsArray }, id => fonts.get(id), OPS, s => s);
}

const body = ["Times", "abc", 0];
const mask = (x, y, width, thickness = 0.4) => op => {
  op(OPS.save);
  op(OPS.transform, width, 0, 0, thickness, x, y);
  op(OPS.paintSolidColorImageMask);
  op(OPS.restore);
};

function formulas(...items) {
  const p = page(body, ...items);
  return inlinePdfFormulas(p, pdfMathBodySize([p]));
}

test("glyph names override re-encoded slots and page indices include rotated text", () => {
  const [formula] = formulas(op => {
    op(OPS.setTextMatrix, 0, 1, -1, 0, 0, 0);
    op(OPS.showText, [{ unicode: "q", width: 500 }]);
  }, ["ABCDEF+CMMI10", "α", 20, 100, 10, 120, "alpha"]);
  assert.deepEqual(formula, {
    latex: "\\alpha", glyphs: [{ index: 4, char: "α", x: 20.07, y: 100.37, size: 10.04,
      font: "CMMI10", width: 6.42, extension: false, accent: false, bold: false }],
    rules: [], broken: false, rows: false, loose: false, odd: [],
  });
});

test("CMSY 32 survives the PDF space flag and a mismatched Unicode stays visible", () => {
  const [arrow] = formulas(["CMSY10", "←", 20, 100, 10, 32]);
  assert.equal(arrow.latex, "\\gets");
  assert.equal(arrow.glyphs[0].char, "←");
  assert.deepEqual(arrow.odd, []);
  const [odd] = formulas(["CMMI10", "z", 20, 100, 10, 120]);
  assert.equal(odd.latex, "x");
  assert.deepEqual(odd.odd, ["x≠z"]);
  // PDFs name TeX's ell and accents differently from the font tables.
  const [ell] = formulas(["CMMI10", "`", 20, 100, 10, 96]);
  assert.equal(ell.latex, "\\ell");
  assert.deepEqual(ell.odd, []);
  for (const [code, char] of [[94, "^"], [126, "\u02dc"], [22, "\u00af"]]) {
    const [accent] = formulas(["CMR10", char, 20, 100, 10, code]);
    assert.deepEqual(accent.odd, [], char);
  }
});

test("a solid image mask or stroked segment supplies the same fraction bar", () => {
  const top = ["CMMI7", "x", 20, 104, 7];
  const bottom = ["CMMI7", "y", 20, 96, 7];
  const [fraction] = formulas(top, mask(20, 100, 6), bottom);
  assert.equal(fraction.latex, "\\frac{x}{y}");
  assert.deepEqual(fraction.rules, [{ x0: 20.07, x1: 26.1, y: 100.58 }]);
  assert.equal(fraction.loose, false);
  assert.deepEqual(formulas(top, op => {
    op(OPS.setLineWidth, 0.4);
    op(OPS.constructPath, OPS.stroke, [[0, 20, 100.2, 1, 26, 100.2]]);
  }, bottom), [fraction]);
});

test("the outer fraction leaves a radical and its subscript in the denominator", () => {
  // Recorded positions for a single formula, with synthetic surrounding text.
  const p = page(["Times", "abc", 100, 264],
    ["CMR7", "1", 125.595, 267.031, 6.974],
    ["CMSY7", "√", 120.056, 264.324, 6.974, 112],
    ["CMMI7", "d", 126.601, 258.902, 6.974],
    ["CMMI5", "k", 130.749, 257.844, 4.981],
    mask(120.056, 265.4, 15.047, 0.398), mask(126.601, 264.323, 8.503, 0.34));
  const [f] = inlinePdfFormulas(p, 10);
  assert.equal(f.latex, "\\frac{1}{\\sqrt{d_{k}}}");
  assert.equal(f.rules.length, 2);
});

test("the whole text-font subscript attaches, excluding sentence punctuation", () => {
  const [f] = formulas(["CMMI10", "x", 20], ["Times", "max.", 26, 98, 7], ["Times", "de", 50]);
  assert.equal(f.latex, "x_{\\mathrm{m} \\mathrm{a} \\mathrm{x}}");
  assert.deepEqual(f.glyphs.map(g => g.index), [3, 4, 5, 6]);
});

test("an unclaimed short bar with a text-font numerator and denominator marks a nearby run", () => {
  const [f] = formulas(["CMMI10", "x", 20], mask(31, 100, 7),
    ["Times", "q", 32, 104, 7], ["Times", "n", 32, 96, 7]);
  assert.equal(f.latex, "x");
  assert.deepEqual(f.rules, []);
  assert.equal(f.loose, true);
});

test("a TeX body digit across a claimed bar prevents a false overline or underline", () => {
  const x = ["CMMI10", "x", 20];
  for (const [bar, side, command] of [[106, 1, "\\overline"], [98.8, -1, "\\underline"]]) {
    const candidate = other => {
      const p = page(["CMR10", "abc", 0], ...(side > 0 ? [other, x] : [x, other]), mask(20, bar, 5.7));
      return inlinePdfFormulas(p, 10, MATH_ONLY)[0];
    };
    const split = candidate(["CMR7", "1", 21, 100 + side * 8, 7]);
    assert.equal(split.loose, true);
    assert.equal(checkedLatex(split, () => assert.fail("incomplete fraction reached MathJax")), null);
    const real = candidate(["CMR10", "abc", 20, 100 + side * 12]);
    assert.equal(real.latex, command + "{x}");
    assert.equal(real.loose, false);
  }
});

test("a centered Roman numerator cannot disappear above a wide scripted denominator", () => {
  const p = page(["CMR10", "abc", 340, 454.936], ["CMR7", "1", 367.328, 458.859, 6.974],
    ["CMBX7", "b", 360.644, 451.501, 6.974], ["CMR5", "[", 365.653, 450.167, 4.981],
    ["CMMI5", "j", 367.66, 450.167, 4.981], ["CMMI5", ",", 370.535, 450.167, 4.981, 59],
    ["CMMI5", "i", 372.823, 450.167, 4.981], ["CMR5", "]", 375.479, 450.167, 4.981],
    mask(360.644, 457.226, 17.337));
  const [f] = inlinePdfFormulas(p, 10, MATH_ONLY);
  assert.equal(f.rules.length, 1);
  assert.equal(f.loose, true);
});

test("a line break marks both fragments", () => {
  const runs = formulas(["Times", "def", 35], ["CMMI10", "x", 55], ["CMMI10", "y", 20, 80],
    ["Times", "ghi", 0, 80]);
  assert.deepEqual(runs.map(f => [f.latex, f.broken]), [["x", true], ["y", true]]);
});

test("multiple rows retain their LaTeX and a rejection flag", () => {
  const [f] = formulas(["CMMI10", "x", 20, 105], ["CMMI10", "y", 20, 95]);
  assert.equal(f.latex, "\\begin{matrix} x \\\\ y \\end{matrix}");
  assert.equal(f.rows, true);
  assert.equal(f.broken, false);
});

test("font and accent flags survive the serializer's loss of bold digits", () => {
  const [digit] = formulas(["CMBX10", "2", 20]);
  assert.equal(digit.latex, "2");
  assert.equal(digit.glyphs[0].bold, true);
  const [hat] = formulas(["CMR10", "^", 20, 100, 10, 94], ["CMMI10", "x", 20]);
  assert.equal(hat.latex, "\\hat{x}");
  assert.equal(hat.glyphs[0].accent, true);
  const [sum] = formulas(["CMEX10", "∑", 20, 100, 10, 80]);
  assert.equal(sum.latex, "\\sum");
  assert.equal(sum.glyphs[0].extension, true);
});

test("body size is document-wide, and isolated display math and plain text give no runs", () => {
  const text = page(["Times", "abcd", 0, 100, 10.04]);
  const display = page(["Times", "xyz", 0, 100, 7], ["CMMI10", "x", 20, 60]);
  const size = pdfMathBodySize([text, display]);
  assert.equal(size, 10);
  assert.deepEqual(inlinePdfFormulas(text, size), []);
  assert.deepEqual(inlinePdfFormulas(display, size), []);
});

test("a zero-size row cannot be restored and does not abort its page", () => {
  const [bad, good] = formulas(["CMMI10", "xx", 20, 100, 0], ["Times", "def", 30], ["CMMI10", "z", 50]);
  assert.equal(bad.latex, "");
  assert.equal(bad.glyphs.length, 2);
  assert.equal(good.latex, "z");
});

const { checkedLatex, matches, createFormulaCheck } = require("../src/quick-ask/pdf-math-check");
const { createTypesetter } = require("../src/quick-ask/pdf-math-boxes");
const { formulaItems, placeFormulas } = require("../src/quick-ask/pdf-math-items");

function boxes(...glyphs) {
  return { glyphs, accents: 0, rules: [] };
}

function box(char, x, y = 0, size = 10, variant = "italic") {
  return { char, x, y, size, variant, font: "CMMI10", width: size / 2 };
}

test("a slash over element-of is verified as notin and keeps both source glyphs", () => {
  const element = ["CMSY10", "∈", 28, 100, 10, 50];
  const slash = x => ["CMMI10", "/", x, 100, 10, 61];
  const p = ["CMMI10", "p", 20];
  for (const pair of [[slash(29), element], [element, slash(29)]]) {
    const [f] = formulas(p, ...pair);
    assert.deepEqual(f.glyphs.map(g => g.index), [3, 4, 5]);
    assert.equal(checkedLatex(f, latex => latex === "p \\notin"
      && boxes(box("𝑝", 0), box("∉", 7.81))), "p \\notin");
    assert.equal(checkedLatex(f, () => boxes(box("𝑝", 0), box("∈", 7.81))), null);
  }
  for (const x of [33, 37]) {
    const [f] = formulas(p, element, slash(x));
    assert.equal(checkedLatex(f, () => boxes(box("𝑝", 0), box("∈", 7.81), box("/", 17.26))), "p \\in /");
  }
});

test("recorded MathJax 3 boxes distinguish the order within either script", () => {
  for (const sign of [1, -1]) {
    const [f] = formulas(["CMMI10", "w", 20], ["CMMI7", "ord", 27, 100 + sign * 1.5, 7]);
    const y = sign * 1.5;
    const rendered = boxes(box("𝑤", 0), box("𝑜", 7.49, y, 7.071), box("𝑟", 10.919, y, 7.071),
      box("𝑑", 14.109, y, 7.071));
    assert.ok(matches(f, rendered));
    rendered.glyphs[1].char = "𝑟";
    rendered.glyphs[2].char = "𝑜";
    assert.ok(!matches(f, rendered));
  }
});

test("aligned repeats can exchange horizontal ranks, never sizes or the bar count", () => {
  const f = { glyphs: [box("x", 20.1, 104, 7), box("x", 20, 96.6, 7)], rules: [{ x0: 20, x1: 25, y: 101 }] };
  const rendered = { ...boxes(box("𝑥", 2.2, 3.94, 7.071), box("𝑥", 2.2, -3.45, 7.071)), rules: [{ x0: 2, x1: 7, y: 2 }] };
  assert.ok(matches(f, rendered));
  assert.ok(!matches(f, { ...rendered, rules: [] }));
  rendered.glyphs[0].size = 10;
  assert.ok(!matches(f, rendered));
});

test("page fonts must survive typesetting, including bold numbers and capital Greek", () => {
  for (const [font, char, variant, output] of [
    ["CMBX10", "2", "bold", "𝟐"], ["CMBX10", "Π", "bold", "𝚷"],
    ["CMMIB7", "x", "bold-italic", "𝒙"], ["CMSY10", "A", "-tex-calligraphic", "A"],
    ["EUFM10", "A", "fraktur", "𝔄"], ["MSBM10", "R", "double-struck", "ℝ"],
    ["BBOLD10", "R", "double-struck", "ℝ"],
  ]) {
    const f = { glyphs: [{ ...box(char, 10), font }], rules: [] };
    assert.ok(matches(f, boxes(box(output, 0, 0, 10, variant))), font);
    assert.ok(!matches(f, boxes(box(char, 0))), font);
  }
});

test("marked formulas and commands outside the serializer never reach the parser", () => {
  const [f] = formulas(["CMMI10", "x", 20]);
  for (const change of [{ odd: ["x"] }, { rows: true }, { loose: true }, { broken: true },
    { latex: "" }, { latex: "\\def\\x{y}" }, { latex: "\\DeclareMathOperator{\\x}{y}" },
    { latex: "\\label{x}" }, { latex: "\\require{html}" }, { latex: "x$" }]) {
    assert.equal(checkedLatex({ ...f, ...change }, assert.fail), null);
  }
  assert.equal(checkedLatex(f, () => null), null);
  assert.equal(checkedLatex(f, () => boxes(box("𝑦", 0))), null);
  assert.equal(checkedLatex(f, () => boxes(box("𝑥", 0))), "x");
});

// Only the wrappers used by the startup probe, a single letter and a radical.
function mathJax(version) {
  const four = version.startsWith("4.");
  class BBox {
    constructor(w) { Object.assign(this, { w, h: 0.8, L: 0, rscale: 1 }); }
    combine() {}
  }
  function wrapper(kind, width, childNodes, computeBBox) {
    const bbox = new BBox(width);
    const node = { kind, isKind: name => name === kind, attributes: { get: () => "medium" } };
    return { node, bbox, childNodes, computeBBox, getBBox: () => bbox, getOuterBBox: () => bbox };
  }
  function letter(char) {
    const w = wrapper("text", 0.5);
    w.node.getText = () => char;
    w.parent = { variant: "italic" };
    w.remappedText = text => [text.codePointAt(0)];
    w.getVariantChar = () => [0.4, 0, 0.5, {}];
    return w;
  }
  function wrap({ latex }) {
    const x = letter("x");
    if (latex === "\\frac{x}{2}") {
      const two = letter("2");
      const w = wrapper("mfrac", 1, [x, two], box => {
        box.combine(x.bbox, 0, 0.4);
        box.combine(two.bbox, 0, -0.3);
      });
      w.length2em = () => 0.06;
      return w;
    }
    if (latex === "\\sqrt{x}") {
      const surd = wrapper("mo", 0.85);
      const w = wrapper("msqrt", 1.35, four ? [x] : [x, surd], box => {
        box.combine(surd.bbox, 0, 0.1);
        box.combine(new BBox(0.5), 0.85, 0);
      });
      return Object.assign(w, { base: 0, surd: four ? surd : 1 });
    }
    if (latex === "y") throw Object.assign(Error("retry"), { retry: Promise.resolve() });
    return x;
  }
  class Font {
    static defaultChars = { 80: [0.68, 0, 0.64, { sk: 0.011 }], 122: { file: "extra" } };
    variant = Object.fromEntries(["normal", "bold", "italic", "bold-italic", "-tex-calligraphic", "-tex-bold-calligraphic"]
      .map(name => [name, { chars: name === "italic" ? this.constructor.defaultChars : {} }]));
  }
  class CHTML {
    constructor(options) {
      if (four) {
        assert.equal(options.linebreaks.inline, false);
        this.constructor.genericFont = options.fontData;
        this.font = new options.fontData();
      }
      this.factory = { wrap: root => {
        if (root.latex === "z") this.font.getChar("italic", 122);
        return wrap(root);
      } };
    }
    setDocument() {}
  }
  class TeX {
    constructor(options) {
      assert.deepEqual(options.packages, ["base", "ams", "boldsymbol"]);
      this.configuration = { handlers: { get: () => ({ _configuration: [] }) } };
    }
  }
  class HTMLDocument {
    convert(latex) { return { latex, walkTree() {}, setTeXclass() {} }; }
  }
  return { version, startup: { output: { font: new Font() } }, _: {
    adaptors: { HTMLAdaptor: { HTMLAdaptor: class {} } }, handlers: { html: { HTMLDocument: { HTMLDocument } } },
    input: { tex_ts: { TeX }, tex: { MapHandler: { MapHandler: { getMap() {} } } } }, output: { chtml_ts: { CHTML } },
  } };
}

test("MathJax 3 and 4 skip the surd and place its synthetic base exactly once", () => {
  for (const version of ["3.2.2", "4.1.3"]) {
    const api = mathJax(version);
    const typeset = createTypesetter(api);
    assert.deepEqual(typeset("\\sqrt{x}"), {
      glyphs: [{ char: "x", x: 8.5, y: 0, size: 10, extension: false, accent: false, variant: "italic", width: 5 }],
      rules: [{ x0: 8.5, x1: 13.5, y: 8, root: true }], accents: 0,
    });
    assert.equal(api.startup.output.font.variant.italic.chars[80][3].sk, 0.011);
    assert.equal(api._.output.chtml_ts.CHTML.genericFont, undefined);
  }
});

test("a MathJax 4 retry rejects one formula without reloading or disabling the check", async () => {
  let loads = 0;
  const check = createFormulaCheck(async () => { loads++; return mathJax("4.1.3"); });
  const [x] = formulas(["CMMI10", "x", 20]);
  const expected = [{ latex: "x", glyphs: x.glyphs }];
  assert.deepEqual(await check([{ ...x, latex: "y" }, x]), expected);
  assert.deepEqual(await check([x]), expected);
  assert.equal(loads, 1);
  const typeset = createTypesetter(mathJax("4.1.3"));
  assert.equal(typeset("z"), null);
  assert.equal(typeset("z"), null);
  assert.equal(typeset("x").glyphs.length, 1);
});

test("missing, unsupported or broken MathJax disables the check with one warning", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = formulas(["CMMI10", "x", 20]);
  for (const api of [{}, { version: "3.2.2", _: {} }, { ...mathJax("4.1.3"), version: "5.0.0" }]) {
    const check = createFormulaCheck(async () => api);
    assert.deepEqual(await check(f), []);
    assert.deepEqual(await check(f), []);
  }
  const reason = Error("MathJax offline");
  const check = createFormulaCheck(async () => { throw reason; });
  assert.deepEqual(await check(f), []);
  assert.equal(warn.mock.callCount(), 4);
  assert.equal(warn.mock.calls.at(-1).arguments[1], reason);
  assert.ok(warn.mock.calls.every(c => c.arguments[1] instanceof Error));
});

test("placement proves the whole item, preserves punctuation and collapses only internal breaks", () => {
  const p = page(["Times", "abc", 0], ["CMMI10", "x", 20], ["CMR7", "1", 26, 98, 7]);
  const [f] = inlinePdfFormulas(p, 10);
  const item = (str, index, hasEOL = false) => {
    const { x, y, fontId, size } = p.glyphs[index];
    return { str, fontName: fontId, transform: [size, 0, 0, size, x, y], hasEOL };
  };
  const items = [item("abc  ", 0), item("x", 3, true), item(" ", 3), item("1", 4), item(", end", 0, true)];
  const put = (items, glyphs = p.glyphs) => placeFormulas(items, glyphs, [f]);
  const text = a => a.map(i => i.str + (i.hasEOL ? "\n" : "")).join("");
  assert.equal(text(put(items)), "abc  $x_{1}$, end\n");
  assert.equal(text(items), "abc  x\n 1, end\n");
  assert.equal(put(items, [...p.glyphs, p.glyphs[3]]), items);
  for (const change of [{ str: "xz" }, { fontName: "else" }, { transform: [10, 0, 0, 10, 21, 100] }]) {
    const bad = items.with(1, { ...items[1], ...change });
    assert.equal(put(bad), bad);
  }
  const extra = items.with(2, item("other", 0));
  assert.equal(put(extra), extra);
});

test("heat excludes checked formulas only when placed or already identical to the extracted text", async () => {
  async function read(prefix, font, char, code, extracted = char) {
    const math = page(body, [font, char, 20, 100, 10, code]);
    const items = [prefix, extracted].map((str, fontName) => ({
      str, fontName, transform: [10, 0, 0, 10, fontName * 20, 100],
    }));
    const source = { items, fontNames: async () => [[0, "Times"], [1, font]], glyphsAndRules: async () => math };
    return formulaItems(source, new Map(), formulas => {
      assert.equal(formulas.length, 1);
      return formulas;
    });
  }
  const skipped = await read("abc", "CMMI10", "α", 11);
  assert.equal(skipped.display[1].str, "α");
  assert.deepEqual(skipped.checkedBoxes, []);
  const placed = await read("abc ", "CMMI10", "α", 11);
  assert.equal(placed.display[1].str, "$\\alpha$");
  assert.equal(placed.checkedBoxes.length, 1);
  const digit = await read("abc ", "CMR10", "2", 50);
  assert.equal(digit.display[1].str, "2");
  assert.equal(digit.checkedBoxes.length, 1);
  const mismatch = await read("abc ", "CMR10", "2", 50, "?");
  assert.deepEqual(mismatch.checkedBoxes, []);
});

test("a partial item can be replaced without splitting a neighbouring word or decimal", () => {
  const { glyphs } = page(["CMR10", "2.5,5,", 0]);
  const item = { str: "2.5,5,", fontName: 0, transform: [10, 0, 0, 10, 0, 100] };
  const runs = [2, 4].map(index => ({ glyphs: [{ index, char: "5" }, { index: index + 1, char: "," }], latex: "\\mathrm{5}," }));
  assert.equal(placeFormulas([item], glyphs, runs)[0].str, "2.5,$\\mathrm{5}$,");
  // Digits and brackets alone stay as they are.
  assert.equal(placeFormulas([item], glyphs, [{ ...runs[1], latex: "5," }])[0].str, "2.5,5,");
});

test("order includes decimal points and scripts before the next base", () => {
  const digits = [box("0", 0), box(".", 5), box("6", 8)];
  const f = { glyphs: digits, rules: [] };
  assert.ok(matches(f, boxes(...digits)));
  assert.ok(!matches(f, boxes(box(".", 0), box("0", 3), box("6", 8))));
  const top = [box("v", 0), box("T", 4, 2.6, 7), box("C", 9)];
  const bottom = box("z", 5, -7);
  const fraction = { glyphs: [...top, bottom], rules: [{ x0: 0, x1: 15, y: -2 }] };
  const render = (...row) => ({ ...boxes(...row, box("z", 3, -7)), rules: fraction.rules });
  assert.ok(matches(fraction, render(...top)));
  assert.ok(!matches(fraction, render(top[0], box("C", 4), box("T", 10, 2.6, 7))));
});

test("bars distinguish sides and the end of a radicand or overline", () => {
  const glyphs = [box("d", 8), box("k", 14, -1.5, 7)];
  for (const root of [false, true]) {
    const rule = { x0: 8, x1: 18, y: 8 };
    const f = { glyphs: root ? [{ ...box("√", 0), width: 8 }, ...glyphs] : glyphs, rules: [rule] };
    const render = change => ({ ...boxes(...glyphs), rules: [{ ...rule, root, ...change }] });
    assert.ok(matches(f, render({})));
    assert.ok(!matches(f, render({ x1: 14 })));
    assert.ok(!matches(f, render({ y: -4 })));
  }
});

test("an accent centred on two letters cannot be moved onto just the first", () => {
  const [f] = formulas(["CMR10", "¯", 22.8, 100, 10, 22], ["CMMI10", "x", 20], ["CMMI10", "y", 25.72]);
  const render = x => ({ ...boxes(box("x", 0), { ...box("¯", x), accent: true, base: 0 }, box("y", 5.72)), accents: 1 });
  assert.ok(!matches(f, render(0.64)));
  // Over a narrow second letter the shift is only a few tenths of a point.
  assert.ok(!matches(f, render(2.4)));
  assert.ok(matches(f, render(2.81)));
});

test("equal-size nested scripts still have distinct levels", () => {
  const row = [box("μ", 0), box("e", 6.36, -1.5, 7), box("i", 9.89, -2.56, 5)];
  const f = { glyphs: [...row, box("j", 12.2, -4.5, 5)], rules: [] };
  assert.ok(!matches(f, boxes(...row, box("j", 12.2, -2.87, 5))));
  assert.ok(matches(f, boxes(...f.glyphs)));
});

test("wide columns cannot collapse into a number but relation glue may stretch", () => {
  for (const char of ["2", "=", "+"]) {
    const f = { glyphs: [box("1", 0), box("0", 5), box(char, 20), box("0", 35)], rules: [] };
    assert.equal(matches(f, boxes(box("1", 0), box("0", 5), box(char, 10), box("0", 15))), char !== "2");
  }
  // A tight table: 5 pt between the numbers.
  const f = { glyphs: [box("1", 0), box("0", 5), box("2", 15), box("0", 20)], rules: [] };
  assert.ok(!matches(f, boxes(box("1", 0), box("0", 5), box("2", 10), box("0", 15))));
});

test("unidentified and styled text fonts cannot supply plain letters or digits", () => {
  for (const font of ["Type3", "", "unknown", "DSROM10", "BBM10", "PazoMathBlackboardBold", "NimbusRomNo9L-MediItal",
    "TimesNewRoman,Bold", "LinLibertineTB", "MathFraktur", "MathScript", "MathCalligraphic", "Times-Roman"]) {
    for (const char of ["1", "x"]) {
      const f = { glyphs: [{ ...box(char, 0), font }], rules: [] };
      assert.equal(matches(f, boxes(box(char, 0))), font === "Times-Roman", font);
    }
  }
});

test("a typesetting or comparison exception refuses only that formula", () => {
  const [f] = formulas(["CMMI10", "x", 20]);
  assert.equal(checkedLatex(f, () => { throw new RangeError(); }), null);
  assert.equal(checkedLatex(f, () => ({ get glyphs() { throw new Error(); }, accents: 0, rules: [] })), null);
  assert.equal(checkedLatex(f, () => boxes(box("x", 0))), "x");
});

test("leading decimal punctuation stays inside the checked span", () => {
  for (const mark of [".", ","]) {
    const { glyphs } = page(["CMR10", mark + "5x", 0]);
    const item = { str: mark + "5x", fontName: 0, transform: [10, 0, 0, 10, 0, 100] };
    const f = { glyphs, latex: mark + "5 x" };
    assert.equal(placeFormulas([item], glyphs, [f])[0].str, "$" + mark + "5 x$");
  }
});

test("raised text-font footnote marks cannot become exponents", () => {
  for (const char of ["2", "*", "†"]) {
    const [f] = formulas(["CMMI10", "x", 20], ["Times", char, 26, 103.6, 7]);
    assert.ok(!matches(f, boxes(box("x", 0), box(char, 6, 3.6, 7, "normal"))));
  }
});

test("a small unclaimed script touching the run marks it as incomplete", () => {
  for (const y of [98, 104]) {
    const p = page(body, ["CMMI10", "D", 20], ["CMMI7", "abcd", 28, y === 98 ? 104 : 98, 7],
      ["Times", "KL", 28, y, 7]);
    const [f] = inlinePdfFormulas(p, 10);
    assert.equal(f.loose, true);
  }
});

test("a long lower script followed by a short upper one cannot hide a split", () => {
  const p = page(body, ["CMMI10", "a", 20], ["CMMI7", "bcdef", 26, 98, 7],
    ["CMMI7", "x", 26, 104, 7], ["CMR10", "=", 47], ["CMMI10", "z", 55]);
  const [first] = inlinePdfFormulas(p, 10);
  assert.equal(first.broken, true);
});

test("the gap between two script letters survives an intervening superscript", () => {
  const glyphs = [box("x", 0), box("i", 5, -2, 7), box("T", 6, 4, 7), box("k", 18.5, -2, 7)];
  const rendered = boxes(...glyphs.with(3, box("k", 8.5, -2, 7)));
  assert.ok(!matches({ glyphs, rules: [] }, rendered));
});

function inlineSource(...rows) {
  const math = page(...rows);
  const items = rows.map(([name, str, x, y = 100, size = 10], fontName) =>
    ({ str, fontName, transform: [size, 0, 0, size, x, y] }));
  return { items, glyphsAndRules: async () => math, fontNames: async () => rows.map(([name], id) => [id, name]) };
}

async function texRuns(...rows) {
  const source = inlineSource(["CMR10", "where ", 0], ...rows, ["CMR10", " ends", 95]);
  const runs = [];
  const result = await formulaItems(source, new Map(), candidates => {
    for (const f of candidates) runs.push(f.glyphs.map(g => g.char).join(""));
    return [];
  });
  assert.equal(result.display, source.items);
  return runs;
}

test("TeX prose keeps a signed power of ten together for verification", async () => {
  const ten = ["CMR10", "10", 42];
  const exponent = ["CMR7", "19", 52, 103.6, 7];
  const sign = ["CMSY10", "∼", 32.2, 100, 10, 24];
  assert.deepEqual(await texRuns(sign, ten, exponent), ["∼1019"]);
  assert.deepEqual(await texRuns(["CMSY10", "≈", 34, 100, 10, 25], ten, exponent), ["≈1019"]);
  assert.deepEqual(await texRuns(["MSAM10", "≳", 34, 100, 10, 38], ten, exponent), ["≳1019"]);
  assert.deepEqual(await texRuns(["CMMI10", "N", 32], ["CMR10", "=", 39],
    ["CMR10", "10", 47], ["CMR7", "4", 57, 103.6, 7]), ["N=104"]);
  assert.deepEqual(await texRuns(["CMR10", "2.7", 32], ["CMSY10", "×", 49, 100, 10, 2],
    ["CMR10", "10", 57], ["CMR7", "5", 67, 103.6, 7]), ["×105"]);
  const source = inlineSource(["CMR10", "about ", 0], sign, ten, exponent);
  const result = await formulaItems(source, new Map(), candidates => {
    const [f] = candidates;
    const rendered = boxes(box("∼", 0), box("1", 10), box("0", 15), box("1", 20, 3.6, 7), box("9", 23.5, 3.6, 7));
    assert.match(checkedLatex(f, () => rendered), /\^/);
    rendered.glyphs.at(-1).y = 0;
    assert.equal(checkedLatex(f, () => rendered), null);
    return [];
  });
  assert.equal(result.display, source.items);
});

test("footnotes, citations, ordinals, units and separated cells do not complete a power of ten", async () => {
  const times = ["CMSY10", "×", 40, 100, 10, 2];
  const ten = ["CMR10", "10", 48];
  const mark = ["CMR7", "1", 58, 103.6, 7];
  assert.deepEqual(await texRuns(times, ten, mark), ["×10"]);
  assert.deepEqual(await texRuns(ten, ["CMR7", "12", 58, 103.6, 7]), []);
  const prefix = [["CMR10", "2", 32], times, ten];
  for (const tail of [["CMR7", "th"], ["CMR7", "[2]"], ["Times", "1"], ["CMR7", "1", 58.5], ["CMR7", "2", 65]]) {
    const [font, text, x = 58] = tail;
    assert.deepEqual(await texRuns(...prefix, [font, text, x, 103.6, 7]), ["×10"]);
  }
  assert.deepEqual(await texRuns(...prefix, ["CMR10", "m", 60], ["CMR7", "2", 65, 103.6, 7]), ["×10"]);
});

test("unfinished TeX runs take normally spaced Roman operands and matched brackets", async () => {
  const pair = [["CMR10", "(", 32], ["CMMI10", "a", 37], ["CMMI10", ",", 42, 100, 10, 59],
    ["CMMI10", "b", 49], ["CMMI10", ",", 54, 100, 10, 59]];
  assert.deepEqual(await texRuns(...pair, ["CMR10", "1)", 60.7]), ["(a,b,1)"]);
  assert.deepEqual(await texRuns(["CMR10", "[", 32], ["CMMI10", "x", 37], ["CMMI10", ",", 42, 100, 10, 59],
    ["CMR10", "1]", 48.7], ["CMR7", "2", 58.7, 103.6, 7]), ["[x,1]2"]);
  assert.deepEqual(await texRuns(["CMMI10", "P", 32], ["CMSY10", "−", 40, 100, 10, 0],
    ["CMR10", "12)", 47.6]), ["P−12"]);
  assert.deepEqual(await texRuns(["CMMI10", "N", 32], ["CMMI10", ">", 40],
    ["CMR10", "1", 47.8]), ["N>1"]);
  assert.deepEqual(await texRuns(["CMR10", "(", 32], ["CMMI10", "x", 37], ["CMR10", "+", 44.5],
    ["CMMI10", "y", 52], ["CMR10", ")", 57]), ["(x+y)"]);
});

test("a script on a closing bracket joins the continued TeX run once", async () => {
  const base = [["CMR10", "(", 32], ["CMMI10", "x", 37], ["CMR10", "+", 44.5], ["CMR10", "1)", 52]];
  assert.deepEqual(await texRuns(...base, ["CMR7", "2", 62, 103.6, 7], ["CMSY7", "−", 65.5, 103.6, 7, 0],
    ["CMMI7", "n", 69, 103.6, 7]), ["(x+1)2−n"]);
  assert.deepEqual(await texRuns(...base, ["CMMI7", "n", 62, 103.6, 7]), ["(x+1)n"]);
  assert.deepEqual(await texRuns(...base, ["CMMI10", ".", 62, 100, 10, 58]), ["(x+1)"]);
});

test("TeX continuation stops before words, citations, sentence boundaries and other baselines", async () => {
  const start = [["CMMI10", "x", 32], ["CMSY10", "−", 40, 100, 10, 0]];
  for (const row of [["CMR10", "word", 47], ["CMR10", "[12]", 47], ["CMR10", ")", 47],
    ["CMR10", ".1", 47], ["CMR10", "1", 51], ["CMR10", "1", 47, 98], ["Times", "1", 47]]) {
    assert.deepEqual(await texRuns(...start, row), ["x−"]);
  }
  assert.deepEqual(await texRuns(["CMMI10", "x", 32], ["CMR10", "1", 39]), ["x"]);
  assert.deepEqual(await texRuns(["CMMI10", "x", 32], ["CMMI10", ".", 37, 100, 10, 58],
    ["CMR10", "1", 44]), ["x."]);
  assert.deepEqual(await texRuns(["CMR10", "(", 32], ["CMMI10", "x", 37], ["CMR10", "+", 44.5],
    ["CMMI10", "y", 52], ["CMR10", "))", 57]), ["(x", "y))"]);
});

test("TeX body pages seed from math fonts only, keeping tight Roman digits, brackets and operators", async () => {
  for (const [roman, italic] of [["CMR10", "CMMI10"], ["LMRoman10-Regular", "LMMathItalic10-Regular"]]) {
    const source = inlineSource([roman, "where ", 0], [roman, "(2", 32], [italic, "x", 42],
      [roman, "+", 47], [italic, "y", 52], [roman, ")", 57], [roman, " ends", 65]);
    const result = await formulaItems(source, new Map(), candidates => {
      assert.deepEqual(candidates.map(f => f.glyphs.map(g => g.char).join("")), ["(2x+y)"]);
      return candidates;
    });
    assert.equal(result.display[1].formulaEnd, 5);
    assert.equal(result.checkedBoxes.length, 1);
    assert.equal((await formulaItems(source, new Map(), () => [])).display, source.items);
  }
});

test("the TeX page filter leaves prose and isolated marks alone, even on a page with variables", async () => {
  for (const other of [
    ["CMTI10", "i"], ["CMSL10", "f"], ["CMBX10", "N"], ["CMR10", "123"], ["CMMI10", "word"],
    ["CMSY10", "•", 15], ["CMSY10", "−", 0], ["CMMI10", "’"], ["CMSY7", "†", 121, 7],
    ["CMR7", "1", 49, 7], ["PazoMath", "z"], ["FdSymbol", "v"],
  ]) {
    const [font, text, code, size = 10] = other;
    const source = inlineSource(["CMR10", "first ", 0], [font, text, 32, size === 7 ? 103 : 100, size, code],
      ["CMR10", " then ", 58], ["CMMI10", "x", 90], ["CMR10", " ends", 100]);
    const result = await formulaItems(source, new Map(), candidates => {
      assert.deepEqual(candidates.map(f => f.latex), ["x"], font + " " + text);
      return candidates.filter(f => checkedLatex(f, () => boxes(box("𝑥", 0))));
    });
    assert.equal(result.display.map(item => item.str).join(""), "first " + text + " then $x$ ends");
  }
});

test("brackets in the body font do not turn an italic word into a formula", async () => {
  const source = inlineSource(["CMR10", "see ", 0], ["CMR10", "(", 32], ["CMMI10", "word", 37], ["CMR10", ")", 57],
    ["CMR10", " then ", 62], ["CMMI10", "x", 92], ["CMR10", " ends", 102]);
  const seen = [];
  await formulaItems(source, new Map(), candidates => { seen.push(...candidates.map(f => f.latex)); return []; });
  assert.deepEqual(seen, ["x"]);
});

test("overlapping checks keep the math font choice local to the page", async () => {
  const source = bodyFont => inlineSource([bodyFont, "sample ", 0], ["CMR10", "x", 40], [bodyFont, " here ", 50],
    ["CMMI10", "y", 81], [bodyFont, " end", 87]);
  const read = async bodyFont => (await formulaItems(source(bodyFont), new Map(), async f => f)).display.map(i => i.str).join("");
  assert.deepEqual(await Promise.all(["Times", "CMR10", "Times"].map(read)), [
    "sample $\\mathrm{x}$ here $y$ end", "sample x here $y$ end", "sample $\\mathrm{x}$ here $y$ end",
  ]);
});
