const { continuesParagraph } = require("./pdf-text");
const { pageNumbers } = require("./pdf-region-index");

const DENSE_PARAGRAPH = 0.07;

function sameVisualRow(prev, line) {
  const size = Math.max(prev?.size ?? 0, line.size ?? 0);
  return prev?.size && line.size && Math.abs(prev.y - line.y) < 0.7 * size
    && line.x - prev.right < 2 * size && prev.x - line.right < 2 * size;
}

function union(a, b) {
  return a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b;
}

// Selections still measure the unmodified grid. Clear every cell touched
// by a restored glyph box or by a text item replaced with LaTeX.
function remainingHeat(page, input, inline, indices, spans) {
  const { width, height, step } = inline;
  let data;
  function clear([l, t, r, b]) {
    data ??= inline.data.slice();
    const left = Math.max(0, Math.floor(l / step)), right = Math.min(width, Math.ceil(r / step));
    if (right <= left) return;
    for (let y = Math.max(0, Math.floor(t / step)); y < Math.min(height, Math.ceil(b / step)); y++) {
      data.fill(0, y * width + left, y * width + right);
    }
  }
  for (const box of input.checkedBoxes ?? []) clear(box);
  for (const [k, i] of indices.entries()) {
    if (input.items[k].text === "") continue;
    if (spans[k]?.owner || page.display && page.display[i].str !== page.items[i].str) clear(input.items[k].box);
  }
  return data ? { ...inline, data } : inline;
}

// Scripts can force several explicit line endings on one visual row.
// Merge only for measurement, keeping the last source line as the anchor.
function visualRows(lines, items, indices, spans) {
  const rows = [];
  let k = 0;
  for (const line of lines) {
    if (line.mark || !line.text.trim()) {
      rows.push({ text: "" });
      continue;
    }
    let box;
    while (k < indices.length && indices[k] < line.end) {
      if (indices[k] >= line.start && items[k].text !== "" && !spans[k]?.owner) box = union(box, items[k].box);
      k++;
    }
    const prev = rows.at(-1);
    const width = line.right - line.x;
    if (!box) rows.push({ text: "" });
    else if (sameVisualRow(prev, line)) {
      if ((width > prev.width && line.size > 0.85 * prev.size) || line.size > 1.15 * prev.size) {
        prev.y = line.y;
        prev.size = line.size;
        prev.width = width;
      }
      prev.x = Math.min(prev.x, line.x);
      prev.right = Math.max(prev.right, line.right);
      prev.text += " " + line.text;
      prev.box = union(prev.box, box);
      prev.last = line;
    } else rows.push({ ...line, width, box, first: line, last: line });
  }
  return rows;
}

function continuesRow(rows, i) {
  const row = rows[i], next = rows[i + 1];
  if (!row.box || !next?.box || !(row.y >= next.y)) return false;
  // A fragment's cached hyphen decision used only its own left edge.
  if (row.first === row.last) return row.joinHyphen ?? continuesParagraph(rows, i);
  // Tall fractions can push baselines apart inside a split word.
  // Respect the same two-em block boundary as pdfItemLines.
  if (row.x < next.right && next.x < row.right && row.y - next.y <= 2 * Math.max(row.size, next.size)
      && /\p{L}-$/u.test(row.text) && /^\p{Ll}/u.test(next.text)) return true;
  return continuesParagraph(rows, i);
}

function denseParagraphs(page, input, inline, indices, spans) {
  const { inlineDensity, capture } = require("./pdf-layout-008/index.mjs");
  const heat = remainingHeat(page, input, inline, indices, spans);
  const rows = visualRows(page.lines, input.items, indices, spans);
  const paragraphs = new Map();
  let start = 0, assign;
  for (const [i, row] of rows.entries()) {
    if (continuesRow(rows, i)) continue;
    if (i > start) {
      let box, hot = 0, area = 0;
      for (let j = start; j <= i; j++) {
        const line = rows[j].box;
        const weight = (line[2] - line[0]) * (line[3] - line[1]);
        hot += inlineDensity(heat, line) * weight;
        area += weight;
        box = union(box, line);
      }
      if (area > 0 && hot / area >= DENSE_PARAGRAPH) {
        // Reserve IDs before reference omission, without adding paragraphs
        // to the set of blocks used to prepare selections.
        assign ??= pageNumbers(page.regions);
        const crop = capture(box, input.page).box.map(n => Math.round(n * 100) / 100);
        const region = { id: assign(crop), box: crop, treatment: "placeholder" };
        paragraphs.set(row.last, { first: rows[start].first, region });
      }
    }
    start = i + 1;
  }
  return paragraphs;
}

module.exports = { denseParagraphs, sameVisualRow, union };
