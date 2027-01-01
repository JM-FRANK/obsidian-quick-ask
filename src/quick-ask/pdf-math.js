const { MATH, MATH_ONLY, resolveGlyph, comparisonGlyph, oddCharacters, points, rounded } = require("./pdf-math-fonts");
const { restoreFormula } = require("./pdf-math-parse");

const ROMAN = new Set("0123456789+=()[]/.,;:!*<>|'-−–·×{}");
const LETTERS = /^\p{L}+$/u;

function pdfMathBodySize(pages, mathFont = MATH) {
  // Preserve first occurrence on ties. Most pages have only a handful
  // of sizes, so round once per distinct size across the document.
  const sizes = new Map();
  const counts = new Map();
  for (const page of pages) {
    for (const glyph of page.glyphs) {
      if (mathFont.test(glyph.font)) continue;
      if (!sizes.has(glyph.size)) sizes.set(glyph.size, rounded(glyph.size, 1));
      const size = sizes.get(glyph.size);
      counts.set(size, (counts.get(size) ?? 0) + 1);
    }
  }
  let body;
  for (const [size, count] of counts) {
    if (count > (counts.get(body) ?? 0)) body = size;
  }
  return body ?? 0;
}

function gap(a, b) {
  return b.x - (a.x + a.width);
}

function near(a, b, limit) {
  const space = gap(a, b);
  return Math.abs(a.y - b.y) < 9 && space > -3 && space < limit;
}

function includePowersOfTen(glyphs, mask) {
  const roman = /^(CMR\d|LMRoman)/i;
  for (let i = 1; i + 2 < glyphs.length; i++) {
    const one = glyphs[i], zero = glyphs[i + 1], sup = glyphs[i + 2];
    if (one.char !== "1" || zero.char !== "0" || !roman.test(one.font) || zero.font !== one.font
        || one.size !== zero.size || one.y !== zero.y || Math.abs(gap(one, zero)) > 0.1) continue;
    const sign = glyphs[i - 1], left = glyphs[i - 2];
    // Justification stretches operator spacing, but not the digits of a power.
    const beside = (a, b) => a && Math.abs(a.y - b.y) < 0.5 && near(a, b, 0.5 * one.size);
    if (!beside(sign, one) || !/^[×∼≈≳=]$/.test(sign.char)) continue;
    // TeX sets '=' in Roman, so require a math operand on its left.
    if (sign.char === "=" ? !mask[i - 2] || !beside(left, sign) : !MATH_ONLY.test(sign.font)) continue;
    // A bare multiplication sign and 10 can precede a footnote mark.
    if (sign.char === "×" && !(beside(left, sign) && /^[\d)\]]$/.test(left.char))) continue;
    if (!roman.test(sup.font) || sup.size >= 0.85 * one.size || sup.y <= one.y + 0.8
        || sup.y >= one.y + 0.75 * one.size) continue;
    let end = i + 2;
    while (end < glyphs.length && glyphs[end].font === sup.font && glyphs[end].y === sup.y
        && /^\d$/.test(glyphs[end].char) && Math.abs(gap(glyphs[end - 1], glyphs[end])) <= 0.1) end++;
    if (end > i + 2) mask.fill(true, i - 1, end);
  }
}

function mathMask(glyphs, body, mathFont) {
  const mask = glyphs.map(g => mathFont.test(g.font));
  const small = g => g.size < 0.85 * body;
  const n = mask.length;
  // Walk in both directions so multi-letter text subscripts stay together.
  for (let i = 1; i < n; i++) {
    const g = glyphs[i];
    if (!mask[i] && mask[i - 1] && small(g) && g.char.trim() && near(glyphs[i - 1], g, 1.6)) mask[i] = true;
  }
  for (let i = n - 2; i >= 0; i--) {
    const g = glyphs[i];
    if (!mask[i] && mask[i + 1] && small(g) && g.char.trim() && near(g, glyphs[i + 1], 1.6)) mask[i] = true;
  }
  // A short span of tightly set signs or digits between two math fonts.
  for (let i = 0; i < n;) {
    if (mask[i]) {
      i++;
      continue;
    }
    const start = i;
    while (i < n && !mask[i]) i++;
    if (start && i < n && i - start <= 8 && near(glyphs[start - 1], glyphs[start], 2.2)
        && glyphs.slice(start, i).every((g, j) => ROMAN.has(g.char) && near(g, glyphs[start + j + 1], 2.2))) {
      mask.fill(true, start, i);
    }
  }
  for (let i = 1; i < n; i++) {
    if (!mask[i] && mask[i - 1] && "0123456789)]}|".includes(glyphs[i].char)
        && near(glyphs[i - 1], glyphs[i], 1.2)) mask[i] = true;
  }
  for (let i = n - 2; i >= 0; i--) {
    const g = glyphs[i];
    const next = glyphs[i + 1];
    if (mask[i] || !mask[i + 1] || !near(g, next, 1.2)) continue;
    if ("0123456789([{|".includes(g.char)) mask[i] = true;
    else if (small(next) && next.y < g.y - 0.8) {
      // Include the word supporting an otherwise dangling subscript.
      for (let k = i; k >= 0 && !mask[k] && LETTERS.test(glyphs[k].char) && !small(glyphs[k])
          && (k === i || near(glyphs[k], glyphs[k + 1], 0.8)); k--) mask[k] = true;
    }
  }
  if (mathFont === MATH_ONLY) includePowersOfTen(glyphs, mask);
  return mask;
}

// Math fonts also supply text punctuation and list/footnote marks.
// A bare run of Latin letters on one baseline may just be an italic word,
// also in brackets.
function textRun(run) {
  const seeds = run.filter(g => MATH_ONLY.test(g.font));
  if (seeds.every(g => /^[•∙◦·*∗†‡–—−‐'"‘’“”`-]$/u.test(g.char))) return true;
  return run.every(g => g.y === run[0].y && (/^(CMMI|LMMathItalic)/i.test(g.font) || /^[()[\]]$/.test(g.char)))
    && /^[([]*[.,;:]*[a-z]{2,}[.,;:]*[)\]]*$/i.test(run.map(g => g.char).join(""));
}

// Bridge normal math spacing only if the added glyphs finish the expression.
// A new square bracket could start a citation. Only close one already in the run.
function extendTexRuns(runs, glyphs) {
  const operator = /^[+−=<>×÷±∈≤≥≠≈⋅·/-]$/;
  const closes = { "(": ")", "[": "]", "{": "}" };
  for (const [k, item] of runs.entries()) {
    const { run } = item;
    const last = run.at(-1);
    if (item.broken || /[.;:]/.test(last.char)) continue;
    const stack = [];
    function trackBracket({ char }) {
      if (/^[([{]$/.test(char)) stack.push(closes[char]);
      else if (/^[)\]}]$/.test(char)) return stack.pop() === char;
      return true;
    }
    if (!run.every(trackBracket) || (!stack.length && !operator.test(last.char))) continue;
    const next = runs[k + 1];
    const onRow = i => glyphs[i] && Math.abs(glyphs[i].y - last.y) < 0.5
      && near(glyphs[i - 1], glyphs[i], 0.32 * last.size);
    let i = item.start + run.length;
    while (i !== next?.start && onRow(i)) {
      const g = glyphs[i];
      if (!/^CMR\d/i.test(g.font)) break;
      if (g.char === stack.at(-1) || g.char === "(") trackBracket(g);
      else if (!/^\d$/.test(g.char) && !operator.test(g.char) && !(stack.length && g.char === ",")) break;
      if (/^\d$/.test(g.char) && /^\d$/.test(glyphs[i - 1].char) && gap(glyphs[i - 1], g) >= 1.2) break;
      i++;
      if (!stack.length && /[)\]}]/.test(g.char)) {
        // Retain a tightly attached exponent, as in [-1,1]².
        while (i !== next?.start && /^CMR\d/i.test(glyphs[i]?.font) && /^\d$/.test(glyphs[i].char)
            && glyphs[i].size < 0.85 * last.size && glyphs[i].y > last.y + 0.8
            && glyphs[i].y < last.y + 0.75 * last.size && near(glyphs[i - 1], glyphs[i], 1.2)) i++;
        break;
      }
    }
    if (i <= item.end) continue;
    // A script on the closing bracket may start the next run, as in (x+1)^{2-n}.
    const attached = i === next?.start && near(glyphs[i - 1], glyphs[i], 1.2) && !/[.,;:]/.test(glyphs[i].char);
    if (operator.test(glyphs[i - 1].char) || stack.length || attached) {
      if (i !== next?.start || next.broken || !(attached || onRow(i)) || glyphs[i].char === ".") continue;
      if (!next.run.every(trackBracket) || stack.length || operator.test(next.run.at(-1).char)) continue;
      i = next.start + next.run.length;
      runs.splice(k + 1, 1);
    }
    run.push(...glyphs.slice(item.start + run.length, i));
    item.end = i;
    item.right = Math.max(...run.map(g => g.x + g.width));
  }
}

function runsOf(glyphs, body, mathFont) {
  const mask = mathMask(glyphs, body, mathFont);
  const runs = [];
  let continuation = -1;
  for (let i = 0; i < mask.length;) {
    if (!mask[i]) {
      i++;
      continue;
    }
    const start = i++;
    let broken = start === continuation;
    while (mask[i]) {
      const a = glyphs[i - 1];
      const b = glyphs[i];
      const dy = Math.abs(a.y - b.y);
      if (b.x < a.x - 20 && dy > 8) {
        broken = true;
        continuation = i;
        break;
      }
      if (gap(a, b) > 12 || dy > 30) break;
      i++;
    }
    const run = glyphs.slice(start, i);
    if (!run.some(g => mathFont.test(g.font))) continue;
    while (run.length > 1 && !mathFont.test(run.at(-1).font) && ".,;:".includes(run.at(-1).char)) run.pop();
    if (mathFont === MATH_ONLY && textRun(run)) continue;
    runs.push({ run, broken, start, end: i,
      left: Math.min(...run.map(g => g.x)), right: Math.max(...run.map(g => g.x + g.width)) });
  }
  if (mathFont === MATH_ONLY) extendTexRuns(runs, glyphs);
  const claimed = new Set(runs.flatMap(r => r.run));
  const text = glyphs.filter(g => !claimed.has(g) && g.size > 0.8 * body);
  const small = glyphs.filter(g => !claimed.has(g) && g.size < 0.85 * body && g.char.trim());
  const inline = runs.filter(item => {
    const { run, left, right } = item;
    const size = Math.max(...run.map(g => g.size));
    const ys = run.filter(g => g.size >= 0.9 * size && !g.font.startsWith("CMEX")).map(g => g.y).sort((a, b) => a - b);
    const mid = Math.floor(ys.length / 2);
    const y = !ys.length ? run[0].y : ys.length % 2 ? ys[mid] : (ys[mid - 1] + ys[mid]) / 2;
    // A second script can be painted back at the base after the first one.
    item.loose = small.some(g => g.size < 0.85 * size && g.x + g.width > left - 1.2 && g.x < right + 1.2
      && Math.abs(g.y - y) > 0.8 && Math.abs(g.y - y) < 0.75 * size);
    const tol = size >= 0.85 * body ? 1 : 5;
    let letters = 0;
    let adjacent = false;
    for (const g of text) {
      if (Math.abs(g.y - y) >= tol) continue;
      const before = left - (g.x + g.width) + 1;
      const after = g.x - right + 1;
      if ((before >= 0 && before <= 15) || (after >= 0 && after <= 15)) adjacent = true;
      if (left - 130 < g.x && g.x < right + 130 && LETTERS.test(g.char)) letters++;
      if (adjacent && letters >= 3) return true;
    }
    return false;
  });
  const kept = new Set(inline.flatMap(item => item.run));
  for (const item of inline) {
    const { left, right } = item;
    // A jump after stacked scripts can split off a piece with no nearby prose.
    for (const i of [item.start - 1, item.end]) {
      const g = glyphs[i];
      if (mask[i] && !kept.has(g) && !/^[.,;:]$/.test(g.char)
          && g.x < right + 12 && g.x + g.width > left - 12) item.broken = true;
    }
  }
  return inline;
}

function formulaRules(glyphs, rules, used) {
  const left = Math.min(...glyphs.map(g => g.x0)) - 1;
  const right = Math.max(...glyphs.map(g => g.x1)) + 2;
  const bottom = Math.min(...glyphs.map(g => g.y0)) - 1.5;
  const top = Math.max(...glyphs.map(g => g.y1)) + 3;
  const inside = [];
  for (const r of rules) {
    const y = points((r.y0 + r.y1) / 2);
    if (left <= points(r.x0) && points(r.x1) <= right && bottom <= y && y <= top) {
      used.add(r);
      inside.push({ x0: points(r.x0), x1: points(r.x1), y0: points(r.y0), y1: points(r.y1),
        thickness: points(r.thickness) });
    }
  }
  return inside;
}

// A one-sided bar can pass typesetting even when a Roman numerator or
// denominator was left in the text. Compare baselines across the bar so
// ordinary prose on the next line does not invalidate a real overline.
function splitFraction(run, rules, glyphs, body) {
  return rules.some(r => {
    const y = (r.y0 + r.y1) / 2;
    const underBar = g => {
      const x = points(g.x + g.width / 2);
      return r.x0 <= x && x <= r.x1;
    };
    const part = run.filter(underBar);
    if (!part.length) return false;
    const above = points(part[0].y) > y;
    if (part.some(g => (points(g.y) > y) !== above)) return false;
    return glyphs.some(g => g.char.trim() && underBar(g) && (points(g.y) > y) !== above
      && part.some(p => Math.abs(p.y - g.y) < body));
  });
}

// A nearby unclaimed bar with text above and below can be a fraction
// whose numerator and denominator were both set in the body font.
function markLoose(runs, glyphs, body, rules, used) {
  for (const r of rules) {
    if (used.has(r) || r.x1 - r.x0 > 140 || r.thickness > 0.9) continue;
    const y = (r.y0 + r.y1) / 2;
    const inside = g => r.x0 - 1 <= g.x && g.x + g.width <= r.x1 + 1.5;
    if (!glyphs.some(g => inside(g) && 0 < g.y - y && g.y - y < 9)
        || !glyphs.some(g => inside(g) && 1 < y - g.y && y - g.y < 13 && g.size < 0.95 * body)) continue;
    for (const { run, left, right, formula } of runs) {
      if (Math.abs(run[0].y - y) >= 9) continue;
      if ((-3 < r.x0 - right && r.x0 - right < 14) || (-3 < left - r.x1 && left - r.x1 < 14)
          || (left >= r.x0 - 2 && right <= r.x1 + 2)) formula.loose = true;
    }
  }
}

function combineNotIn(glyphs, comparison) {
  if (!glyphs.some(g => g.command === "\\in")) return glyphs;
  const result = [];
  for (let i = 0; i < glyphs.length; i++) {
    const a = glyphs[i], b = glyphs[i + 1];
    const slash = a.symbol === "slash" ? i : i + 1;
    const element = slash === i ? b : a;
    if (element?.command === "\\in" && glyphs[slash]?.symbol === "slash" && Math.abs(a.y - b.y) < 0.5
        && Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > Math.min(a.x1 - a.x0, b.x1 - b.x0) / 2) {
      // MathJax's ∉ decomposes to ∈ and a combining stroke. Keep both PDF indices.
      comparison[slash].char = "\u0338";
      result.push({ ...element, command: "\\notin" });
      i++;
    } else result.push(a);
  }
  return result;
}

function inlinePdfFormulas(page, body, mathFont = MATH) {
  if (!body || !page.glyphs.some(g => mathFont.test(g.font) && !g.rotated)) return [];
  const glyphs = page.glyphs.filter(g => !g.rotated);
  const runs = runsOf(glyphs, body, mathFont);
  const horizontal = page.rules.filter(r => r.x1 - r.x0 >= 2 * Math.max(r.y1 - r.y0, r.thickness));
  const used = new Set();
  for (const item of runs) {
    const resolved = item.run.map(resolveGlyph);
    const rules = formulaRules(resolved, horizontal, used);
    const comparison = resolved.map(comparisonGlyph);
    const latex = restoreFormula(combineNotIn(resolved, comparison), rules);
    if (mathFont === MATH_ONLY && /\\(?:over|under)line/.test(latex)
        && splitFraction(item.run, rules, glyphs, body)) item.loose = true;
    item.formula = {
      latex, glyphs: comparison,
      rules: rules.map(r => ({ x0: rounded(r.x0, 2), x1: rounded(r.x1, 2), y: rounded((r.y0 + r.y1) / 2, 2) })),
      broken: item.broken, rows: latex.includes("\\begin{matrix}"), loose: item.loose, odd: oddCharacters(resolved),
    };
  }
  markLoose(runs, glyphs, body, horizontal, used);
  return runs.map(item => item.formula);
}

module.exports = { pdfMathBodySize, inlinePdfFormulas };
