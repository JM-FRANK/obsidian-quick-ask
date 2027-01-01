const CAPTION = /^(?:(?:fig(?:ure)?\.?|table)\s*\d+[:. ]|[图表]\s*\d+)/i;
const TITLE = /^\p{Lu}[\p{L}-]*(?: (?:\p{Lu}[\p{L}-]*|of|and|the|for|in)){0,6}[∗†*]?$/u;
const FINISH = /[.!?。！？:：]["'”’）)]*$/;
const REFERENCE_HEADING = /^(?:(?:\d+(?:\.\d+)*|[IVXLCDM]+)[.、:]?)?(?:References|Bibliography|WorksCited|[参參]考(?:文[献獻]|[资資]料)|引用文[献獻])[:：]?$/i;
const CITATION = /\b(?:1\d|20)\d\d[a-z]?\b|arXiv|Proceedings|\bIn Proc|\bpp\.|\bTrans\.|doi\b|https?:\/\/|www\./i;
const NUMBER = /^(?:\[(\d+)\]|(\d{1,3})(?:\.\s+|、))/;
const SECTION = /^(?:appendix\b|appendices\b|supplement(?:ary)?\b|authors? (?:bio|profile)|biograph|acknowledg|附录|补充材料|作者简介|致谢|第[一二三四五六七八九十\d]+[章节])/i;
const SECTION_NUMBER = /^(?:[A-Z]$|(?:[IVXLCDM]+|[A-Z]|\d{1,3}(?:\.\d+)*)\.?\s+[\p{Lu}\p{Script=Han}][^,]*$)/u;
const AUTHOR = /^(?:\p{Lu}[\p{L}’'-]*(?:[,.]| (?:\p{Lu}|\p{Ll}+ \p{Lu}|et al\.|\(?\d{4}))|\p{Script=Han}|\[\p{L}[\p{L}+]*\d{2,4}[a-z]?\])/u;
const LINK = /https?:|www\./i;
const FOOTNOTE = /^\d{1,3}\p{L}/u;

function referenceHeading(text) {
  return REFERENCE_HEADING.test(text.replace(/\s/g, ""));
}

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
      if (SECTION.test(text) || CAPTION.test(text) || referenceHeading(text)) break;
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

function sameStyle(a, b) {
  return a.fontName === b.fontName && a.size === b.size;
}

// Some text layers split digits in labels and years, or spell [1] as [ I ].
// Only accept these as a start when a second label corroborates the first.
function label(text) {
  const bracket = /^\[\s*(I|\d(?: *\d)*)\s*\]/.exec(text);
  return bracket ? Number(bracket[1].replaceAll(" ", "").replace("I", "1")) : entryNumber(text);
}

function citation(text) {
  return CITATION.test(text) || /\b(?:1 9|2 0) ?\d ?\d\b/.test(text);
}

function numberedStart(lines) {
  const first = label(lines[1].text);
  if (!first) return false;
  let cited = false;
  for (let i = 1; i < lines.length; i++) {
    const { text } = lines[i];
    if (i > 1 && label(text)) return cited && label(text) === first + 1;
    if (SECTION.test(text) || CAPTION.test(text)) break;
    if (citation(text)) cited = true;
  }
  return false;
}

function authorLine(lines, i, start) {
  const entry = lines[i], previous = lines[i - 1];
  if (/^(?:https?:|www\.)/i.test(entry.text)) return true;
  if (!AUTHOR.test(entry.text) || TITLE.test(entry.text)) return false;
  // The permissive name-particle rule also matches e.g. "We follow Smith".
  if (i !== start && /^\p{Lu}[\p{L}’'-]* \p{Ll}+ \p{Lu}/u.test(entry.text)) return false;
  // On a wrapped author list, start at the outdent, not the last name.
  return i === start || entry.index !== previous.index || entry.y > previous.y
    || previous.y - entry.y >= 1.5 * entry.size || entry.x < previous.x - 0.5 * entry.size
    || FINISH.test(previous.text) && citation(entry.text);
}

// Inspect the end of the section, not every intervening entry. A final
// citation may have several hanging lines after the year or URL.
function trimTail(lines, start, end) {
  const numbered = !!label(lines[start].text);
  for (let i = end - 1; i >= start; i--) {
    const entry = lines[i];
    if (numbered ? !label(entry.text) : !authorLine(lines, i, start)) continue;
    let cited = citation(entry.text);
    let j = i + 1;
    for (; j < end; j++) {
      const line = lines[j], prev = lines[j - 1];
      if (label(line.text) || CAPTION.test(line.text)) break;
      const reset = line.index !== prev.index || line.y > prev.y;
      const continuation = reset && line.size === prev.size && !FINISH.test(prev.text) && /^\p{Ll}/u.test(line.text);
      const indent = line.x - entry.x;
      const hanging = !reset && line.y < prev.y && prev.y - line.y <= 2 * entry.size
        && indent >= 0.5 * entry.size && indent <= 4 * entry.size;
      if (!continuation && !hanging && !/https?:\S*$/i.test(prev.text)) {
        if (!citation(line.text)) break;
        if (cited && FINISH.test(prev.text) && !/^(?:arXiv|doi|https?:)/i.test(line.text)) break;
      }
      if (citation(line.text)) cited = true;
    }
    if (cited) return j;
  }
  return start;
}

function sectionBoundary(title, first, line, previous) {
  const { text } = line;
  if (sameStyle(title, line) && /\p{L}/u.test(text) && !text.startsWith("[") && !CAPTION.test(text)) return true;
  if (SECTION.test(text) || referenceHeading(text) || /^(?:Table of )?Contents$/i.test(text)) return true;
  if (/^[^,]{1,60}\b(?:received (?:his|her|the)|was born|is currently|Ph\.?D\.? student)\b/i.test(text)) return true;
  // Initials and "A Study of ..." are common within a hanging entry.
  if (!SECTION_NUMBER.test(text) || citation(text) || label(text) || !FINISH.test(previous.text)) return false;
  return text.length === 1 || /^(?:[A-Z]|[IVXLCDM]+)\. [^.,]+$/.test(text)
    || line.size > first.size && line.fontName !== first.fontName && !text.includes(".");
}

// A heading in a different style can introduce prose that looks like a
// final author and year. Bound the backward search before it sees that prose.
function distinctHeading(lines, start, i) {
  const line = lines[i], next = lines[i + 1];
  if (i === start || !next || !line.fontName || !line.size || !TITLE.test(line.text) || sameStyle(line, next)) return false;
  if ([lines[i - 1], next].some(l => l.index === line.index && Math.abs(l.y - line.y) < 1)) return false;
  if (label(next.text) || CAPTION.test(next.text) || !/\b\p{Ll}+ \p{Ll}+\b/u.test(next.text)) return false;
  for (let j = start; j < i; j++) {
    if (sameStyle(line, lines[j])) return false;
  }
  return true;
}

function referenceRanges(lines, heading) {
  const title = lines[heading], start = heading + 1, first = lines[start];
  if (!first) return [];
  if (!title.fontName || !first.fontName || !title.size || !first.size || sameStyle(title, first)) {
    const end = referencesEnd(lines, start);
    return end > start ? [[heading, end]] : [];
  }
  let end = start;
  while (end < lines.length && !sectionBoundary(title, first, lines[end], lines[end - 1])
      && !distinctHeading(lines, start, end)) end++;
  if (end === start) return [];
  const section = lines.slice(heading, end);
  if (referencesEnd(section, 1) === 1 && !numberedStart(section)) return [];

  // Keep a caption and its surrounding float. Resume only at a recognizable entry.
  const ranges = [];
  let from = start;
  while (from < end) {
    let caption = from;
    while (caption < end && !CAPTION.test(lines[caption].text)) caption++;
    const to = trimTail(lines, from, caption);
    if (to === from) break;
    ranges.push([from === start ? heading : from, to]);
    from = caption + 1;
    while (from < end && !(label(first.text) ? label(lines[from].text)
      : authorLine(lines, from, start) && citation(lines[from].text))) from++;
  }
  return ranges;
}

// Without a heading require both in-text citations and a sustained run
// of journal-style entries. Numbered explanatory notes stay in the text.
function unheadedRanges(lines, start) {
  const ranges = [];
  const { size } = lines[start];
  const before = lines[start - 1]?.text;
  if (!size || SECTION.test(before) || /\b(?:examples|prompts|questions)\s*:?$/i.test(before)) return [];
  let count = 0, cited = 0;
  let i = start;
  while (i < lines.length) {
    const entry = lines[i];
    if (entry.size !== size || !entry.text.startsWith("[" + (count + 1) + "] ")) break;
    count++;
    let end = i + 1;
    let text = entry.text;
    let continued = false;
    while (end < lines.length && end - i < 14) {
      const line = lines[end], previous = lines[end - 1];
      if (line.size !== size || label(line.text) || SECTION.test(line.text) || CAPTION.test(line.text)) break;
      const reset = line.index !== previous.index || line.y > previous.y;
      if ((reset || previous.y - line.y > 1.6 * size) && citation(text)) {
        if (FINISH.test(previous.text)) break;
        if (reset) continued = true;
      }
      if (!reset && previous.y - line.y > 4 * size) break;
      if (line.index === entry.index && line.y < entry.y && line.x < entry.x + 0.5 * size) break;
      if (/\)\.$/.test(previous.text) && citation(text)) break;
      text += " " + line.text;
      end++;
    }
    // Only a following entry can confirm a continuation after the citation.
    if (continued && !lines[end]?.text.startsWith("[" + (count + 1) + "] ")) return [];
    if (/^\[\d+\] ´?\p{Lu}\.(?:-\p{Lu}\.)? (?:\p{Ll}+ )?´?\p{Lu}/u.test(text) && text.includes(",")
        && /\b(?:19|20)\d\d\)|arXiv|doi\b/i.test(text) && !text.endsWith("?")) {
      cited++;
      if (ranges.at(-1)?.[1] === i) ranges.at(-1)[1] = end;
      else ranges.push([i, end]);
    }
    i = end;
  }
  if (count < 10 || cited < 0.7 * count) return [];
  // Leave a list embedded in ongoing prose alone.
  const next = lines[i]?.text;
  if (next && !SECTION.test(next) && !/^End Matter$/i.test(next)
      && !(/^S\d+$/.test(next) && SECTION.test(lines[i + 1]?.text))) return [];
  const mentions = new Set();
  for (let i = 0; i < start; i++) {
    for (const match of lines[i].text.matchAll(/\[(\d+)\]/g)) {
      if (match.index > 0 && Number(match[1]) <= count) mentions.add(match[1]);
    }
    if (mentions.size >= 2) return ranges;
  }
  return [];
}

// PDF line coordinates increase upwards.
function startsNextColumn(a, b) {
  return b.x >= a.right && b.y > a.y;
}

// Text after a denominator also moves right and up, but only within its line.
function columnBreak(a, b, size) {
  return startsNextColumn(a, b) && b.y - a.y > 1.5 * size;
}

// A footnote block can interrupt a bibliography at the bottom of a column.
function footnotes(lines, start, end, size) {
  for (let i = end - 1; i > start; i--) {
    const line = lines[i], previous = lines[i - 1];
    if (!(line.size < size) || previous.index !== line.index || columnBreak(previous, line, size)) break;
    if (previous.y - line.y >= 1.5 * size) {
      return FOOTNOTE.test(line.text) ? lines.slice(i, end) : [];
    }
  }
  return [];
}

// Replace only the affected text pages. Page requests retain the original entries.
function omitPdfReferences(pages) {
  const visible = pages.map(page => page.lines);
  const lines = [];
  const margins = new Set();
  for (const [index, page] of pages.entries()) {
    // A replaced entry may be just a mark by now. Find the range on
    // the original lines, then project it using PDF item positions.
    const original = page.originalLines ?? page.lines;
    for (const [offset, line] of original.entries()) {
      const text = line.text.trim();
      if (!text || /^\d+$/.test(text)) continue;
      // Ignore recurring running heads and footers with changing page numbers.
      // Two footnotes can differ only in their digits, e.g. in a link.
      if (original.length > 5 && (offset < 2 || offset >= original.length - 3)) {
        const key = Math.round(line.y) + " " + text.replace(/\d+/g, "");
        if (margins.has(key) && !referenceHeading(text) && !entryNumber(text) && !FOOTNOTE.test(text)) continue;
        margins.add(key);
      }
      lines.push({ ...line, text, index, offset });
    }
  }
  const headed = lines.some(line => referenceHeading(line.text));
  for (const [heading, line] of lines.entries()) {
    if (headed ? !referenceHeading(line.text) : !line.text.startsWith("[1] ")) continue;
    const sections = headed ? referenceRanges(lines, heading) : unheadedRanges(lines, heading);
    const ranges = [];
    const indices = new Set();
    const notes = new Map();
    for (const [start, end] of sections) {
      let last;
      for (let i = start; i < end; i++) {
        if (pages[lines[i].index].kind === "image") continue;
        indices.add(lines[i].index);
        last = lines[i];
        const next = lines[i + 1], { size } = lines[heading + 1];
        if (headed && (next?.index !== last.index || columnBreak(last, next, size))) {
          const block = footnotes(lines, start, i + 1, size);
          if (block.length) notes.set(last.index, (notes.get(last.index) ?? []).concat(block));
        }
      }
      if (last) ranges.push({ first: lines[start], last });
    }
    if (!indices.size) continue;
    const affected = [...indices];
    const numbers = affected.map(i => pages[i].number);
    const from = numbers[0];
    const to = numbers.at(-1);
    const range = numbers.length === 1 ? "page " + from
      : "pages " + (to - from + 1 === numbers.length ? from + "-" + to : numbers.join(", "));
    const marker = "[References, " + range + ": call read-pdf-pages to read them]";
    for (const index of affected) {
      const original = pages[index].originalLines;
      const cut = offset => {
        if (!original) return offset;
        const start = original[offset]?.start ?? Infinity;
        const at = visible[index].findIndex(l => l.start >= start);
        return at < 0 ? visible[index].length : at;
      };
      const kept = [];
      let cursor = 0;
      for (const [i, { first, last }] of ranges.entries()) {
        if (index < first.index || index > last.index) continue;
        if (index === first.index) kept.push(...visible[index].slice(cursor, cut(first.offset)));
        cursor = index === last.index ? cut(last.offset + 1) : visible[index].length;
        if (index === affected[0] && i === 0) kept.push({ text: marker });
      }
      for (const note of notes.get(index) ?? []) {
        kept.push(...visible[index].slice(cut(note.offset), cut(note.offset + 1)));
      }
      if (!kept.length && cursor < visible[index].length) kept.push({ text: "" });
      visible[index] = kept.concat(visible[index].slice(cursor));
    }
    break;
  }
  return visible;
}

module.exports = { CAPTION, TITLE, FINISH, startsNextColumn, omitPdfReferences };
