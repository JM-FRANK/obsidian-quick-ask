const { MATH, MATH_ONLY } = require("./pdf-math-fonts");
const { pdfMathBodySize, inlinePdfFormulas } = require("./pdf-math");

const TEX_BODY = /^(CM(R|BX|TI|SL|SS|TT|B|CSC|U)|LM(Roman|Sans|Mono)|SF(RM|BX|TI))/i;

// Anchor each item at a unique painted glyph. Match the entire item in
// paint order, including any text preceding or following the formula.
function locations(items, glyphs) {
  const starts = new Map();
  const key = (font, x, y) => font + ":" + Math.round(x * 1000) + ":" + Math.round(y * 1000);
  for (const g of glyphs) {
    const id = key(g.fontId, g.x, g.y);
    starts.set(id, starts.has(id) ? null : g.index);
  }
  const positions = new Map();
  for (const [i, item] of items.entries()) {
    if (!item.str.trim() || !item.transform) continue;
    const [, , , , x, y] = item.transform;
    let index = starts.get(key(item.fontName, x, y));
    if (index == null) continue;
    const found = [];
    for (let offset = 0; offset < item.str.length;) {
      if (/\s/.test(item.str[offset])) {
        offset++;
        continue;
      }
      const g = glyphs[index++];
      const char = g?.text;
      if (!char || g.fontId !== item.fontName || !item.str.startsWith(char, offset)) {
        found.length = 0;
        break;
      }
      found.push({ index: g.index, i, start: offset, end: offset + char.length });
      offset += char.length;
    }
    for (const pos of found) positions.set(pos.index, positions.has(pos.index) ? null : pos);
  }
  return positions;
}

function splitsWord(items, first, last) {
  let left = items[first.i].str.slice(0, first.start);
  let right = items[last.i].str.slice(last.end);
  for (let i = first.i - 1; left.length < 2 && i >= 0 && !items[i].hasEOL; i--) left = items[i].str + left;
  for (let i = last.i + 1; right.length < 2 && i < items.length && !items[i - 1].hasEOL; i++) right += items[i].str;
  const start = items[first.i].str[first.start];
  const end = items[last.i].str[last.end - 1];
  const word = /[\p{Script=Latin}\p{Script=Greek}\d]/u;
  return (word.test(start) && word.test(left.slice(-1))) || (word.test(end) && word.test(right.slice(0, 1)))
    || (/\d/.test(start) && /\d\.$/.test(left)) || (/\d/.test(end) && /^\.\d/.test(right));
}

function span(formula, positions, items) {
  let { latex, glyphs } = formula;
  // Some PDFs set the sentence comma or period in the math font too.
  // A leading point or comma before a digit is part of the number.
  if (/^[.,;:]/.test(latex) && glyphs[0].char === latex[0]
      && !(/[.,]/.test(latex[0]) && /\d/.test(glyphs[1]?.char))) {
    latex = latex.slice(1).trimStart();
    glyphs = glyphs.slice(1);
  }
  if (/[.,;:]$/.test(latex) && glyphs.at(-1).char === latex.at(-1)) {
    latex = latex.slice(0, -1).trimEnd();
    glyphs = glyphs.slice(0, -1);
  }
  if (!glyphs.length) return null;
  let first, last;
  for (const g of glyphs) {
    const pos = positions.get(g.index);
    if (!pos) return null;
    if (last) {
      if (pos.i < last.i || (pos.i === last.i && pos.start < last.end)) return null;
      for (let i = last.i; i <= pos.i; i++) {
        if (items[i].str.slice(i === last.i ? last.end : 0, i === pos.i ? pos.start : undefined).trim()) return null;
      }
    }
    first ??= pos;
    last = pos;
  }
  return { first, last, latex };
}

function placeFormulas(items, glyphs, formulas, checkedBoxes) {
  if (!formulas.length) return items;
  const positions = locations(items, glyphs);
  let output = items;
  // Work backwards so offsets in the original items remain valid.
  for (const formula of formulas.toReversed()) {
    const match = span(formula, positions, items);
    if (!match) continue;
    const { first, last, latex } = match;
    // Checking the typeset formula doesn't prove the PDF text shows it.
    // When we leave it alone, only discount an exact match (e.g. digits).
    if (!/[\p{L}^_\\]/u.test(latex) || splitsWord(items, first, last)) {
      let text = "";
      for (let i = first.i; i <= last.i; i++) {
        text += items[i].str.slice(i === first.i ? first.start : 0, i === last.i ? last.end : undefined);
        if (i < last.i && items[i].hasEOL) text += "\n";
      }
      if (text === latex) checkedBoxes?.push(formulaBox(formula));
      continue;
    }
    if (output === items) output = items.slice();
    for (let i = first.i; i <= last.i; i++) {
      const item = output[i];
      const prefix = i === first.i ? item.str.slice(0, first.start) + "$" + latex + "$" : "";
      const suffix = i === last.i ? item.str.slice(last.end) : "";
      output[i] = { ...item, str: prefix + suffix, hasEOL: i === last.i && item.hasEOL };
    }
    if (last.i > first.i) output[first.i].formulaEnd = last.i;
    checkedBoxes?.push(formulaBox(formula));
  }
  return output;
}

// A checked formula may have no distinct text item (e.g. bare digits).
// Use the same comparison glyphs and 0.7 em height as the density trial.
function formulaBox({ glyphs }) {
  return [Math.min(...glyphs.map(g => g.x)), Math.min(...glyphs.map(g => g.y)),
    Math.max(...glyphs.map(g => g.x + g.width)), Math.max(...glyphs.map(g => g.y + 0.7 * g.size))];
}

async function formulaItems(page, fonts, check) {
  const { items } = page;
  const ids = new Set(items.filter(item => item.str.trim()).map(item => item.fontName));
  if (![...ids].some(id => id && (!fonts.has(id) || MATH.test(fonts.get(id))))) return { display: items };
  for (const [id, name] of await page.fontNames(ids)) fonts.set(id, name);
  if (![...ids].some(id => MATH.test(fonts.get(id)))) return { display: items };
  const math = await page.glyphsAndRules();
  const counts = new Map();
  for (const g of math.glyphs) {
    if (/\p{L}/u.test(g.char)) counts.set(g.font, (counts.get(g.font) ?? 0) + 1);
  }
  const body = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!body) return { display: items };
  // The broad preflight above runs before the page's body font is known.
  // Only candidate detection changes. Verification still uses the full set
  // of TeX fonts, including Roman digits in exponents.
  const mathFont = TEX_BODY.test(body) ? MATH_ONLY : MATH;
  if (mathFont === MATH_ONLY && !math.glyphs.some(g => mathFont.test(g.font))) return { display: items };
  const formulas = inlinePdfFormulas(math, pdfMathBodySize([math], mathFont), mathFont);
  const checked = await check(formulas);
  const checkedBoxes = [];
  const display = placeFormulas(items, math.glyphs, checked, checkedBoxes);
  return { display, checkedBoxes };
}

module.exports = { formulaItems, placeFormulas };
