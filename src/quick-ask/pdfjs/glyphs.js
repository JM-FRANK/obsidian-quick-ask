// PDF coordinates (bp), in painting order. Keep rotated glyphs in the
// page index even though they cannot participate in horizontal formulas.
const IDENTITY = [1, 0, 0, 1, 0, 0];

function multiply([a, b, c, d, x, y], [e, f, g, h, u, v]) {
  return [a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h,
    a * u + c * v + x, b * u + d * v + y];
}

// Transform all four corners before intersecting with the visible page.
function clipped([a, b, c, d, x, y], [left, top, right, bottom], clip) {
  const xs = [], ys = [];
  for (const u of [left, right]) for (const v of [top, bottom]) {
    xs.push(a * u + c * v + x);
    ys.push(b * u + d * v + y);
  }
  return [Math.max(clip[0], Math.min(...xs)), Math.max(clip[1], Math.min(...ys)),
    Math.min(clip[2], Math.max(...xs)), Math.min(clip[3], Math.max(...ys))];
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function addRule(rules, x0, y0, x1, y1, strokeWidth) {
  const thickness = strokeWidth ?? Math.min(x1 - x0, y1 - y0);
  if (strokeWidth != null) {
    if (y1 - y0 <= x1 - x0) {
      const y = (y0 + y1) / 2;
      y0 = y - thickness / 2;
      y1 = y + thickness / 2;
    } else {
      const x = (x0 + x1) / 2;
      x0 = x - thickness / 2;
      x1 = x + thickness / 2;
    }
  }
  if (Math.max(x1 - x0, y1 - y0) >= 0.5 && thickness < 3) {
    rules.push({ x0: round(x0), y0: round(y0), x1: round(x1), y1: round(y1), thickness: round(thickness) });
  }
}

// pdf.js 5.3 packs move, line, cubic and close into one path buffer.
// Only straight subpaths can be rules. A stroked segment has no ink
// thickness in the path itself, unlike a filled rectangle.
function pathRules(rules, state, path, stroke) {
  const [a, b, c, d, x, y] = state.matrix;
  const width = state.lineWidth * (Math.sqrt(Math.abs(a * d - b * c)) || 1);
  let count = 0;
  let curve, x0, x1, y0, y1;
  function finish() {
    if (count >= 2 && !curve) addRule(rules, x0, y0, x1, y1, stroke && count === 2 ? width : null);
  }
  for (let i = 0; i < path.length;) {
    const op = path[i++];
    if (op === 3) continue;
    if (op === 2) {
      curve = true;
      i += 6;
      continue;
    }
    if (op > 1) break;
    const u = path[i++];
    const v = path[i++];
    const px = a * u + c * v + x;
    const py = b * u + d * v + y;
    if (op === 0) {
      finish();
      count = 1;
      curve = false;
      x0 = x1 = px;
      y0 = y1 = py;
    } else if (count) {
      count++;
      x0 = Math.min(x0, px);
      x1 = Math.max(x1, px);
      y0 = Math.min(y0, py);
      y1 = Math.max(y1, py);
    }
  }
  finish();
}

// Accept only one closed, axis-aligned rectangle in pdf.js's packed path.
function rectangle([, paths]) {
  const p = paths?.[0];
  return paths?.length === 1 && p?.length === 13 && p[0] === 0 && p[3] === 1
    && p[6] === 1 && p[9] === 1 && p[12] === 3 && p[1] === p[10] && p[4] === p[7]
    && p[2] === p[5] && p[8] === p[11] && [p[1], p[2], p[7], p[8]];
}

// The font's full ink bounds cover overhangs and descenders that an
// advance width and a baseline miss. Leave unsupported transforms alone.
function outsideClip(state, a, b, c, d, x, y) {
  const { clip, mode, font, size, scale } = state;
  if (!clip || mode || b || c || !(a > 0 && d > 0 && scale > 0 && size > 0)
      || !font?.bbox || font.vertical || font.missingFile || font.isType3Font || font.type === "Type3") return false;
  const [sx, u, v, sy, dx, dy] = font.fontMatrix ?? [];
  const [l, bottom, r, top] = font.bbox;
  if (!(sx > 0 && sy > 0 && !u && !v && !dx && !dy && l < r && bottom < top)) return false;
  const w = a * scale * size * sx, h = d * size * sy;
  return x + r * w < clip[0] || x + l * w > clip[2] || y + top * h < clip[1] || y + bottom * h > clip[3];
}

function showText(glyphs, state, items, normalizeUnicode) {
  const [a, b, c, d, x, y] = multiply(state.matrix, state.text);
  const { font, name, size, scale } = state;
  const fontScale = font?.fontMatrix?.[0] ?? 0.001;
  const height = round(Math.abs(size) * Math.hypot(c, d));
  const horizontal = Math.hypot(a, b);
  const rotated = Math.abs(b) > 0.001;
  const ty = state.y + state.rise;
  let advance = 0;
  for (const item of items) {
    if (typeof item === "number") {
      advance -= item * size / 1000;
      continue;
    }
    if (!item) continue;
    const tx = state.x + advance * scale;
    const width = (item.width ?? 0) * size * fontScale;
    const char = item.unicode ?? "";
    // CMSY slot 32 can have isSpace set even when its Unicode is an arrow.
    if (!item.isSpace || !/^\s*$/.test(char)) {
      const px = a * tx + c * ty + x, py = b * tx + d * ty + y;
      const glyph = {
        index: glyphs.length, code: item.originalCharCode ?? -1, char, font: name, fontId: state.fontId,
        // Match the text layer by its normalized spelling, decode the original character.
        text: char && normalizeUnicode(char),
        size: height, x: round(px), y: round(py),
        width: round(width * scale * horizontal), rotated,
        type3: font?.isType3Font || font?.type === "Type3",
        difference: font?.differences?.[item.originalCharCode] ?? "",
      };
      if (outsideClip(state, a, b, c, d, px, py)) glyph.outside = true;
      glyphs.push(glyph);
    }
    advance += width + state.charSpacing + (item.isSpace ? state.wordSpacing : 0);
  }
  state.x += advance * scale;
}

function glyphsAndRules({ fnArray, argsArray }, getFont, ops, normalizeUnicode, view) {
  const glyphs = [];
  const rules = [];
  const stack = [];
  const paint = new Set([ops.stroke, ops.closeStroke, ops.fill, ops.eoFill, ops.fillStroke,
    ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke]);
  let state = {
    matrix: IDENTITY, text: IDENTITY, x: 0, y: 0, lineX: 0, lineY: 0,
    name: "", font: null, size: 0, charSpacing: 0, wordSpacing: 0,
    scale: 1, leading: 0, rise: 0, lineWidth: 1,
  };
  function intersect(bounds, matrix = state.matrix) {
    if (view && bounds) state.clip = clipped(matrix, bounds, state.clip ?? view);
  }
  function move(x, y) {
    state.x = state.lineX += x;
    state.y = state.lineY += y;
  }
  function setFont([id, size]) {
    state.fontId = id;
    state.font = getFont(id);
    state.name = (state.font?.name ?? "").replace(/^[A-Z]{6}\+/, "");
    state.size = size;
  }
  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i];
    switch (fnArray[i]) {
      case ops.save:
      case ops.paintFormXObjectBegin:
        stack.push({ ...state });
        if (fnArray[i] === ops.paintFormXObjectBegin) {
          if (args[0]) state.matrix = multiply(state.matrix, args[0]);
          intersect(args[1]);
        }
        break;
      case ops.beginGroup: {
        stack.push({ ...state });
        const { matrix, bbox } = args[0];
        intersect(bbox, matrix ? multiply(state.matrix, matrix) : state.matrix);
        break;
      }
      case ops.endGroup:
      case ops.restore:
      case ops.paintFormXObjectEnd:
        state = stack.pop() ?? state;
        break;
      case ops.transform: state.matrix = multiply(state.matrix, args); break;
      case ops.beginText:
      case ops.setTextMatrix:
        state.text = fnArray[i] === ops.beginText ? IDENTITY : args.length === 1 ? args[0] : args;
        state.x = state.y = state.lineX = state.lineY = 0;
        break;
      case ops.setFont: setFont(args); break;
      case ops.setTextRenderingMode: state.mode = args[0] ?? args; break;
      case ops.setGState:
        for (const [key, value] of args[0] ?? []) {
          if (key === "LW") state.lineWidth = value;
          if (key === "Font") setFont(value);
        }
        break;
      case ops.moveText: move(args[0], args[1]); break;
      case ops.setLeading: state.leading = -args[0]; break;
      case ops.setLeadingMoveText:
        state.leading = args[1];
        move(args[0], args[1]);
        break;
      case ops.nextLine: move(0, state.leading); break;
      case ops.setCharSpacing: state.charSpacing = args[0]; break;
      case ops.setWordSpacing: state.wordSpacing = args[0]; break;
      case ops.setHScale: state.scale = args[0] / 100; break;
      case ops.setTextRise: state.rise = args[0]; break;
      case ops.setLineWidth: state.lineWidth = args[0]; break;
      case ops.showText: showText(glyphs, state, args[0], normalizeUnicode); break;
      case ops.paintSolidColorImageMask: {
        const [a, , , d, x, y] = state.matrix;
        addRule(rules, Math.min(x, x + a), Math.min(y, y + d), Math.max(x, x + a), Math.max(y, y + d));
        break;
      }
      case ops.constructPath:
        if (i && (fnArray[i - 1] === ops.clip || fnArray[i - 1] === ops.eoClip)) intersect(rectangle(args));
        if (paint.has(args[0]) && args[1]?.[0]) {
          pathRules(rules, state, args[1][0], args[0] === ops.stroke || args[0] === ops.closeStroke);
        }
        break;
    }
  }
  return { glyphs, rules };
}

module.exports = { glyphsAndRules, multiply, clipped };
