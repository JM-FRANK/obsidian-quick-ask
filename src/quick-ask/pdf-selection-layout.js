const { pageNumbers } = require('./pdf-region-index');
const { startsNextColumn } = require('./pdf-text');
const { sameVisualRow, union } = require('./pdf-paragraphs');

// Approximate advances within one run without loading the page's glyph
// stream. Offsets and string length are both in UTF-16 units.
function clippedItem(item, start = 0, end = item.text.length, rtl) {
  const length = item.text.length;
  if (start === 0 && end === length) return item;
  if (!item.text.slice(start, end).trim()) return null;
  const angle = item.angle ?? 0;
  const vertical = Math.abs(Math.sin(angle)) > Math.abs(Math.cos(angle));
  const axis = vertical ? 1 : 0;
  if (((vertical ? Math.sin(angle) : Math.cos(angle)) < 0) !== rtl)
    [start, end] = [length - end, length - start];
  const box = item.box.slice();
  const unit = (box[axis + 2] - box[axis]) / length;
  box[axis + 2] = box[axis] + end * unit;
  box[axis] += start * unit;
  return { ...item, box };
}

function overlaps([l, t, r, b], box) {
  return l < box[2] && r > box[0] && t < box[3] && b > box[1];
}

// Share of the smaller box that lies in the other one.
function sharedPart(a, b) {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (width <= 0 || height <= 0) return 0;
  return width * height / Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
}

// The item's owner decides, as it does for the page text. Lines beside a
// figure can overlap its box without belonging to it. Only a formula can
// share its item with ordinary words, which do not bring the formula.
function touches(item, original, owner, formulas) {
  const own = formulas.filter(formula => formula.region === owner && overlaps(original.box, formula.box));
  return !own.length || own.some(({ box }) => overlaps(item.box, box));
}

// Reading order can return to a column, or jump inside a figure. A box
// that mostly repeats another one is no column of its own.
function mergeRepeated(columns) {
  const result = [];
  for (let column of columns) {
    let i;
    while ((i = result.findIndex(other => sharedPart(column.box, other.box) > 0.5)) >= 0) {
      const [other] = result.splice(i, 1);
      column = { index: Math.min(column.index, other.index), box: union(column.box, other.box) };
    }
    result.push(column);
  }
  return result;
}

// Like pdf-text, look for the return from the foot of a column to the
// top of the next. A gap on one baseline is not a column break. Keep
// spanning lines above the columns together in a separate crop.
function columnBoxes(rows) {
  const columns = [];
  let start = 0;
  function finish(end) {
    if (start < end) {
      const group = rows.slice(start, end);
      columns.push({ index: group[0].index, box: group.reduce((box, row) => union(box, row.box), null) });
    }
    start = end;
  }
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1], next = rows[i];
    if (!startsNextColumn(prev, next) || next.box[3] >= prev.box[1]) continue;
    const proximity = 2 * Math.max(prev.size, next.size);
    if (next.x - prev.right < proximity && next.y - prev.y < proximity) continue;
    let left = i - 1;
    while (left > start && rows[left - 1].right <= next.x) left--;
    if (left > start && rows[left - 1].y <= next.y) continue;
    finish(left);
    finish(i);
  }
  finish(rows.length);
  return mergeRepeated(columns);
}

function inlineBoxes(items, inline, em, page) {
  if (!items.length) return [];
  const { inlineDensity, capture } = require('./pdf-layout-008/index.mjs');
  const rows = [];
  for (const { item, index } of items) {
    const { box } = item;
    const line = { index, box, x: box[0], right: box[2], y: -item.baseline[1], size: item.size || em };
    const row = rows.at(-1);
    if (!sameVisualRow(row, line)) rows.push(line);
    else {
      row.box = union(row.box, box);
      row.x = row.box[0];
      row.right = row.box[2];
      row.size = Math.max(row.size, line.size);
    }
  }
  let hot = 0;
  for (const row of rows) {
    const [l, t, r, b] = row.box;
    hot += inlineDensity(inline, row.box) * (r - l) * (b - t) / (row.size * row.size);
  }
  if (hot < 1) return [];
  return columnBoxes(rows).map(({ index, box }) => ({
    index, box: capture(box, page).box.map(n => Math.round(n * 100) / 100),
  }));
}

function selectedRegions(page, { input, inline, em, runs, owners, formulas, indices }, ranges, known) {
  const assign = pageNumbers(page.regions, known);
  const chosen = new Map();
  for (const range of ranges) {
    const picked = new Map(), rest = [];
    function pick(index, box, preferred) {
      const id = assign(box, preferred);
      if (!picked.has(id)) picked.set(id, { index, region: { id, box } });
    }
    for (let i = range.first; i <= range.last; i++) {
      const index = runs[i];
      if (index == null) continue;
      const original = input.items[index];
      const start = i === range.first ? range.start : undefined;
      const end = i === range.last ? range.end : undefined;
      const item = start == null && end == null ? original
        : clippedItem(original, start, end, page.items[indices[index]].dir === 'rtl');
      if (!item) continue;
      const owner = owners[index];
      if (!owner) rest.push({ item, index });
      else if (touches(item, original, owner, formulas)) pick(index, owner.box, owner.id);
    }
    for (const { index, box } of inlineBoxes(rest, inline, em, input.page)) pick(index, box);
    range.state = picked.size ? 'attached' : 'none';
    const ordered = [...picked.values()].sort((a, b) => a.index - b.index);
    range.ids = ordered.map(({ region }) => region.id);
    for (const { region } of ordered) chosen.set(region.id, region);
  }
  return [...chosen.values()];
}

module.exports = { selectedRegions };
