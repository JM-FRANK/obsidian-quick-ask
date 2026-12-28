// pdfmath 0.1.0 row parser. Emit LaTeX as each unit is built. Later
// passes need its geometry, atom class and script grouping, not a tree.
const data = require("./pdf-math-data");
const { rounded } = require("./pdf-math-fonts");
const { EPS, cx, cy, left, right, order, bounds, composite, groupAdjacent, baseline } = require("./pdf-math-layout");

const TEXT = ["OT1", "OT1TT", "CMTI", "CMSS"];
const LETTERLIKE = "∞∂ℵℓ℘∅ℜℑ⊤⊥ıȷαβγδεϵζηθϑικλμνξπϖρϱσςτυϕφχψωΓΔΘΛΞΠΣΥΦΨΩ";
const ESCAPE = { "~": "\\textasciitilde{}", "^": "\\textasciicircum{}", "\\": "\\backslash" };
const overlap = (a, b) => Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);
const accent = u => u.role === "ACCENT" || data.accents.includes(u.symbol);
const neutral = u => data.neutral.includes(u.base);

function leafLatex(text, kind, glyph) {
  if (text === "…") return "\\ldots";
  if (text === "⋯") return "\\cdots";
  if (kind === "unknown") return "";
  const { command, encoding, variant } = glyph;
  if (command && kind !== "letter") return command;
  const body = command || (/^[ -~]+$/.test(text)
    ? text.replace(/[#\$%&_{}~^\\]/g, c => ESCAPE[c] ?? "\\" + c) : text);
  const alphabet = variant === "italic" && TEXT.includes(encoding) ? "\\mathit" : data.alphabets[variant];
  return !alphabet || body.startsWith("\\") || kind === "large" ? body : alphabet + "{" + body + "}";
}

function leaf(g, ctx) {
  const { text, atom, role } = g;
  const letters = /^\p{L}+$/u.test(text);
  const kind = role === "LARGE_OP" ? "large" : !text ? "unknown" : /^\p{Nd}+$/u.test(text) ? "number"
    : atom >= 2 && atom <= 6 ? "operator" : letters || LETTERLIKE.includes(text) ? "letter" : "operator";
  const roman = letters && !g.merged && ["OT1", "CMSS", "OT1TT"].includes(g.encoding);
  let y = g.y;
  if (["LARGE_OP", "DELIM_OPEN", "DELIM_CLOSE", "DELIM_PIECE"].includes(role) || neutral(g)) {
    const axis = Math.abs(g.size - ctx.size) > EPS && ctx.size > 0 ? g.size * 0.25 : ctx.axis;
    y += 0.5 * ((g.y1 - y) - (y - g.y0)) - axis;
  }
  return { ...g, y, kind, roman, latex: leafLatex(text, kind, g), lead: 0, trail: g.italic };
}

function adjacent(a, b, ctx) {
  const gap = b.x0 - a.x1;
  return Math.abs(a.y - b.y) <= ctx.tol && Math.abs(a.size - b.size) <= EPS
    && -0.3 * ctx.size <= gap && gap <= 0.02 * ctx.size;
}

function mergeLane(units, ctx) {
  const out = [];
  for (let i = 0; i < units.length;) {
    const u = units[i];
    let end = i + 1;
    const dots = u.kind === "operator" && (u.text === "." || u.text === "⋅");
    for (; end < units.length; end++) {
      const v = units[end];
      const previous = units[end - 1];
      if (dots) {
        if (v.kind !== "operator" || v.text !== u.text || Math.abs(v.y - u.y) > ctx.tol
            || v.x0 - previous.x1 > 0.45 * ctx.size) break;
      } else if (u.kind === "number") {
        const decimal = v.kind === "operator" && v.text === "." && units[end + 1]?.kind === "number";
        if ((!decimal && v.kind !== "number") || !adjacent(previous, v, ctx)) break;
      } else if (u.kind !== "letter" || !u.roman || !v.roman || v.kind !== "letter" || !adjacent(previous, v, ctx)) break;
    }
    if (end - i < (dots ? 3 : 2)) {
      out.push(u);
      i++;
      continue;
    }
    const group = units.slice(i, end);
    const last = group.at(-1);
    const text = dots ? (u.text === "." ? "…" : "⋯") : group.map(g => g.text).join("");
    const merged = { kind: u.kind, text, variant: u.variant, encoding: u.encoding, x0: u.x0, x1: last.x1 };
    if (!dots) Object.assign(merged, { y0: last.y0, y1: last.y1, trail: last.trail });
    const base = dots ? u : last;
    out.push(composite(group, leafLatex(text, u.kind, merged), base.y, base.size, merged));
    i = end;
  }
  return out;
}

function mergeLeaves(units, ctx) {
  const plain = units.filter(u => !accent(u));
  const lanes = groupAdjacent([...plain].sort((a, b) => b.y - a.y || a.x0 - b.x0),
    (a, b) => Math.abs(a.y - b.y) <= ctx.tol);
  const merged = lanes.length > 1 ? lanes.flatMap(row => mergeLane(row, ctx)) : mergeLane(plain, ctx);
  return merged.concat(units.filter(accent)).sort(order);
}

function scriptsText(base, sub, sup) {
  return base + (sub == null ? "" : "_{" + sub + "}") + (sup == null ? "" : "^{" + sup + "}");
}

function attachLimits(units, ctx) {
  const used = new Set();
  const replacements = new Map();
  for (const op of units) {
    if (op.kind !== "large" || used.has(op)) continue;
    const candidates = units.filter(u => u !== op && !used.has(u) && u.size <= op.size + EPS && !overlap(u, op));
    const seeds = candidates.filter(u => u.kind !== "large" && u.x0 < op.x1 - EPS
      && cx(u) >= op.x0 - ctx.pad && cx(u) <= op.x1 + ctx.pad && Math.abs(u.y - op.y) > ctx.tol);
    if (!seeds.length) continue;
    function extend(group) {
      if (!group.length) return null;
      const members = new Set(group);
      let count;
      do {
        count = members.size;
        const { x0, x1 } = bounds(members);
        for (const u of candidates) {
          if (Math.abs(u.y - group[0].y) <= ctx.tol && x0 - ctx.wide <= u.x1 && u.x0 <= x1 + ctx.wide) members.add(u);
        }
      } while (members.size > count);
      for (const u of members) used.add(u);
      return units.filter(u => members.has(u));
    }
    const upper = extend(seeds.filter(u => u.y > op.y));
    const lower = extend(seeds.filter(u => u.y <= op.y));
    const latex = scriptsText(op.latex + "\\limits", lower && parseRow(lower, ctx.script), upper && parseRow(upper, ctx.script));
    replacements.set(op, composite([op, ...(upper ?? []), ...(lower ?? [])], latex, op.y, op.size,
      { atom: 1, grouped: true }));
  }
  return units.filter(u => !used.has(u)).map(u => replacements.get(u) ?? u);
}

function attachAccents(units, ctx) {
  const used = new Set();
  const replacements = new Map();
  for (const mark of units.filter(accent)) {
    let best;
    let error = Infinity;
    for (const u of units) {
      if (accent(u) || Math.abs(u.size - mark.size) > EPS || mark.y < u.y - ctx.tol
          || Math.min(u.x1, mark.x1) <= Math.max(u.x0, mark.x0)) continue;
      const height = u.y1 - u.y;
      const want = u.y + height - Math.min(height, ctx.xHeight);
      const x = u.x0 + 0.5 * (u.x1 - u.x0 - (mark.x1 - mark.x0));
      const distance = Math.abs(mark.y - want) + 0.5 * Math.abs(mark.x0 - x);
      if (distance < error) {
        best = u;
        error = distance;
      }
    }
    if (!best || error > 3 * ctx.pad + 0.5 * ctx.size) continue;
    used.add(mark);
    const latex = (data.accentCommands[mark.symbol] ?? "\\hat") + "{" + best.latex + "}";
    const { x0, x1, lead, trail, atom } = best;
    replacements.set(best, composite([best, mark], latex, best.y, best.size, { x0, x1, lead, trail, atom, grouped: true }));
  }
  return units.filter(u => !used.has(u)).map(u => replacements.get(u) ?? u);
}

function matchingFence(units, i) {
  const u = units[i];
  const opens = v => v.role === "DELIM_OPEN" || (v.role === "DELIM_PIECE" && v.side === "left");
  if (opens(u)) {
    let depth = 1;
    for (let j = i + 1; j < units.length; j++) {
      const v = units[j];
      if (opens(v)) depth++;
      else if (v.role === "DELIM_CLOSE" || (v.role === "DELIM_PIECE" && v.side === "right")) depth--;
      if (!depth) return j;
    }
  } else if (neutral(u) && u.symbol !== "slash") {
    const same = units.filter(v => v.base === u.base && v.symbol !== "slash");
    const position = same.indexOf(u);
    if (!(same.length % 2) && !(position % 2)) {
      const j = units.indexOf(same[position + 1]);
      if (j > i + 1) return j;
    }
  }
  return -1;
}

function pairFences(units, ctx) {
  const out = [];
  for (let i = 0; i < units.length; i++) {
    const a = units[i];
    const j = matchingFence(units, i);
    if (j < 0) {
      out.push(a);
      continue;
    }
    const b = units[j];
    const between = units.slice(i + 1, j);
    const inside = between.filter(u => overlap(a, u) || overlap(b, u));
    const body = inside.length ? inside : between;
    const axis = a.y + ctx.axis;
    const stretch = (a.rank > 0 || a.merged) && [a, b].every(u => Math.abs(rounded(cy(u) - axis, 5)) <= ctx.pad);
    const open = data.delimiters[a.symbol]?.[0] ?? a.text;
    const close = data.delimiters[b.symbol]?.[1] ?? b.text;
    const latex = (stretch ? "\\left" : "") + open + " " + parseRow(body, ctx) + " " + (stretch ? "\\right" : "") + close;
    out.push(composite([a, b, ...body], latex, a.y, Math.max(a.size, b.size), { atom: 7 }));
    for (const u of between) if (!body.includes(u)) out.push(u);
    i = j;
  }
  return out;
}

function splitRows(units, ctx, full) {
  const rows = groupAdjacent([...units].sort((a, b) => b.y - a.y), (a, b) => a.y - b.y <= 0.5 * ctx.text);
  if (rows.length < 2) return null;
  const { x0, x1 } = bounds(units);
  for (const row of rows) {
    if (row.every(u => u.size < full - EPS)) return null;
    row.sort((a, b) => a.x0 - b.x0);
    if ((bounds(row).x1 - row[0].x0) / Math.max(x1 - x0, 1e-6) < 0.12) return null;
  }
  return rows;
}

function columns(rows, ctx) {
  const gaps = rows.flatMap(row => row.slice(1).map((u, i) => left(u) - right(row[i])));
  const separators = gaps.filter(g => g > 1.25 * ctx.wide);
  if (!separators.length) return null;
  const inner = gaps.filter(g => g <= 1.25 * ctx.wide);
  const threshold = ((inner.length ? Math.max(...inner) : ctx.wide) + Math.min(...separators)) / 2;
  const grid = rows.map(row => {
    let edge = right(row[0]);
    return groupAdjacent(row, (_, u) => {
      const gap = left(u) - edge;
      edge = Math.max(edge, right(u));
      return gap <= threshold;
    });
  });
  return grid.every(r => r.length === grid[0].length) ? grid : null;
}

function matrix(rows, grid, ctx) {
  const lines = (grid ?? rows.map(r => [r])).map(row => row.map(cell => parseRow(cell, ctx)).join(" & "));
  const latex = "\\begin{matrix} " + lines.join(" \\\\ ") + " \\end{matrix}";
  const items = rows.flat();
  return composite(items, latex, rows[Math.floor(rows.length / 2)][0].y, Math.max(...items.map(u => u.size)));
}

// First look for a block next to a single baseline. Only then consider
// splitting the entire expression into multiple rows.
function alignedBlock(units, ctx, y, full) {
  if (units.length < 3) return null;
  const candidates = [];
  for (const u of [...units].sort((a, b) => b.y - a.y)) {
    if (!candidates.length || Math.abs(candidates.at(-1) - u.y) > ctx.tol) candidates.push(u.y);
  }
  for (const line of candidates.sort((a, b) => Math.abs(a - y) - Math.abs(b - y))) {
    const inside = units.filter(u => Math.abs(u.y - line) > ctx.tol);
    if (inside.length < 2 || inside.some(u => u.size < full - EPS)) continue;
    const rows = splitRows(inside, ctx, full);
    if (!rows) continue;
    const grid = columns(rows, ctx);
    if (!grid && rows.some(r => r.length > 1)) continue;
    const outside = units.filter(u => Math.abs(u.y - line) <= ctx.tol);
    const { x0, x1 } = bounds(inside);
    if (outside.some(u => x0 - ctx.pad < cx(u) && cx(u) < x1 + ctx.pad)) continue;
    return [...outside, matrix(rows, grid, ctx)].sort(order);
  }
  return null;
}

function scriptCut(leading, ctx) {
  let floor = Infinity;
  let cut = null;
  for (const u of [...leading].sort((a, b) => b.y1 - a.y1)) {
    if (floor !== Infinity && u.y1 < floor - 2 * ctx.thick) {
      cut = [cut?.[0] ?? floor, u.y1];
      floor = u.y0;
    } else floor = Math.min(floor, u.y0);
  }
  return cut && (cut[0] + cut[1]) / 2;
}

function scriptBase(u) {
  if (u.kind === "large") return u.latex + "\\nolimits";
  if (u.grouped) return "{{}" + u.latex + "}";
  if (u.kind && /^(?:.|\\[A-Za-z@]+(?:\{.*\})?)$/su.test(u.latex)) return u.latex;
  return "{" + u.latex + "}";
}

function attachScript(base, pending, ctx) {
  const assigned = pending.filter(u => left(u) <= right(base) + ctx.pad);
  if (!assigned.length) assigned.push(pending.reduce((a, b) => left(a) <= left(b) ? a : b));
  const cut = scriptCut(assigned, ctx);
  const first = items => items.reduce((a, b) => a.x0 <= b.x0 ? a : b);
  const above = u => u.y > base.y;
  const upper = above(first(assigned));
  let edge = Math.max(...assigned.map(right));
  let count;
  do {
    count = assigned.length;
    for (const u of pending) {
      if (assigned.includes(u)) continue;
      const limit = above(u) === upper || cut != null ? ctx.script.wide : ctx.tol;
      if (left(u) > edge + limit) continue;
      const group = assigned.filter(a => above(a) === above(u));
      if (group.length) {
        const lead = first(group);
        if (Math.abs(u.y - lead.y) > ctx.tol && u.size >= lead.size - EPS) continue;
      }
      assigned.push(u);
      edge = Math.max(edge, right(u));
    }
  } while (count < assigned.length);

  const sup = [], sub = [];
  for (const u of assigned) {
    const high = cut == null ? upper : cy(u) > cut;
    (high ? sup : sub).push(u);
  }
  let reach = sub.length ? base.x1 : right(base);
  function pack(group) {
    if (!group.length) return null;
    const last = group.reduce((a, b) => a.x1 >= b.x1 ? a : b);
    reach = Math.max(reach, right(last) + 0.5);
    return parseRow(group, ctx.script);
  }
  const latex = scriptsText(scriptBase(base), pack(sub), pack(sup));
  const unit = composite([base, ...assigned], latex, base.y, base.size,
    { atom: base.atom, lead: base.lead, grouped: true });
  unit.trail = Math.max(0, reach - unit.x1);
  return [unit, pending.filter(u => !assigned.includes(u))];
}

function attachScripts(units, ctx) {
  const y = baseline(units, ctx);
  const onRow = u => Math.abs(u.y - y) <= ctx.tol;
  const main = units.filter(onRow);
  const size = main.length ? Math.max(...main.map(u => u.size)) : ctx.size;
  const out = [];
  for (let i = 0; i < units.length;) {
    let base = units[i++];
    let pending = [];
    while (i < units.length) {
      const u = units[i];
      if ((onRow(u) && u.size >= size - EPS) || u.x0 < base.x1 - ctx.pad
          || u.size > base.size + EPS || u.size > ctx.script.size + EPS) break;
      pending.push(u);
      i++;
    }
    // pdfmath divides by the base size when measuring a script shift.
    if (pending.length && !base.size) ctx.failed = true;
    while (pending.length) [base, pending] = attachScript(base, pending, ctx);
    out.push(base);
  }
  return out.sort(order);
}

function joinRow(units, ctx) {
  // A collapsed text matrix gives zero math quad. The original raises
  // on the first gap and the batch returns an unrestored formula.
  if (units.length > 1 && !ctx.quad) ctx.failed = true;
  // TeX demotes binary operators in unary positions before adding glue.
  const classes = units.map(u => u.atom);
  for (let i = 0; i < classes.length; i++) {
    if (classes[i] === 2 && (!i || [2, 1, 3, 4, 6].includes(classes[i - 1]))) classes[i] = 0;
  }
  for (let i = 1; i < classes.length; i++) {
    if ([3, 5, 6].includes(classes[i]) && classes[i - 1] === 2) classes[i - 1] = 0;
  }
  const parts = [];
  for (const [i, u] of units.entries()) {
    if (i) {
      const gap = left(u) - right(units[i - 1]);
      const mu = gap / (ctx.quad / 18);
      const nearest = mu <= 1.5 ? 0 : mu <= 3.5 ? 3 : mu <= 4.5 ? 4 : 5;
      const expected = data.spacing[ctx.level ? 1 : 0][classes[i - 1]][classes[i]];
      if (gap > 0.02 * ctx.size && nearest && nearest !== expected) {
        const width = rounded(gap / Math.max(ctx.size, 1e-6) * 18, 3);
        parts.push("\\mskip " + width.toFixed(3) + "mu");
      }
    }
    if (u.latex) parts.push(u.latex);
  }
  return parts.join(" ");
}

function parseRow(input, ctx) {
  if (!input.length) return "";
  let units = mergeLeaves([...input].sort(order), ctx);
  const y = baseline(units, ctx);
  units = attachLimits(units, ctx);
  units = attachAccents(units, ctx);
  units = pairFences(units, ctx);
  const full = Math.max(...units.map(u => u.size));
  const block = alignedBlock(units, ctx, y, full);
  if (block) units = block;
  else {
    const rows = splitRows(units, ctx, full);
    if (rows) return matrix(rows, columns(rows, ctx), ctx).latex;
  }
  return joinRow(attachScripts(units, ctx), ctx);
}

module.exports = { leaf, parseRow };
