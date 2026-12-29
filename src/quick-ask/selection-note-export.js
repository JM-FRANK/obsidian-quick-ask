const { parser } = require("@lezer/markdown");
const { t } = require("./i18n");

const byTurnId = turns => new Map(turns.map(turn => [turn.id, turn]));
const byId = (a, b) => a.id - b.id;

function unselectedAncestors(turnById, selected) {
  const ancestors = new Set();
  for (const id of selected) {
    let parentId = turnById.get(id)?.parentId;
    while (turnById.has(parentId) && !selected.has(parentId) && !ancestors.has(parentId)) {
      ancestors.add(parentId);
      parentId = turnById.get(parentId).parentId;
    }
  }
  return ancestors;
}

function impliedAncestors(turns, selected) {
  return unselectedAncestors(byTurnId(turns), new Set(selected));
}

function resolveExportScope(turns, request) {
  const turnById = byTurnId(turns);
  const requested = new Set(request.view === "tree" ? request.selected : []);
  if (request.view === "answer") {
    for (let turn = turnById.get(request.activeId); turn; turn = turnById.get(turn.parentId)) {
      requested.add(turn.id);
    }
  } else if (request.view === "tree" && requested.size === 0) {
    for (const turn of turns) requested.add(turn.id);
  }
  const full = new Set([...requested].filter(id => turnById.get(id)?.status === "completed"));
  return { full, skeleton: unselectedAncestors(turnById, full) };
}

const SUFFIX_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function blockIdSuffix(getRandomValues = bytes => globalThis.crypto.getRandomValues(bytes)) {
  const bytes = new Uint8Array(3);
  let suffix = "";
  while (suffix.length < 3) {
    getRandomValues(bytes);
    for (const byte of bytes) {
      // 252 is the largest multiple of 36 that fits in a byte.
      if (byte >= 252) continue;
      suffix += SUFFIX_ALPHABET[byte % 36];
      if (suffix.length === 3) break;
    }
  }
  return suffix;
}

// Epoch ms of a turn's question, or null for turns from before askedAt was
// recorded. Hand-written snapshots may give an ISO string instead.
function askedTime(turn) {
  const value = typeof turn.askedAt === "string" ? Date.parse(turn.askedAt) : turn.askedAt;
  return Number.isFinite(value) ? value : null;
}

function blockId(turn, suffix) {
  const asked = askedTime(turn);
  if (asked === null) return `qa-n${turn.id}-${suffix}`;
  const date = new Date(asked);
  const twoDigits = value => String(value).padStart(2, "0");
  const day = [date.getFullYear() % 100, date.getMonth() + 1, date.getDate()].map(twoDigits).join("");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join("");
  return `qa-${day}-${time}-${suffix}`;
}

function exportBlockIds(turns, suffix) {
  const ids = new Map();
  const used = new Set();
  for (const turn of [...turns].sort(byId)) {
    const base = blockId(turn, suffix);
    ids.set(turn.id, used.has(base) ? `${base}-${turn.id}` : base);
    used.add(base);
  }
  return ids;
}

// The UTF-16 offset of a 1-based line and 0-based column in the note text,
// the shape the exploration records as its root position.
function offsetOfPosition(noteText, position) {
  const line = position?.startLine;
  if (typeof noteText !== "string" || !Number.isInteger(line) || line < 1) return null;
  const pattern = /\r\n|\n|\r/g;
  let start = 0;
  for (let current = 1; current < line; current++) {
    if (!pattern.exec(noteText)) return null;
    start = pattern.lastIndex;
  }
  const column = Number.isInteger(position.startColumn) && position.startColumn > 0 ? position.startColumn : 0;
  return Math.min(start + column, noteText.length);
}

// Where the root passage starts in the note text. A recorded position is
// trusted when it was resolved against this text, or when the whole passage
// still starts there. Otherwise (Reading view records no line, or the note
// changed) the passage is searched: the whole of it, then its first line,
// which survives rendering differences, each only when it occurs exactly
// once. null leaves a file-level backlink.
function rootOffsetFor(noteText, rootPosition, rootText) {
  if (typeof noteText !== "string") return null;
  const passage = typeof rootText === "string" ? lineFeeds(rootText).value : "";
  const note = lineFeeds(noteText);
  const offset = offsetOfPosition(noteText, rootPosition);
  if (offset !== null && (rootPosition.lineOrigin === "current"
    || (passage.trim() && note.value.startsWith(passage, note.normalized(offset))))) return offset;
  return uniqueOffset(note, passage) ?? uniqueOffset(note, lines(passage)[0]);
}

// A selection reports its line breaks as LF whatever the note uses, so both
// are compared with every break as LF. The positions of collapsed CRLFs map
// an offset between the two texts.
function lineFeeds(text) {
  const collapsed = [];
  const value = text.replace(/\r\n?/g, (match, offset) => {
    if (match.length === 2) collapsed.push(offset);
    return "\n";
  });
  const count = test => {
    let low = 0, high = collapsed.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (test(middle)) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return {
    value,
    normalized: offset => offset - count(index => collapsed[index] < offset),
    original: index => index + count(k => collapsed[k] - k < index),
  };
}

// Where a passage occurs exactly once; plain search, so a passage of any
// length is fine, and overlapping occurrences count.
function uniqueOffset(note, passage) {
  if (!passage.trim()) return null;
  const found = note.value.indexOf(passage);
  return found >= 0 && note.value.indexOf(passage, found + 1) < 0 ? note.original(found) : null;
}

// Obsidian %%comments%% are hidden, so a heading inside one is not a link
// target. Blanking them keeps every offset in place. A %% inside code is
// literal text, as in Obsidian, and neither opens nor closes a comment.
function blankComments(body) {
  if (!body.includes("%%")) return body;
  const code = [];
  parser.parse(body).iterate({ enter(node) {
    if (node.name !== "FencedCode" && node.name !== "CodeBlock" && node.name !== "InlineCode") return true;
    code.push([node.from, node.to]);
    return false;
  } });
  const inCode = index => code.some(([from, to]) => index >= from && index < to);
  const blank = text => text.replace(/[^\r\n]/g, " ");
  let result = "";
  let copied = 0;
  let open = null;
  for (const marker of body.matchAll(/%%/g)) {
    if (inCode(marker.index)) continue;
    if (open === null) open = marker.index;
    else {
      const end = marker.index + 2;
      result += body.slice(copied, open) + blank(body.slice(open, end));
      copied = end;
      open = null;
    }
  }
  if (open !== null) {
    result += body.slice(copied, open) + blank(body.slice(open));
    copied = body.length;
  }
  return result + body.slice(copied);
}

// Source offsets are UTF-16 positions in the original note, including CRLF.
function findSourceHeading(noteText, offset) {
  if (typeof noteText !== "string" || !Number.isInteger(offset) || offset < 0 || offset > noteText.length) return null;
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(noteText);
  const bodyStart = frontmatter?.[0].length ?? 0;
  if (offset < bodyStart) return null;
  const body = blankComments(noteText.slice(bodyStart));
  let heading = null;
  for (let node = parser.parse(body).topNode.firstChild; node && node.from <= offset - bodyStart; node = node.nextSibling) {
    if (node.name.startsWith("ATXHeading")) {
      const [opening, closing] = node.getChildren("HeaderMark");
      heading = body.slice(opening.to, closing?.from ?? node.to).trim();
    } else if (node.name.startsWith("SetextHeading")) {
      heading = body.slice(node.from, node.getChild("HeaderMark").from).trim();
    }
  }
  return heading;
}

// The title rule of the popup path, answer view and exported entries: a
// follow-up that explains a passage of its parent is titled by the action.
function turnTitle(turn, translate) {
  return turn.kind === "selection" && turn.parentId !== null ? translate("explore.continue") : turn.text;
}

const lines = text => text.split(/\r\n|\n/);
const firstLineTitle = (turn, translate) => lines(turnTitle(turn, translate))[0].trimEnd();
// The root's text is the selected passage, which the opening quote already
// shows in full; its entry is titled shortened, as in the popup's path row.
const entryTitle = (turn, translate) => turn.parentId === null ? shorten(lines(turn.text)[0]) : firstLineTitle(turn, translate);
// How other entries name a turn: an explained passage is named by the
// passage, since "Explain this passage" alone cannot tell two branches apart.
// Full entries keep the popup's title and show the passage as their anchor.
const referenceTitle = (turn, translate) => turn.kind === "selection" && turn.parentId !== null
  ? translate("explore.export.explain").replace("{passage}", () => shorten(turn.text))
  : shorten(firstLineTitle(turn, translate));

function shorten(value) {
  const source = value.trim().replace(/\s+/g, " ");
  return source.length > 70 ? `${source.slice(0, 69)}…` : source;
}

function quoteText(text, prefix = ">", preserveTrailing = false) {
  return lines(text).map(line => line.trim() ? `${prefix} ${preserveTrailing ? line : line.trimEnd()}` : prefix).join("\n");
}

function sourceLink(path, noteText, rootOffset, translate) {
  const target = path.replace(/\.md$/i, "");
  const heading = findSourceHeading(noteText, rootOffset)?.replace(/[#|^:%[\]\\]/g, " ").replace(/\s+/g, " ").trim();
  return heading ? `[[${target}#${heading}|${translate("explore.export.source")}]]` : `[[${target}]]`;
}

function byAskedTime(a, b) {
  // Turns from older snapshots precede newly dated turns after resuming.
  const time = turn => askedTime(turn) ?? -Infinity;
  return (time(a) - time(b)) || byId(a, b);
}

function depthFirst(ordered) {
  const children = new Map();
  for (const turn of ordered) {
    if (!children.has(turn.parentId)) children.set(turn.parentId, []);
    children.get(turn.parentId).push(turn);
  }
  const stack = (children.get(null) ?? []).slice().reverse();
  const result = [];
  while (stack.length) {
    const turn = stack.pop();
    result.push(turn);
    const branch = children.get(turn.id) ?? [];
    for (let index = branch.length - 1; index >= 0; index--) stack.push(branch[index]);
  }
  return result;
}

function parentLine(turn, turnById, ids, translate) {
  const title = parent => referenceTitle(parent, translate);
  const link = parent => {
    // Obsidian shows character references in an alias literally, so the
    // characters that would end the link become spaces instead.
    const label = title(parent).replace(/[|[\]]/g, " ").replace(/\s+/g, " ").trim();
    return `[[#^${ids.get(parent.id)}|${label}]]`;
  };
  const parent = turnById.get(turn.parentId);
  if (ids.has(parent.id)) return translate("explore.export.from").replace("{link}", () => link(parent));

  const segments = [];
  for (let ancestor = parent; ancestor; ancestor = turnById.get(ancestor.parentId)) {
    if (ids.has(ancestor.id)) {
      segments.push(link(ancestor));
      break;
    }
    segments.push(ancestor.parentId === null ? `「${shorten(ancestor.text)}」` : title(ancestor));
  }
  return translate("explore.export.via").replace("{path}", () => segments.reverse().join(" › "));
}

const defaultTranslate = key => t(undefined, key);

function renderQuestionCallout({ title, parent, question, quotes = [], answer, id }) {
  let markdown = ("> [!question] " + title).trimEnd();
  if (parent) markdown += `\n> ${parent}\n>`;
  if (question?.includes("\n")) markdown += `\n${quoteText(question)}\n>`;
  for (const quote of quotes) markdown += `\n${quoteText(quote, "> >")}\n>`;
  if (answer != null) markdown += "\n" + quoteText(answer, ">", true);
  return `${markdown}\n\n^${id}`;
}

function renderExplorationNote({
  turns, scope, order = "chronological", path, noteText, rootOffset, translate = defaultTranslate, suffix,
}) {
  if (!scope.full.size) return "";
  const turnById = byTurnId(turns);
  const root = turns.find(turn => turn.parentId === null);
  const ordered = turns.filter(turn => scope.full.has(turn.id) || (order === "depth-first" && scope.skeleton.has(turn.id)))
    .sort(byAskedTime);
  const entries = order === "depth-first" ? depthFirst(ordered) : ordered;
  const ids = exportBlockIds(entries, suffix);
  const markdown = [
    // A sidebar exploration has no note to link back to.
    (path ? ["> [!quote]", quoteText(root.text), ">", `> ${sourceLink(path, noteText, rootOffset, translate)}`]
      : ["> [!quote]", quoteText(root.text)]).join("\n"),
  ];

  for (const turn of entries) {
    const full = scope.full.has(turn.id);
    const title = full ? entryTitle(turn, translate) : referenceTitle(turn, translate);
    const hasParent = full && turn.parentId !== null;
    const anchor = hasParent ? (turn.kind === "selection" ? turn.text : turn.quote?.text) : null;
    markdown.push(renderQuestionCallout({
      title, id: ids.get(turn.id),
      parent: hasParent && parentLine(turn, turnById, ids, translate),
      question: full && turn.kind === "question" ? turn.text : null,
      quotes: anchor ? [anchor] : [],
      answer: full ? turn.answer : null,
    }));
  }
  return `${markdown.join("\n\n")}\n\n`;
}

function exportExplorationMarkdown({
  turns, request, order, path, noteText, rootPosition,
  rootOffset = rootOffsetFor(noteText, rootPosition, turns.find(turn => turn.parentId === null)?.text), translate, getRandomValues,
}) {
  const scope = resolveExportScope(turns, request);
  if (!scope.full.size) return "";
  return renderExplorationNote({
    turns, scope, order, path, noteText, rootOffset, translate, suffix: blockIdSuffix(getRandomValues),
  });
}

module.exports = {
  resolveExportScope, impliedAncestors, blockIdSuffix, blockId, exportBlockIds, renderQuestionCallout,
  blankComments, findSourceHeading, offsetOfPosition, rootOffsetFor, askedTime, turnTitle, renderExplorationNote, exportExplorationMarkdown,
};
