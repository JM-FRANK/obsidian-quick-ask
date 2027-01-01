const { pageSize } = require("./pdf-input");
const { viewer } = require("./pdfjs/index");
const { pdfCaptions, unnumberedTables, lineGap, project } = require("./pdf-captions");
const { pdfItemLines, joinPdfLines } = require("./pdf-text");
const { denseParagraphs } = require("./pdf-paragraphs");

function defaultTreatment(block, caption, removed, inside, page) {
  if (block.type === "formula") return "image";
  if (caption) return caption.type === "table" ? "image" : "placeholder";
  if (removed) return "image";
  if (block.type === "table") return inside ? "none" : "image";
  const [l, t, r, b] = block.box;
  return (r - l) * (b - t) > 0.02 * page.width * page.height ? "placeholder" : "none";
}

const MATH_WORD = /^(?:arg|max|min|argmax|argmin|log|exp|sin|cos|tan|tanh|cosh|sinh|sup|inf|lim|det|cov|var|diag|tr|rank|sgn|sign|softmax|sigmoid|relu|mod|gcd|dim|ker|span|pr|if|else|otherwise|for|and|where|with|all|some|subject|such|that|iff|or|true|false)$/i;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
// Greek letters and mathematical alphanumerics are symbols in equations.
const SYMBOL = /[\p{sc=Greek}\u{1D400}-\u{1D7FF}]/gu;
const TAG = /^\s*[(（]\s*((?:[A-Z]\.?\s*)?\d+(?:[.-]\d+)*[a-z]?)\s*[)）]\s*$/i;

function hasProse(text, minimum = 2) {
  if ((text.match(CJK) ?? []).length >= minimum) return true;
  // Small caps can expose a separate initial in the text layer.
  const words = text.normalize("NFC").replace(SYMBOL, "|").replace(/\b([A-Z]) (?=[A-Z]{2,})/g, "$1").replace(/[’']s\b/g, "");
  const phrases = words.match(/(?:\p{L}\p{M}*){2,}(?:[\s’'-]+(?:\p{L}\p{M}*){2,})*/gu) ?? [];
  return phrases.some(phrase => {
    const terms = phrase.split(/[\s’'-]+/).filter(w => !MATH_WORD.test(w));
    // A lone two-letter mixed-case subscript (e.g. Rx) is weak evidence.
    return minimum === 1 ? terms.some(w => !/^\p{Lu}\p{Ll}$/u.test(w)) : terms.length >= 2;
  });
}

function hasSentence(spans, runs, em) {
  // Do not join across a baseline change or a column gap.
  let prev;
  const normalized = spans.map(({ index, text }) => {
    const gap = lineGap(prev, runs[index], em);
    prev = runs[index];
    const separator = Math.abs(gap) >= 0.6 * em ? "|" : gap > 0.12 * em ? " " : "";
    return separator + text;
  }).join("").normalize("NFC");
  return /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]{5}/u.test(normalized.replace(/\s/g, ""))
    || /(?:\p{L}\p{M}*){2,}(?:[\s’'-]+(?:\p{L}\p{M}*){2,}){4}/u.test(normalized.replace(SYMBOL, "|"));
}

function contains([l, t, r, b], x, y) {
  return x >= l && x < r && y >= t && y < b;
}

function includeFormulaScripts(items, spans, formulas, protectedItems, lines, runs, em) {
  // A long string squeezed into a single narrow glyph can be an
  // extraction artifact rather than a word (e.g. a radical extender).
  const words = runs.map(({ text, box }) => hasProse(text, 1) && box[2] - box[0] >= 0.15 * em * text.trim().length);
  const prose = new Set(), body = [];
  for (const { indices, text } of lines) {
    const hasWord = indices.some(i => words[i]);
    const sentence = hasWord && hasProse(text);
    for (const [k, i] of indices.entries()) {
      if (TAG.test(items[i].text)) {
        const prev = runs[indices[k - 1]];
        const gap = lineGap(prev, runs[i], em);
        if (indices.length === 1) spans[i].standalone = true;
        else if (gap < 0.6 * em && /\p{L}{2,}/u.test(prev.text)
            && (gap > 0.12 * em || /\s$/.test(prev.text) || sentence)) {
          spans[i].owner = undefined;
          prose.add(i);
        }
      }
      if (hasWord) prose.add(i);
      if (spans[i].owner) continue;
      const [l, t, r, b] = items[i].box;
      const outside = /\p{L}{2,}/u.test(items[i].text)
        && !formulas.some(f => contains(f.crop, (l + r) / 2, (t + b) / 2));
      if (sentence || words[i] || outside) body.push(items[i].box);
    }
  }
  // A script can be a separate row. If any part touches body text,
  // keep the run with that text instead of expanding a formula over it.
  for (const { indices } of lines) {
    for (const index of indices) {
      const { owner } = spans[index];
      if (owner && (owner.type !== "formula" || !words[index])) continue;
      if (!owner && prose.has(index)) continue;
      const { angle, box: [l, t, r, b] } = runs[index];
      if (!body.some(box => {
        const [a, c, e, g] = project(box, angle);
        const overlap = Math.min(b, g) - Math.max(t, c);
        return Math.max(0, l - e, a - r) < overlap && Math.min(Math.abs(l - e), Math.abs(r - a)) < 0.5 * em;
      })) continue;
      if (owner) owner.keep = true;
      else for (const i of indices) prose.add(i);
    }
  }
  for (const span of spans) {
    const { index } = span;
    if (span.owner || protectedItems.has(index) || prose.has(index) || words[index]) continue;
    const { angle, box: [l, t, r, b] } = runs[index];
    const x = (l + r) / 2, y = (t + b) / 2;
    const box = items[index].box;
    // Keep a same-row match even when another formula in the crop is
    // closer horizontally. Only a standalone tag can reach another row.
    let nearest, distance = Infinity, sameRow = false;
    for (const f of formulas) {
      if (!contains(f.crop, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2)) continue;
      const [left, top, right, bottom] = project(f.box, angle);
      const gap = Math.max(0, top - y, y - bottom);
      const score = gap + Math.max(0, left - x, x - right);
      const near = gap <= 6;
      if (!near && (!span.standalone || sameRow)) continue;
      if (near === sameRow && score >= distance) continue;
      nearest = f;
      distance = score;
      sameRow = near;
    }
    span.owner = nearest;
    span.detached = nearest && !sameRow;
  }
  return words;
}

// A fraction can reach into a display. Require the whole inline expression
// to fit between two words on the same line in PDF order.
function keepInlineScripts(runs, words, spans, formulas, em) {
  let previous;
  for (const run of runs) {
    if (!words[run.index] || spans[run.index].owner) continue;
    const start = previous;
    previous = run;
    if (!Number.isFinite(lineGap(start, run, em)) || run.index === start.index + 1) continue;
    const middle = runs.slice(start.index + 1, run.index);
    const [, t, r, b] = start.box;
    const y = (t + b) / 2;
    if (!middle.every(({ box: [left, top, right, bottom], angle }) => {
      const x = (left + right) / 2;
      return angle === start.angle && x >= r && x <= run.box[0]
        && top < b && bottom > t && bottom - top <= em;
    })) continue;
    for (const { index } of middle) {
      const span = spans[index];
      if (span.owner?.type !== "formula" || span.owner.keep || span.standalone) continue;
      const [, top, , bottom] = project(span.owner.box, start.angle);
      if (y < top || y > bottom) span.owner = undefined;
    }
  }
  for (const f of formulas) f.spans = f.spans.filter(s => s.owner);
}

// Direct hits take priority. The crop also contains detached tags and
// small glyphs just above or below the formula's main line.
function partition(items, groups, protectedItems, lines, runs, em) {
  // In an overlap the shorter vertical range identifies the more specific row.
  const formulas = groups.flatMap(g => g.formulas).sort((a, b) => (a.box[3] - a.box[1]) - (b.box[3] - b.box[1]));
  const spans = items.map(({ text, box }, index) => {
    const x = (box[0] + box[2]) / 2, y = (box[1] + box[3]) / 2;
    const owner = protectedItems.has(index) ? undefined : formulas.find(f => contains(f.box, x, y))
      ?? groups.find(g => g.boxes.some(b => contains(b, x, y)));
    return { index, text, owner };
  });
  const words = formulas.length && includeFormulaScripts(items, spans, formulas, protectedItems, lines, runs, em);
  for (const span of spans) if (span.owner) span.owner.spans.push(span);
  // A boundary must not split a row or a vertically assembled delimiter.
  function keepTogether(a, b) {
    if (a.owner === b.owner) return;
    if (a.owner?.type === "formula" && b.owner?.type === "formula") {
      a.owner.neighbours.add(b.owner);
      b.owner.neighbours.add(a.owner);
      return;
    }
    if (a.owner) a.owner.keep = true;
    if (b.owner) b.owner.keep = true;
  }
  for (const { indices } of lines) {
    for (let k = 1; k < indices.length; k++) {
      const i = indices[k - 1], j = indices[k];
      if (lineGap(runs[i], runs[j], em) < em) keepTogether(spans[i], spans[j]);
    }
  }
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1].box, b = items[i].box;
    if (a[0] === b[0] && a[2] === b[2] && b[1] < a[3] && a[1] < b[3]) keepTogether(spans[i - 1], spans[i]);
  }
  // Keep connected formulas together if any member needs its original text.
  const kept = new Set(formulas.filter(f => f.keep || hasProse(f.spans.map(s => s.text).join(" "))));
  for (const f of kept) {
    f.keep = true;
    for (const other of f.neighbours) kept.add(other);
  }
  // Releasing an inline item earlier could undo a keepTogether decision.
  if (formulas.length) keepInlineScripts(runs, words, spans, formulas, em);
  return spans;
}

function above(spans, items, [l, top, r]) {
  let best, nearest = -Infinity;
  for (const span of spans) {
    const [left, , right, bottom] = items[span.index].box;
    if (bottom <= top && bottom >= nearest && right > l && left < r) {
      best = span;
      nearest = bottom;
    }
  }
  return best;
}

function anchor(span, after, type, labels) {
  return { edge: span ? span.index + Number(after) : 0, after: !!span && after, type, labels };
}

function formulaMarks(members, spans, items) {
  const marks = [];
  // An overlapping member may have text already assigned to a sibling.
  const ordered = [];
  for (const member of members) {
    if (!member.spans.length && spans.some(({ index, owner }) => {
      if (!owner || !members.includes(owner)) return false;
      const [l, t, r, b] = items[index].box;
      return contains(member.box, (l + r) / 2, (t + b) / 2);
    })) continue;
    for (const span of member.spans) span.remove = !member.keep;
    const first = member.spans[0], end = member.spans.at(-1);
    const mark = first ? anchor(member.keep ? end : first, member.keep, "formula", member.labels.slice())
      : anchor(above(spans, items, member.box), true, "formula", []);
    ordered.push({ mark, kept: member.keep, start: first?.index ?? mark.edge, end: end ? end.index + 1 : mark.edge });
  }
  ordered.sort((a, b) => a.start - b.start);
  let last = 0;
  for (const { mark, kept, start, end } of ordered) {
    const previous = marks.at(-1);
    if (previous && !spans.slice(last, start).some(s => s.text.trim())) {
      previous.labels.push(...mark.labels);
      if (kept && mark.edge > previous.edge) {
        previous.edge = mark.edge;
        previous.after = true;
      }
    } else marks.push(mark);
    last = Math.max(last, end);
  }
  return marks;
}

// One screenshot can contain multiple tables in separate columns.
function nearestCaption(box, captions) {
  let nearest, distance = Infinity;
  for (const caption of captions) {
    const [left, top, right, bottom] = project(box, caption.angle);
    const [l, t, r, b] = caption.box;
    const gap = Math.max(l - right, left - r, 0) + Math.max(top - b, t - bottom, 0);
    if (gap < distance) {
      nearest = caption;
      distance = gap;
    }
  }
  return nearest;
}

function captionMarks(captions, covered, items, spans, block, keep) {
  return captions.map(caption => {
    const { type, label, indices, box } = caption;
    if (type === "table") {
      const belongs = s => nearestCaption(items[s.index].box, captions) === caption;
      const target = keep ? covered.findLast(belongs) : covered.find(belongs);
      if (target) return anchor(target, keep, type, [label]);
    }
    const before = type === "figure" || box[1] >= project(block.box, caption.angle)[1];
    const at = before ? Math.min(...indices) : Math.max(...indices);
    const span = spans[at];
    return anchor(span, !before, type, [label]);
  });
}

function planPdfRegions({ page, items }, { blocks, regions, masks }, em, selection) {
  const { matches, protectedItems, lines, runs } = pdfCaptions(items, blocks, regions, em);
  const masked = new Set(masks.map(m => m.region));
  const groups = blocks.map(b => ({
    ...b, spans: [],
    boxes: b.type === "formula" ? [] : b.members.map(i => regions[i].box),
    formulas: b.type === "formula" ? b.members.map(i => ({
      ...regions[i], crop: b.crop.box, keep: false, neighbours: new Set(), spans: [], labels: [],
    })) : [],
  }));
  const spans = partition(items, groups, protectedItems, lines, runs, em);
  const tableCaptions = [];
  const entries = groups.map((block, i) => {
    const captions = matches[i];
    const caption = captions.find(c => c.type === "table") ?? captions[0];
    const type = caption?.type ?? block.type;
    const covered = block.spans;
    const keep = block.keep || !block.members.some(j => masked.has(j)) || hasSentence(covered, runs, em);
    for (const s of covered) s.remove = !keep;
    const treatment = defaultTreatment(block, caption, covered.length && !keep, covered.some(s => s.text.trim()), page);
    const region = { box: block.crop.box.map(x => Math.round(x * 100) / 100), treatment };
    // Keep membership independent of whether the original text survives.
    // Region objects receive their final IDs after line ordering.
    if (selection) {
      const { owners, formulas } = selection;
      if (block.type === "formula") for (const member of block.members) formulas.push({ region, box: regions[member].box });
      for (const span of covered) owners[span.index] = region;
      for (const formula of block.formulas) for (const span of formula.spans) owners[span.index] = region;
      for (const caption of captions) for (const index of caption.indices) owners[index] = region;
    }

    if (treatment === "none") return { region, marks: [] };
    for (const f of block.formulas) {
      for (const { index, text, detached } of f.spans) {
        const tag = TAG.exec(text);
        if (tag && (detached || runs[index].box[2] >= project(f.box, runs[index].angle)[2] - 2 * em)) {
          f.labels.push(tag[1].replace(/\s/g, ""));
        }
      }
    }
    const marks = type === "formula" ? formulaMarks(block.formulas, spans, items)
      : captionMarks(captions, covered, items, spans, block, keep);
    const tablePositions = captions.filter(c => c.type === "table").map(c => c.above);
    if (tablePositions.length) tableCaptions.push({ region, above: tablePositions });
    if (covered.length && !caption) marks.push(anchor(keep ? covered.at(-1) : covered[0], keep, type, []));
    if (!marks.length) marks.push(anchor(above(spans, items, block.box), true, type, []));
    return { region, marks };
  });
  const marks = entries.flatMap(({ region, marks }) => marks.map(mark => ({ ...mark, region })));
  return { regions: entries.map(e => e.region), marks, spans, tableCaptions };
}

// renderPage drops empty runs and invalid geometry. Match by position, never
// by searching for text (identical consecutive glyphs are common).
function sourceIndices(items, runs) {
  const indices = [];
  for (const [i, item] of items.entries()) {
    if (!item.str.trim() || !Number.isFinite(item.dir === "ttb" ? item.height : item.width)
        || !item.transform.every(Number.isFinite)
        || !Math.hypot(item.transform[2], item.transform[3])) continue;
    if (item.str !== runs[indices.length]?.text) throw Error("PDF layout text mismatch");
    indices.push(i);
  }
  if (indices.length !== runs.length) throw Error("PDF layout item count mismatch");
  return indices;
}

function pdfRegionLines(page, input, detection, em, selection) {
  const indices = sourceIndices(page.items, input.items);
  // Keep the detector and viewer indices, but never label a region from clipped text.
  if (page.visible && page.visible !== page.items) {
    input = { ...input, items: input.items.map((run, k) =>
      page.visible[indices[k]].str ? run : { ...run, text: "" }) };
  }
  if (selection) {
    const runs = viewer.spanRuns(page.items, indices);
    Object.assign(selection, { input, inline: detection.inline, em, runs, owners: [], formulas: [], indices });
  }
  const plan = detection.blocks.length ? planPdfRegions(input, detection, em, selection) : null;
  const result = plan ? blockLines(page, indices, plan) : { ...page, regions: [] };
  if (plan?.tableCaptions.length) result.tableCaptions = plan.tableCaptions;
  if (result.regions.length) result.size = pageSize(input.page);
  if (!detection.inline || indices.length < 2) return result;
  if (!plan) result.lines = pdfItemLines(page.visible ?? page.items, page.display, true);
  const paragraphs = denseParagraphs(result, input, detection.inline, indices, plan?.spans ?? []);
  if (paragraphs.size) {
    result.paragraphs = paragraphs;
    result.size ??= pageSize(input.page);
  }
  return result;
}

function blockLines(page, indices, { regions, spans, marks }) {
  const raw = page.visible ?? page.items;
  const display = (page.display ?? raw).slice();
  for (const { index, owner, remove } of spans) {
    const i = indices[index];
    if (owner) display[i] = remove ? { ...raw[i], str: "" } : raw[i];
  }
  // Restore a touched span, including other spans sharing an endpoint.
  // Items already removed above must remain empty.
  for (let i = 0; i < display.length; i++) {
    let end = page.display?.[i].formulaEnd;
    if (end == null) continue;
    let touched = false;
    for (let j = i; j <= end; j++) {
      if (display[j] !== page.display[j]) touched = true;
      end = Math.max(end, page.display[j].formulaEnd ?? j);
    }
    if (touched) for (let j = i; j <= end; j++) {
      if (display[j] === page.display[j]) display[j] = raw[j];
    }
    i = end;
  }
  const originalLines = pdfItemLines(raw, page.display, true);
  if (!marks.length) return { ...page, originalLines, regions, lines: pdfItemLines(raw, display, true) };
  for (const { edge, after, ...mark } of marks) {
    const i = indices[edge - Number(after)];
    if (i == null) continue;
    if (display[i].marks == null) display[i] = { ...display[i], marks: [] };
    display[i].marks.push({ after, ...mark });
  }
  const lines = [];
  for (const { marks = [], ...line } of pdfItemLines(raw, display, true)) {
    for (const { after, ...mark } of marks) if (!after) lines.push({ text: "", start: line.start, mark });
    if (line.text.trim()) lines.push(line);
    else if (lines.length) lines.at(-1).joinHyphen = false;
    for (const { after, ...mark } of marks) if (after) lines.push({ text: "", start: line.start, mark });
  }
  if (!spans.length) for (const { edge, after, ...mark } of marks) lines.push({ text: "", start: 0, mark });
  // Moving anchors to line boundaries can reverse their item order.
  // Number once here, before the document can omit references.
  const ordered = new Set();
  for (const { mark } of lines) {
    if (!mark) continue;
    ordered.add(mark.region);
    mark.region.id ??= "r" + ordered.size;
    mark.region = mark.region.id;
  }
  for (const region of regions) ordered.add(region);
  return { ...page, originalLines, lines, regions: [...ordered] };
}

// A block mark is an empty line and a paragraph boundary. Join each run
// after reference omission, so offsets reflect the final hyphen decisions.
function finishPdfPage(page, lines = page.lines) {
  const marks = [];
  const parts = [];
  const paragraphs = new Map();
  let start = 0, length = 0;
  // A column boundary ends the crop, but the text may carry a word
  // across it. Only place reminders at breaks the joiner already chose.
  let cursor = 0;
  function onBreak(end, offset) {
    for (; cursor < start + end; cursor++) {
      const paragraph = page.paragraphs.get(lines[cursor]);
      if (!paragraph || (lines !== page.lines && !lines.includes(paragraph.first))) continue;
      const { region } = paragraph;
      paragraphs.set(region.id, region);
      marks.push({ at: length + offset, region: region.id, type: "paragraph", labels: [] });
    }
  }
  for (let i = 0; i <= lines.length; i++) {
    if (i !== lines.length && !lines[i].mark) continue;
    if (i > start) {
      cursor = start;
      const text = joinPdfLines(lines.slice(start, i), page, page.paragraphs && { onBreak });
      parts.push(text);
      length += text.length + 1;
    }
    if (i < lines.length) {
      marks.push({ at: length, ...lines[i].mark });
      parts.push("");
      length++;
    }
    start = i + 1;
  }
  // The tool may later read the same page without reference omission.
  const visible = new Set(marks.map(mark => mark.region));
  const regions = page.regions.filter(region => visible.has(region.id));
  for (const region of paragraphs.values()) if (!regions.some(r => r.id === region.id)) regions.push(region);
  return { text: parts.join("\n"), regions, marks };
}

function resolveTableLabels(pages) {
  const groups = pages.flatMap(page => (page.tableCaptions ?? []).map(group => ({ ...group, lines: page.lines })));
  for (const { region, lines } of unnumberedTables(groups)) {
    for (const { mark } of lines) {
      if (mark?.type === "table" && mark.region === region.id) mark.labels = [];
    }
  }
}

module.exports = { pdfRegionLines, finishPdfPage, defaultTreatment, resolveTableLabels };
