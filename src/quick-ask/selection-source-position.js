const { blankComments, offsetOfPosition } = require("./selection-note-export");

// Finds the explored passage in a rendered copy of its source. The recorded
// position belongs to the Markdown, so the two texts are compared without the
// characters that rendering drops or adds, and the text around the passage
// tells repeats apart.

// Markdown that never reaches the rendered text. An escaped character is
// matched only so that it does not start one of the others. The limits keep
// a line full of unclosed brackets from being read over and over.
const FRONTMATTER = /^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/;
const HIDDEN = new RegExp([
  /\\[\s\S]/,
  /<!--[\s\S]{0,5000}?-->|<\/?[a-zA-Z][^>\n]{0,500}>/,                           // HTML comments and tags
  /!\[\[[^\]\n]{0,500}\]\]|!\[[^\]\n]{0,500}\]\([^)\n]{0,500}\)/,                 // embeds
  /\[\[[^\]|\n]{0,500}\||\]\([^)\n]{0,500}\)/,                                    // link targets
  /\$\$[\s\S]*?\$\$|\$[^\s$](?:[^$\n]*[^\s$])?\$(?!\d)/,                          // math
  /^[ \t>]*(?:\[![^\]\n]*\][-+]?|(?:[-*+]|\d+[.)])[ \t]+(?:\[.\][ \t])?)/,        // callout types, list markers
  /^[ \t>]*(?:`{3,}|~{3,}).*$|(?:^|[ \t])\^[\w-]+[ \t]*$/,                        // code fences, block IDs
].map(part => part.source).join("|"), "gm");
// Rendered text that a selection never holds; then also what is not in the
// Markdown. The glyphs of a formula are text since MathJax 4, so a selection
// in rendered text holds them.
const UNSELECTED = [".mermaid", ".frontmatter", ".metadata-container", ".footnote-backref",
  ".scholar-quick-ask-visual-source", ".scholar-quick-ask-visual-error"].join();
const ADDED = UNSELECTED + ",.math,.internal-embed";
const IGNORED = /[\s\u200b*_`~=#>\\[\]|:^-]/;

// How much text beside the passage has to match, tried widest first. With none,
// the passage itself has to be the only one, and a short one could still be
// other text that rendering added.
const CONTEXTS = [256, 64, 8, 0];
const LONG_ENOUGH = 12;
// Rendered blocks that usually come from one line of Markdown.
const LINES = "h1, h2, h3, h4, h5, h6, p, li, tr";

const blank = text => " ".repeat(text.length);
const sourceText = markdown => blankComments(markdown.replace(FRONTMATTER, blank))
  .replace(HIDDEN, match => match.startsWith("\\") ? match : blank(match));

// As long as textContent, so an offset in one is an offset in the other.
function renderedText(node, skipped = ADDED) {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1) return "";
  if (node.matches(skipped)) return blank(node.textContent);
  return Array.from(node.childNodes, child => renderedText(child, skipped)).join("");
}

function condense(text) {
  const at = [];
  let kept = "";
  for (let i = 0; i < text.length; i++) {
    if (IGNORED.test(text[i])) continue;
    kept += text[i];
    at.push(i);
  }
  return { text: kept, at };
}

// The first kept character at or after an offset.
function indexAt({ at }, offset) {
  let low = 0, high = at.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (at[middle] < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

// Where `part` occurs in `text`, or -1 unless that is exactly once.
function onlyIndex(text, part) {
  const index = part ? text.indexOf(part) : -1;
  return index >= 0 && text.indexOf(part, index + 1) < 0 ? index : -1;
}

// The passage together with text beside it has to be unique. A rendering
// difference on one side leaves the other. `source` is the text the
// surroundings come from: a repeat there could be mistaken for the passage.
function matchPassage(page, wanted, before, after, source = null) {
  if (!wanted) return -1;
  for (const size of CONTEXTS) {
    if (!size && source !== null && wanted.length < LONG_ENOUGH) break;
    const left = before.slice(Math.max(0, before.length - size)), right = after.slice(0, size);
    for (const [head, tail] of [[left, right], [left, ""], ["", right]]) {
      const text = head + wanted + tail;
      if (source !== null && onlyIndex(source, text) < 0) continue;
      const index = onlyIndex(page, text);
      if (index >= 0) return index + head.length;
    }
  }
  return -1;
}

// A sidebar source records the title line of the callout it was selected in.
function sidebarCallout(body, note, rootPosition) {
  const turns = text => text.match(/(?:^|\n\n)> \[!question\]/g)?.length ?? 0;
  const callouts = Array.from(body.querySelectorAll(".callout")).filter(item => !item.parentElement.closest(".callout"));
  return callouts.length === turns(note) ? callouts[turns(note.slice(0, offsetOfPosition(note, rootPosition)))] : null;
}

// The block drawn from the line at `position`, else from the closest line
// above it that has one of its own.
function closestBlock(body, note, source, position) {
  const blocks = new Map();
  for (const block of body.querySelectorAll(LINES)) {
    const { text } = condense(renderedText(block, ADDED + ",ul,ol"));
    // A loose list item holds a paragraph with the same text.
    if (!blocks.has(text)) blocks.set(text, block);
    else if (!blocks.get(text)?.contains(block)) blocks.set(text, null);
  }
  let end = note.indexOf("\n", position);
  if (end < 0) end = note.length;
  while (end >= 0) {
    const from = end ? note.lastIndexOf("\n", end - 1) + 1 : 0;
    const text = source.text.slice(indexAt(source, from), indexAt(source, end));
    if (text && blocks.get(text)) return blocks.get(text);
    end = from - 1;
  }
  return null;
}

// `passage` is the range to mark, when it is certain. `place` is where to
// scroll: the passage, else the closest place known, else null for the top.
function locateSource(body, { noteText, rootPosition, passage: selected, sidebar }, passageRange) {
  // Line and column mean the same whatever the line breaks are.
  const note = noteText.replace(/\r\n?/g, "\n"), selection = selected.replace(/\r\n?/g, "\n");
  const wanted = condense(selection).text;

  function range(scope, page, start, length) {
    if (start < 0) return null;
    const from = page.at[start], to = page.at[start + length - 1] + 1;
    return passageRange(scope, { text: scope.textContent.slice(from, to), offset: from });
  }

  if (sidebar) {
    const callout = sidebarCallout(body, note, rootPosition), scope = callout ?? body;
    const page = condense(renderedText(scope, UNSELECTED));
    const [before, after] = [sidebar.before, sidebar.after].map(text => condense(sourceText(text)).text);
    const passage = range(scope, page, matchPassage(page.text, wanted, before, after), wanted.length);
    return { passage, place: passage ?? callout };
  }

  const source = condense(sourceText(note));
  const position = offsetOfPosition(note, rootPosition);
  let passage;
  if (position !== null && note.startsWith(selection, position)) {
    const page = condense(renderedText(body));
    // The selection is Markdown here, so it is taken from the source.
    const start = indexAt(source, position), end = indexAt(source, position + selection.length);
    const text = source.text.slice(start, end);
    passage = range(body, page, matchPassage(page.text, text, source.text.slice(0, start), source.text.slice(end), source.text), text.length);
  } else {
    // Reading view records no position. What was selected is rendered text,
    // so only that can say whether it is the only place with these words.
    const page = condense(renderedText(body, UNSELECTED));
    passage = range(body, page, onlyIndex(page.text, wanted), wanted.length);
  }
  return { passage, place: passage ?? (position === null ? null : closestBlock(body, note, source, position)) };
}

module.exports = { locateSource };
