const REFERENCE_HEADING = /^(?:(?:\d+(?:\.\d+)*|[IVXLCDM]+)[.、:]?\s*)?(?:R\s*eferences|Bibliography|Works Cited|参考文献|参考资料|引用文献)[:：]?$/i;
const CITATION = /\b(?:1\d|20)\d\d[a-z]?\b|arXiv|Proceedings|\bIn Proc|\bpp\.|\bTrans\.|doi\b|https?:\/\/|www\./i;
const NUMBER = /^(?:\[(\d+)\]|(\d{1,3})(?:\.\s+|、))/;
const SECTION = /^(?:appendix\b|appendices\b|supplement(?:ary)?\b|authors? (?:bio|profile)|biograph|acknowledg|附录|补充材料|作者简介|致谢|第[一二三四五六七八九十\d]+[章节])/i;
const SECTION_NUMBER = /^(?:[A-Z]$|(?:[IVXLCDM]+|[A-Z]|\d{1,3}(?:\.\d+)*)\.?\s+[\p{Lu}\p{Script=Han}][^,]*$)/u;
const AUTHOR = /^(?:\p{Lu}[\p{L}’'-]*(?:[,.]| (?:\p{Lu}|\p{Ll}+ \p{Lu}|et al\.|\(?\d{4}))|\p{Script=Han})/u;
const LINK = /https?:|www\./i;

function entryNumber(line) {
  const match = NUMBER.exec(line);
  return match && Number(match[1] ?? match[2]);
}

// Check one entry at a time. A hanging indent can carry a long author list
// to its publication year, but punctuation alone cannot start another entry.
function referencesEnd(lines, start) {
  const first = lines[start];
  if (!first) return start;
  const { size } = first;
  let number = entryNumber(first.text);
  let end = start;
  while (end < lines.length) {
    const entry = lines[end];
    if (number && (entryNumber(entry.text) !== number || entry.text.startsWith("[") !== first.text.startsWith("["))) break;
    if (!number && !AUTHOR.test(entry.text) && !LINK.test(entry.text)) break;
    let left = entry.x;
    let i = end;
    let citation = false;
    for (; i < lines.length; i++) {
      const line = lines[i];
      const { text } = line;
      const previous = lines[i - 1];
      const reset = line.index !== previous.index || line.y > previous.y;
      const url = LINK.test(text) || /https?:\S*$/i.test(previous.text);
      if (!url && (line.size > size * 1.05 || line.size < size * 0.8)) break;
      if ((i === end || reset) && TITLE.test(text)) break;
      if (SECTION.test(text) || CAPTION.test(text) || REFERENCE_HEADING.test(text)) break;
      const label = entryNumber(text);
      if (i > end && number && label && text.startsWith("[") === first.text.startsWith("[")) break;
      if (!label && SECTION_NUMBER.test(text) && !CITATION.test(text)
          && (i === end || reset || FINISH.test(previous.text) || text.length === 1)) break;
      if (i > end) {
        if (reset && citation && FINISH.test(previous.text)) break;
        if (reset) left = line.x - size;
        const hanging = line.x > left + size * 0.5 && line.x < left + size * 4;
        if (previous.y - line.y > size * 1.6) break;
        if (!hanging && (FINISH.test(previous.text) || !CITATION.test(text))) break;
      }
      if (CITATION.test(text)) citation = true;
    }
    const consecutive = end > start && number && entryNumber(lines[i]?.text) === number + 1;
    if (i === end || !citation && !consecutive) break;
    end = i;
    if (number) number++;
  }
  return end;
}

// Keep the PDF's order and explicit line endings. The widest run gives a
// more representative baseline and size than a leading footnote or subscript.
function pdfItemLines(items, display = items) {
  // Keep the original geometry, even for items absorbed by a fraction.
  // Removing an internal EOL can change the inferred paragraph spacing.
  // Preserve existing word breaks at hyphens outside the formula.
  const raw = display === items ? null : pdfItemLines(items);
  let source = 0;
  const lines = [];
  let line = { text: "" };
  let widest = 0;
  let horizontal = true;
  function finish(hasEOL) {
    if (!horizontal) line = { text: line.text };
    if (raw && line.text.endsWith("-") && raw[source]?.text.endsWith("-") && raw[source + 1]) {
      line.joinHyphen = continuesParagraph(raw, source);
    }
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
        finish(false);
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
      }
    }
    line.text += display[index].str;
    if (display[index].hasEOL) finish(true);
    if (item.hasEOL) source++;
  }
  finish(false);
  return lines;
}

// Replace only the affected text pages. Page requests retain the original entries.
function omitPdfReferences(pages) {
  const visible = pages.map(page => page.lines);
  const lines = [];
  const margins = new Set();
  for (const [index, page] of pages.entries()) {
    for (const [offset, line] of page.lines.entries()) {
      const text = line.text.trim();
      if (!text || /^\d+$/.test(text)) continue;
      // Ignore recurring running heads and footers with changing page numbers.
      if (page.lines.length > 5 && (offset < 2 || offset >= page.lines.length - 3)) {
        const key = Math.round(line.y) + " " + text.replace(/\d+/g, "");
        if (margins.has(key) && !REFERENCE_HEADING.test(text) && !entryNumber(text)) continue;
        margins.add(key);
      }
      lines.push({ ...line, text, index, offset });
    }
  }
  for (const [heading, line] of lines.entries()) {
    if (!REFERENCE_HEADING.test(line.text)) continue;
    const end = referencesEnd(lines, heading + 1);
    if (end === heading + 1) continue;
    const removed = lines.slice(heading, end).filter(l => pages[l.index].kind !== "image");
    if (!removed.length) continue;
    const affected = [...new Set(removed.map(l => l.index))];
    const numbers = affected.map(i => pages[i].number);
    const from = numbers[0];
    const to = numbers.at(-1);
    const range = numbers.length === 1 ? "page " + from
      : "pages " + (to - from + 1 === numbers.length ? from + "-" + to : numbers.join(", "));
    const marker = "[References, " + range + ": call read-pdf-pages to read them]";
    const last = removed.at(-1);
    for (const index of affected) {
      const before = index === line.index ? visible[index].slice(0, line.offset) : [];
      const after = index === last.index ? visible[index].slice(last.offset + 1) : [];
      if (index === affected[0]) before.push({ text: marker });
      else if (after.length) before.push({ text: "" });
      visible[index] = before.concat(after);
    }
    break;
  }
  return visible;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。、，；：！？]/u;
const LIST = /^(?:[•●▪◦‣]|[-–*]\s|\[\d+\]\s|\(?\d{1,3}[.)]\s|[一二三四五六七八九十]+、)/;
const CAPTION = /^(?:(?:fig(?:ure)?\.?|table)\s*\d+[:. ]|[图表]\s*\d+)/i;
const HEADING = /^(?:abstract|references|introduction|conclusions?|acknowledgments?|摘要|引言|参考文献|作者简介|附录|补充材料)$/i;
const NUMBERED_HEADING = /^(?:[IVXLCDM]+\.|\d{1,3}(?:\.\d+)*\.?)\s+\p{Lu}/u;
const TITLE = /^\p{Lu}[\p{L}-]*(?: (?:\p{Lu}[\p{L}-]*|of|and|the|for|in)){0,6}[∗†*]?$/u;
const FINISH = /[.!?。！？:：]["'”’）)]*$/;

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
    return b.x >= a.right && gap < 0 && !short && !finished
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

function joinPdfLines(lines, sourcePage) {
  let words;
  let result = lines[0]?.text ?? "";
  for (let i = 1; i < lines.length; i++) {
    const left = lines[i - 1].text;
    const right = lines[i].text;
    if (!(lines[i - 1].joinHyphen ?? continuesParagraph(lines, i - 1))) {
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
  return result;
}

module.exports = { pdfItemLines, joinPdfLines, omitPdfReferences };
