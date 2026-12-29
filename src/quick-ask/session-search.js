// Finds text in the shown conversation. It reads the messages themselves,
// since only the latest turns are in the document.

// Markdown as it reads once rendered. Code and formulas keep their source:
// what looks like markup inside them is text.
const MARKUP = new RegExp([
  /^[ \t>]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:^[ \t>]*\1[`~]*[ \t]*$|$(?![\s\S]))/,   // 1, 2: fenced code
  /(`+)([^`]|[^`][^\n]*?[^`])\3(?!`)/,                                            // 3, 4: inline code
  /(\$\$[\s\S]*?\$\$|\$[^\s$](?:[^$\n]*[^\s$])?\$(?!\d))/,                         // 5: formulas
  /\\([!-/:-@[-`{-~])/,                                                           // 6: escaped characters
  /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>\n]{0,500}>/,
  /!\[\[[^\]\n]{0,500}\]\]|!\[[^\]\n]{0,500}\]\([^)\n]{0,500}\)/,
  /\[\[(?:[^\]|\n]{1,500}\|)?([^\]|\n]{1,500})\]\]/,                              // 7: internal links
  /\[([^\]\n]{1,500})\]\([^)\n]{0,500}\)/,                                        // 8: links
  /^[ \t]*\|?[ \t]*(?::?-{3,}:?|:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+)[ \t]*\|?[ \t]*$/, // rules, table delimiters
  /^[ \t]*(?:>[ \t]?)+(?:\[![^\]\n]*\][-+]?)?/,
  /^[ \t]*(?:#{1,6}|[-*+])[ \t]+(?:\[.\][ \t]+)?/,
  /\*{1,3}(?=\S)|(?<=\S)\*{1,3}|~~|==/,
  /(?<![\p{L}\p{N}_])_{1,3}(?=\S)|(?<=\S)_{1,3}(?![\p{L}\p{N}_])/,
  /(\|)/,                                                                         // 9: table cells
].map(part => part.source).join("|"), "gmu");

function plainText(markdown) {
  return markdown.replace(MARKUP, (match, fence, block, ticks, code, math, escaped, target, label, cell) =>
    block ?? code ?? math ?? escaped ?? target ?? label ?? (cell ? " " : ""));
}

// Obsidian's matcher gives the places of every word, in order. Words that
// stand side by side are one place, so a phrase counts and is marked as one.
function placesOf(match, text) {
  const places = [];
  for (const [from, to] of match(text)?.matches ?? []) {
    const last = places.at(-1);
    if (last && !text.slice(last[1], from).trim()) last[1] = Math.max(last[1], to);
    else places.push([from, to]);
  }
  return places;
}

const LEAD = 24;
const LENGTH = 160;
const TITLE = 200;
const splits = (text, at) => /[\ud800-\udbff]/.test(text[at - 1] ?? "") && /[\udc00-\udfff]/.test(text[at] ?? "");

// The part of a text around its first match. `matches` stay positions in the
// whole text, and `offset` moves them into the part.
function excerpt(text, matches) {
  let from = Math.max(0, matches[0][0] - LEAD);
  let to = Math.min(text.length, from + LENGTH);
  if (splits(text, from)) from -= 1;
  if (splits(text, to)) to += 1;
  return { text: text.slice(from, to), matches, offset: 0 - from, cut: from > 0 };
}

function createSessionSearch() {
  // Settled messages do not change, so their text is worked out once.
  const texts = new WeakMap();
  function textOf(entry) {
    const source = entry.role === "user" ? entry.text ?? ""
      : [entry.displayText ?? entry.text, entry.refusalExplanation].filter(Boolean).join("\n\n");
    let known = texts.get(entry);
    if (known?.source !== source) texts.set(entry, known = { source, text: entry.role === "user" ? source : plainText(source) });
    return known.text;
  }

  // One result per question and its answer, in the order of the conversation.
  // `entry` is the message to show: the answer where both match.
  // `match` is Obsidian's matcher for the words: the places of all of them in
  // a text, or null when one is missing.
  function search(messages, match) {
    const results = [];
    let turn = -1;
    let question = null;
    let result = null;
    for (const entry of messages) {
      if (entry.role !== "user" && entry.role !== "assistant") continue;
      if (entry.role === "user" || turn < 0) {
        turn += 1;
        question = entry.role === "user" ? entry : null;
        result = null;
      }
      const text = textOf(entry);
      const matches = placesOf(match, text);
      if (!matches.length) continue;
      if (!result) results.push(result = { turn, entry, count: 0, title: null, excerpt: null });
      result.count += matches.length;
      if (result.excerpt && result.entry.role === "assistant") continue;
      result.entry = entry;
      result.excerpt = excerpt(text, matches);
      if (entry.role === "assistant") result.title = (question?.text || question?.selections?.[0]?.text || "").trim().slice(0, TITLE) || null;
    }
    return results;
  }

  return { search };
}

module.exports = { createSessionSearch, placesOf, plainText };
