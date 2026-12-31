const { CAPTION, TITLE, FINISH, omitPdfReferences } = require("./pdf-references");

// Keep the PDF's order and explicit line endings. The widest run gives a
// more representative baseline and size than a leading footnote or subscript.
function pdfItemLines(items, display = items, trackSource = false) {
  // Keep the original geometry, even for items absorbed by a fraction.
  // Removing an internal EOL can change the inferred paragraph spacing.
  // Preserve existing word breaks at hyphens outside the formula.
  const raw = display === items ? null : pdfItemLines(items);
  let source = 0;
  const lines = [];
  let line = { text: "" };
  let widest = 0;
  let horizontal = true;
  let start = 0;
  function finish(hasEOL, next) {
    if (!horizontal) line = line.marks ? { text: line.text, marks: line.marks } : { text: line.text };
    if (raw && line.text.endsWith("-") && raw[source]?.text.endsWith("-") && raw[source + 1]) {
      line.joinHyphen = continuesParagraph(raw, source);
    }
    if (trackSource) {
      line.start = start;
      line.end = next ?? items.length;
    }
    start = next;
    line.hasEOL = hasEOL;
    lines.push(line);
    line = { text: "" };
    widest = 0;
    horizontal = true;
  }
  for (const [index, item] of items.entries()) {
    if (item.str.trim()) {
      const [a, b, c, d, x, y] = item.transform ?? [];
      const { width, height } = item;
      // A footer and the next text block can be adjacent without an EOL.
      if (Math.abs(y - line.y) > 2 * Math.max(height, line.size)) {
        finish(false, index);
        source++;
      }
      if (!(a > 0 && d > 0 && b === 0 && c === 0 && height > 0
          && Number.isFinite(x + y + width + height))) horizontal = false;
      line.x = Math.min(line.x ?? x, x);
      line.right = Math.max(line.right ?? x, x + width);
      if (width > widest) {
        widest = width;
        line.y = y;
        line.size = height;
        line.fontName = item.fontName;
      }
    }
    if (display[index].marks) (line.marks ??= []).push(...display[index].marks);
    line.text += display[index].str;
    if (display[index].hasEOL) finish(true, index + 1);
    if (item.hasEOL) source++;
  }
  finish(false);
  return lines;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。、，；：！？]/u;
const LIST = /^(?:[•●▪◦‣]|[-–*]\s|\[\d+\]\s|\(?\d{1,3}[.)]\s|[一二三四五六七八九十]+、)/;
const HEADING = /^(?:abstract|references|introduction|conclusions?|acknowledgments?|摘要|引言|参考文献|作者简介|附录|补充材料)$/i;
const NUMBERED_HEADING = /^(?:[IVXLCDM]+\.|\d{1,3}(?:\.\d+)*\.?)\s+\p{Lu}/u;

// Use only nearby lines in the same column. The gap under consideration
// must not set its own standard for normal line spacing.
function columnAround(lines, index) {
  const { x, size } = lines[index];
  let right = lines[index].right;
  const gaps = [];
  const sameColumn = line => line?.size && Math.abs(line.x - x) < 3 * size
    && Math.abs(line.size - size) < 0.08 * size;
  for (let i = Math.max(0, index - 5); i <= Math.min(index + 5, lines.length - 1); i++) {
    const line = lines[i];
    if (!sameColumn(line)) continue;
    right = Math.max(right, line.right);
    if (i === index || !sameColumn(lines[i + 1])) continue;
    const gap = line.y - lines[i + 1].y;
    if (gap > 0.8 * size && gap < 1.8 * size) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  return { right, spacing: gaps[Math.floor((gaps.length - 1) / 2)] ?? 1.2 * size };
}

// PDF line coordinates increase upwards.
function startsNextColumn(a, b) {
  return b.x >= a.right && b.y > a.y;
}

function continuesParagraph(lines, index) {
  const a = lines[index];
  const b = lines[index + 1];
  const size = a.size;
  if (!size || !b.size || Math.abs(b.size - size) > 0.08 * size) return false;
  const left = a.text.trim();
  const right = b.text.trim();
  if (LIST.test(right) || CAPTION.test(right) || HEADING.test(right) || HEADING.test(left)) return false;
  if (NUMBERED_HEADING.test(left) || NUMBERED_HEADING.test(right)) return false;
  if (left.includes("@") || right.includes("@") || TITLE.test(left) || TITLE.test(right)) return false;
  const column = columnAround(lines, index);
  const short = column.right - a.right > 1.5 * size;
  const finished = FINISH.test(left);
  const gap = a.y - b.y;
  if (gap <= 0 || b.x >= a.right) {
    // Only carry a clear continuation from the foot of one column to the next.
    return startsNextColumn(a, b) && !short && !finished
      && (/^\p{Ll}/u.test(right) || /(?:\b(?:on|in|the|of|for|and|to)|[-,])$/i.test(left)
        || CJK.test(left.at(-1) + right[0]));
  }
  if (gap < 0.7 * size || gap > column.spacing + 0.22 * size) return false;
  const shift = (b.x - a.x) / size;
  if (shift < -3 || shift > 0.55 && !LIST.test(left)) return false;
  if (finished && (short || LIST.test(left) || CAPTION.test(left))) return false;
  if (short && !/^\p{Ll}/u.test(right) && !CJK.test(right[0]) && !left.endsWith("-")) return false;

  return true;
}

function joinPdfLines(lines, sourcePage, { onBreak } = {}) {
  let words;
  let result = lines[0]?.text ?? "";
  for (let i = 1; i < lines.length; i++) {
    const left = lines[i - 1].text;
    const right = lines[i].text;
    if (!(lines[i - 1].joinHyphen ?? continuesParagraph(lines, i - 1))) {
      onBreak?.(i, result.length);
      result += "\n";
    } else if (left.endsWith("-") && /^[\p{L}\d]/u.test(right)) {
      const head = left.match(/([\p{L}\d-]+)-$/u)?.[1];
      const tail = right.match(/^[\p{L}\d-]+/u)[0];
      if (head && head.length > 1) {
        // A spelling in the omitted references still belongs to this page.
        words ??= new Set((sourcePage?.lines ?? lines).flatMap(line =>
          line.text.toLowerCase().match(/[\p{L}\d-]+/gu) ?? []));
        const split = /^\p{Lu}?\p{Ll}+$/u.test(head) && /^\p{Ll}+$/u.test(tail);
        if (!words.has((head + "-" + tail).toLowerCase())
            && (split || words.has((head + tail).toLowerCase()))) result = result.slice(0, -1);
      }
    } else if (!CJK.test(left.at(-1) + right[0]) && !/\s$/.test(left) && !/^\s/.test(right)) {
      result += " ";
    }
    result += right;
  }
  onBreak?.(lines.length, result.length);
  return result;
}

module.exports = { pdfItemLines, joinPdfLines, omitPdfReferences, continuesParagraph, startsNextColumn };
