// Collapse drawn rules from the outside in before parsing each row.
// A recursive group always loses its enclosing bar.
const { accents } = require("./pdf-math-data");
const { EPS, cx, cy, order, bounds, composite, groupAdjacent, baseline, ruleThickness, styles } = require("./pdf-math-layout");
const { leaf, parseRow } = require("./pdf-math-row");

function mergePieces(glyphs, tol) {
  const runs = [];
  const groups = new Map();
  for (const g of glyphs) {
    if (!g.extensible) {
      runs.push(g);
      continue;
    }
    const key = [g.font, g.base, g.side].join("/");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.x0 - b.x0);
    for (const column of groupAdjacent(group, (a, b) => b.x0 - a.x0 <= tol)) {
      column.sort((a, b) => b.y1 - a.y1);
      for (const parts of groupAdjacent(column, (a, b) => b.y1 <= a.y0 + tol)) {
        const head = parts[0];
        const run = { ...head, ...bounds(parts), merged: parts.length > 1 };
        if (run.merged && head.base === "bracket" && head.role === "DELIM_PIECE") {
          const top = parts.some(p => p.piece === "tp");
          const bottom = parts.some(p => p.piece === "bt");
          if (top !== bottom) run.base = top ? "ceiling" : "floor";
        }
        runs.push(run);
      }
    }
  }
  return runs.sort((a, b) => a.x0 - b.x0 || b.y1 - a.y1);
}

function centered(u, bar, pad) {
  return bar.x0 - pad <= cx(u) && cx(u) <= bar.x1 + pad;
}

function horizontal(r) {
  return r.x1 - r.x0 >= 2 * Math.max(r.y1 - r.y0, r.thickness);
}

function nearest(items, score) {
  let best, distance = Infinity;
  for (const item of items) {
    const value = score(item);
    if (value < distance) {
      distance = value;
      best = item;
    }
  }
  return best;
}

// Overlapping vertical bands form a block. Operators, radicals and rules
// can also bridge a gap to their nearest neighbours above and below.
function block(items, seed, ctx) {
  const links = new Map(items.map(u => [u, []]));
  for (const u of items) {
    if (u.role !== "LARGE_OP" && u.role !== "RADICAL" && !(u.thickness != null && horizontal(u))) continue;
    const column = items.filter(v => v !== u && centered(v, u, ctx.pad));
    const above = nearest(column.filter(v => v.y0 >= u.y1 - ctx.pad), v => v.y0);
    const below = nearest(column.filter(v => v.y1 <= u.y0 + ctx.pad), v => -v.y1);
    for (const v of [above, below]) {
      if (!v) continue;
      links.get(u).push(v);
      links.get(v).push(u);
    }
  }
  const seen = new Set([seed]);
  for (const u of seen) {
    for (const v of links.get(u)) seen.add(v);
    for (const v of items) {
      const overlap = Math.min(u.y1, v.y1) - Math.max(u.y0, v.y0);
      if (overlap > -0.5 * ctx.xHeight) seen.add(v);
    }
  }
  return items.filter(u => seen.has(u));
}

function claimSide(pool, above, runs, bar, ctx) {
  if (!pool.length) return [];
  const seed = nearest(pool, u => above ? u.y0 : -u.y1);
  const claimed = new Set(block(pool, seed, ctx));
  // Pull in isolated rows unless their baseline continues past this bar.
  for (const u of pool) {
    if (claimed.has(u)) continue;
    const y = u.y ?? cy(u);
    if (runs.some(v => v !== u && !centered(v, bar, ctx.pad) && Math.abs(v.y - y) <= ctx.tol)) continue;
    for (const v of block(pool, u, ctx)) claimed.add(v);
  }
  return [...claimed];
}

function span(items) {
  if (!items.length) return 0;
  const { x0, x1 } = bounds(items);
  return x1 - x0;
}

function barParts(bar, runs, rules, ctx) {
  const above = [], below = [];
  for (const u of [...runs, ...rules]) {
    if (u === bar) continue;
    if (accents.includes(u.symbol)) {
      if (centered(u, bar, ctx.pad)) (u.y1 <= bar.y0 + EPS ? below : above).push(u);
    } else if (bar.x0 - ctx.pad <= u.x0 && u.x1 <= bar.x1 + ctx.pad) {
      (cy(u) > bar.y1 ? above : below).push(u);
    }
  }
  if (above.every(u => accents.includes(u.symbol))) above.length = 0;
  const num = claimSide(above, true, runs, bar, ctx);
  const den = claimSide(below, false, runs, bar, ctx);
  // TeX makes a fraction bar as wide as its wider part.
  for (let i = 0; i < 8; i++) {
    if (Math.max(span(num), span(den)) >= bar.x1 - bar.x0 - ctx.pad) break;
    let side = span(num) <= span(den) ? num : den;
    const remaining = group => (group === num ? above : below).filter(u => !group.includes(u));
    if (!remaining(side).length) side = side === num ? den : num;
    const rest = remaining(side);
    if (!rest.length) break;
    side.push(...block(rest, nearest(rest, u => Math.abs(cy(u) - cy(bar))), ctx));
  }
  return { num, den };
}

function anchors(runs, rules, ctx) {
  const candidates = [];
  const overbars = new Set();
  const tol = 3 * Math.max(0.08, 0.01 * ctx.text);
  for (const surd of runs) {
    if (surd.role !== "RADICAL") continue;
    const bar = nearest(rules.filter(horizontal), r => {
      const dx = Math.abs(r.x0 - surd.x1);
      const dy = Math.abs(r.y1 - surd.y1);
      return dx <= tol && dy <= tol ? dx + dy : Infinity;
    });
    if (!bar) continue;
    overbars.add(bar);
    const inside = [], index = [];
    for (const u of [...runs, ...rules]) {
      if (u === bar || u === surd) continue;
      if (centered(u, bar, ctx.pad) && surd.y0 - EPS <= cy(u) && cy(u) <= bar.y0 + EPS) inside.push(u);
      else if (u.x1 <= surd.x1 && u.x1 >= surd.x0 - ctx.pad
          && u.size <= ctx.size * 0.6 + EPS && cy(u) > cy(surd)) index.push(u);
    }
    candidates.push({ bar, surd, inside, index, parts: [...inside, ...index] });
  }
  for (const bar of rules) {
    if (overbars.has(bar) || !horizontal(bar) || bar.thickness > 4 * ctx.thick) continue;
    const { num, den } = barParts(bar, runs, rules, ctx);
    if (num.length || den.length) candidates.push({ bar, num, den, parts: [...num, ...den] });
  }
  function area(a) {
    const box = bounds(a.surd ? [...a.parts, a.bar, a.surd] : [...a.parts, a.bar]);
    return Math.max(0, box.x1 - box.x0) * Math.max(0, box.y1 - box.y0);
  }
  return candidates.sort((a, b) => b.parts.length - a.parts.length || area(b) - area(a));
}

function collapse(anchor, ctx, levels) {
  const { bar, surd, inside, index, parts, num, den } = anchor;
  if (surd) {
    if (!inside.length) return null;
    const own = nearest(levels, c => Math.abs(c.size - surd.size));
    const body = parseGroup(inside, own, levels);
    const degree = index.length ? "[" + parseGroup(index, levels[2], levels).latex + "]" : "";
    const latex = "\\sqrt" + degree + "{" + body.latex + "}";
    return composite([surd, bar, ...body.units, ...index], latex, baseline(body.units, own), surd.size,
      { lead: index.length ? ctx.wide : 0 });
  }

  const ratios = [1, 0.7, 0.5];
  let own = nearest(levels, c => Math.abs(ruleThickness(ctx.text * ratios[c.level]) - bar.thickness));
  if (!num.length || !den.length) {
    const inner = parseGroup(parts, own, levels);
    const command = den.length ? "\\overline" : "\\underline";
    return composite([bar, ...inner.units], command + "{" + inner.latex + "}",
      baseline(inner.units, own), own.size, { grouped: !!den.length });
  }
  const sizes = parts.filter(u => u.size != null).map(u => u.size);
  const content = sizes.length ? Math.max(...sizes) : ctx.size;
  const style = ratios.findIndex(ratio => Math.abs(ctx.text * ratio - content) < 0.05 * ctx.text);
  if (style === 2) own = levels[1];
  const top = parseGroup(num, own.script, levels);
  const bottom = parseGroup(den, own.script, levels);
  const latex = bar.thickness <= 0 ? "{" + top.latex + " \\atop " + bottom.latex + "}"
    : "\\frac{" + top.latex + "}{" + bottom.latex + "}";
  return composite([bar, ...top.units, ...bottom.units], latex, cy(bar) - own.axis, own.size,
    { atom: 7, lead: 1.2, trail: 1.2 });
}

function parseGroup(items, ctx, levels) {
  let runs = items.filter(u => u.thickness == null);
  let rules = items.filter(u => u.thickness != null);
  const units = [];
  while (rules.length) {
    const [anchor] = anchors(runs, rules, ctx);
    if (!anchor) break;
    const unit = collapse(anchor, ctx, levels);
    if (!unit) break;
    units.push(unit);
    const claimed = new Set([anchor.bar, anchor.surd, ...anchor.parts]);
    runs = runs.filter(u => !claimed.has(u));
    rules = rules.filter(u => !claimed.has(u));
  }
  for (const run of runs) units.push(leaf(run, ctx));
  for (const rule of rules) units.push(composite([rule], "", cy(rule), ctx.size, { kind: "unknown" }));
  units.sort(order);
  return { units, latex: parseRow(units, ctx) };
}

function restoreFormula(glyphs, rules) {
  if (!glyphs.length) return "";
  const levels = styles(glyphs);
  const runs = mergePieces(glyphs, 4 * levels[0].tol);
  const result = parseGroup([...runs, ...rules], levels[0], levels);
  return levels.some(ctx => ctx.failed) ? "" : result.latex.trim();
}

module.exports = { restoreFormula };
