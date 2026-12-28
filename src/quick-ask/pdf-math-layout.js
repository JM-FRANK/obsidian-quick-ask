// Geometry shared by rule recognition and row parsing, in TeX points.
const { symbols, thickness } = require("./pdf-math-data");

const EPS = 0.02;
const cx = u => (u.x0 + u.x1) / 2;
const cy = u => (u.y0 + u.y1) / 2;
const left = u => u.x0 - u.lead;
const right = u => u.x1 + u.trail;
const order = (a, b) => a.x0 - b.x0 || b.y - a.y;

function bounds(items) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const item of items) {
    x0 = Math.min(x0, item.x0);
    y0 = Math.min(y0, item.y0);
    x1 = Math.max(x1, item.x1);
    y1 = Math.max(y1, item.y1);
  }
  return { x0, y0, x1, y1 };
}

function composite(items, latex, y, size, extra) {
  return { ...bounds(items), latex, y, size, atom: 0, lead: 0, trail: 0, ...extra };
}

function groupAdjacent(items, adjacent) {
  const groups = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && adjacent(last.at(-1), item)) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

// The widest cluster at the largest size determines the row baseline.
function baseline(items, ctx) {
  const size = Math.max(...items.map(u => u.size));
  const full = items.filter(u => u.size >= size - EPS).sort((a, b) => a.y - b.y);
  let widest = 0;
  let y = 0;
  for (const row of groupAdjacent(full, (a, b) => b.y - a.y <= ctx.tol)) {
    let sum = 0, width = 0;
    for (const u of row) {
      const weight = Math.max(u.x1 - u.x0, 0.05);
      sum += weight * u.y;
      width += weight;
    }
    if (width > widest) {
      widest = width;
      y = sum / width;
    }
  }
  return y;
}

function ruleThickness(size) {
  return thickness[size < 7.5 ? 0 : size < 8.5 ? 1 : size < 9.5 ? 2 : 3] * size;
}

// Text, script and scriptscript. Cramping affects pdfmath's confidence
// calculation only. Style inference for bars uses nominal size ratios.
function styles(glyphs) {
  const sizes = [];
  for (const size of glyphs.map(g => g.size).sort((a, b) => b - a)) {
    if (!sizes.length || size < sizes.at(-1) * 0.95) sizes.push(size);
    if (sizes.length === 3) break;
  }
  const text = sizes[0];
  sizes[1] ??= text * 0.7;
  sizes[2] ??= sizes[1] * (5 / 7);
  const levels = sizes.map((size, level) => {
    const [xHeight, quad, axis] = symbols[size < 6 ? 0 : size < 8 ? 1 : 2];
    return {
      text, level, size, tol: Math.max(0.05, 0.005 * text), pad: Math.max(0.1, 0.02 * text),
      xHeight: xHeight * size, quad: quad * size, axis: axis * size, thick: ruleThickness(size),
      wide: 5 / 18 * (quad * size || size),
    };
  });
  for (const ctx of levels) ctx.script = levels[ctx.level + 1] ?? ctx;
  return levels;
}

module.exports = { EPS, cx, cy, left, right, order, bounds, composite, groupAdjacent, baseline, ruleThickness, styles };
