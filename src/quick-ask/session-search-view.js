const { createSessionSearch, placesOf } = require("./session-search");
const { labelWithHiddenText } = require("./hidden-label");
const { highlightSlot } = require("./selection-popup");
const { isCompositionEvent } = require("./file-picker");

// The search bar under the session header. Typing lists the questions and
// answers that match; choosing one folds the list and shows it in the
// conversation, with the bar still there to step to the next.
//
// Obsidian has no public find bar for a custom view. This one has the elements
// and class names of the bar in a note, so Obsidian and the theme style it, and
// the same words and keys. Matching and the marks in the list are Obsidian's.

const MATCH_HIGHLIGHT = "scholar-quick-ask-search-match";
const CURRENT_HIGHLIGHT = "scholar-quick-ask-search-current";
// Drawn beside or instead of the message's own text.
const SKIPPED = ["button", "svg", "mjx-container", ".math", ".mermaid", ".scholar-quick-ask-sr-only",
  ".scholar-quick-ask-visual-toolbar", ".scholar-quick-ask-visual-source", ".scholar-quick-ask-visual-error"].join();

let sequence = 0;

function textNodes(node, found = []) {
  for (const child of node.childNodes) {
    if (child.nodeType === 3) found.push(child);
    else if (child.nodeType === 1 && !child.matches(SKIPPED)) textNodes(child, found);
  }
  return found;
}

// The matches in a rendered message. A match may run across inline elements.
function matchRanges(body, match) {
  const nodes = textNodes(body);
  const found = placesOf(match, nodes.map(node => node.textContent).join(""));
  let at = 0, start = 0;
  const seek = offset => {
    while (start + nodes[at].textContent.length < offset) start += nodes[at++].textContent.length;
    return [nodes[at], offset - start];
  };
  return found.map(([from, to]) => {
    const range = body.ownerDocument.createRange();
    // The first character decides where a match starts, so one that begins a
    // node is not placed at the end of the node before.
    const [node, offset] = seek(from + 1);
    range.setStart(node, offset - 1);
    range.setEnd(...seek(to));
    return range;
  });
}

// `reveal(entry, passage)` shows a message; `passage(body)` gives the place in
// it to scroll to, and is asked again whenever the layout changes, until
// `release()` says that the place no longer matters.
function createSessionSearchBar({ parent, before, ui, translate, messages, reveal, release, bodyOf, onClose }) {
  const { search } = createSessionSearch();
  // Taken when the bar opens, since a sidebar can move to another window.
  let doc = null;
  let markMatches = null, markCurrent = null;
  const listId = `scholar-quick-ask-find-list-${++sequence}`;

  let open = false;
  // Finds the words in the field, or null when there are none.
  let match = null;
  let results = [];
  // The result on show in the conversation, and the one picked in the list.
  let current = -1;
  let active = 0;
  let listed = false;
  let options = [];

  const root = ui.createEl(parent, "div", { cls: "document-search-container scholar-quick-ask-find", attributes: { role: "search" } });
  parent.insertBefore(root, before);
  root.hidden = true;
  const bar = ui.createEl(root, "div", { cls: "document-search" });
  const field = ui.createEl(bar, "div", { cls: "search-input-container document-search-input" });
  const input = ui.createEl(field, "input", { attributes: { type: "text", spellcheck: "false", role: "combobox",
    "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": listId } });
  const count = ui.createEl(field, "div", { cls: "document-search-count", attributes: { role: "status" } });
  const name = labelWithHiddenText(ui, input, "", root);
  const nameEl = root.lastChild;
  const buttons = ui.createEl(bar, "div", { cls: "document-search-buttons" });
  const button = (icon, action, cls = "document-search-button") => {
    const element = ui.createEl(buttons, "button", { cls: `clickable-icon ${cls}`, attributes: { type: "button" } });
    ui.setIcon(element, icon);
    // The focus stays in the field, so the keys go on working.
    element.addEventListener("mousedown", event => event.preventDefault());
    element.addEventListener("click", action);
    return element;
  };
  const previous = button("lucide-arrow-up", () => step(-1));
  const next = button("lucide-arrow-down", () => step(1));
  const dismiss = button("lucide-x", () => close(), "document-search-close-button");
  const list = ui.createEl(root, "div", { cls: "scholar-quick-ask-find-list", attributes: { role: "listbox", id: listId, "aria-labelledby": name } });
  list.hidden = true;

  input.addEventListener("input", event => { if (!isCompositionEvent(event)) typed(); });
  input.addEventListener("compositionend", typed);
  input.addEventListener("click", () => { if (!listed) showList(true); });
  root.addEventListener("keydown", onKey);

  function label() {
    nameEl.textContent = translate("find.placeholder");
    input.setAttribute("placeholder", translate("find.placeholder"));
    for (const [element, key] of [[previous, "find.previous"], [next, "find.next"], [dismiss, "find.close"]])
      ui.setTooltip(element, translate(key), { placement: "top" });
  }

  function leavePassage() {
    markMatches([]);
    markCurrent([]);
    release();
  }

  function typed() {
    if (!open) return;
    const words = input.value.trim();
    match = words ? ui.textMatcher(words) : null;
    results = match ? search(messages(), match) : [];
    current = -1;
    active = 0;
    leavePassage();
    showList(Boolean(match));
    list.scrollTop = 0;
  }

  function paintCount() {
    ui.setText(count, match ? `${current + 1} / ${results.length}` : "");
    input.classList.toggle("mod-no-match", Boolean(match) && !results.length);
  }

  function showList(show) {
    if (listed !== (show && Boolean(match))) {
      listed = !listed;
      doc[listed ? "addEventListener" : "removeEventListener"]("pointerdown", onLeave, true);
      doc[listed ? "addEventListener" : "removeEventListener"]("focusin", onLeave);
    }
    list.hidden = !listed || !results.length;
    input.setAttribute("aria-expanded", String(!list.hidden));
    ui.clear(list);
    options = listed ? results.map(paintOption) : [];
    paintCount();
    markActive();
  }

  function paintOption(result, index) {
    const option = ui.createEl(list, "div", { cls: "scholar-quick-ask-find-result",
      attributes: { role: "option", id: `${listId}-${index}` } });
    if (result.title) ui.createEl(option, "div", { cls: "scholar-quick-ask-find-title", text: result.title });
    const line = ui.createEl(option, "div", { cls: `scholar-quick-ask-find-excerpt${result.title ? "" : " is-question"}` });
    const { text, matches, offset, cut } = result.excerpt;
    if (cut) ui.createEl(line, "span", { text: "…" });
    ui.highlightMatches(line, text, matches, offset);
    if (result.count > 1) ui.createEl(option, "div", { cls: "scholar-quick-ask-find-times", text: translate("find.times", { count: result.count }) });
    option.classList.toggle("is-current", index === current);
    option.addEventListener("mousedown", event => event.preventDefault());
    option.addEventListener("click", () => show(index));
    return option;
  }

  function markActive() {
    for (const [index, option] of options.entries()) {
      option.classList.toggle("is-active", index === active);
      option.setAttribute("aria-selected", String(index === active));
    }
    if (options[active]) input.setAttribute("aria-activedescendant", options[active].getAttribute("id"));
    else input.removeAttribute("aria-activedescendant");
  }

  function show(index) {
    current = active = index;
    showList(false);
    const { entry } = results[index];
    leavePassage();
    reveal(entry, passageIn(entry));
  }

  // Formulas, images and highlighted code are drawn after the text, so the
  // matches are looked for again when the text or their nodes have changed.
  function passageIn(entry) {
    const wanted = match;
    let searched = null;
    let ranges = [];
    return body => {
      if (!open || match !== wanted || results[current]?.entry !== entry) return null;
      const text = body.textContent;
      if (text !== searched || ranges.some(range => range.collapsed || !range.startContainer.isConnected)) {
        searched = text;
        ranges = matchRanges(body, wanted);
        markCurrent(ranges.slice(0, 1));
        markMatches(ranges.slice(1));
      }
      return ranges[0] ?? null;
    };
  }

  function step(direction) {
    if (!results.length) return;
    show(current < 0 ? (direction > 0 ? active : results.length - 1) : (current + direction + results.length) % results.length);
  }

  function onKey(event) {
    if (isCompositionEvent(event)) return;
    const { key } = event;
    if (key === "Escape") {
      // Over a passage already on show, the first Esc only folds the list.
      if (listed && current >= 0) showList(false);
      else close();
    } else if (event.target !== input || event.ctrlKey || event.metaKey || event.altKey) return;
    else if (key === "Enter") {
      if (event.shiftKey) step(-1);
      else if (listed && results.length) show(active);
      else step(1);
    } else if ((key === "ArrowDown" || key === "ArrowUp") && results.length) {
      if (listed) active = (active + (key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
      else showList(true);
      markActive();
      options[active].scrollIntoView({ block: "nearest" });
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onLeave(event) {
    if (!root.contains(event.target)) showList(false);
  }

  function close({ focus = true } = {}) {
    if (!open) return;
    const focused = root.contains(doc.activeElement);
    open = false;
    showList(false);
    results = [];
    match = null;
    current = -1;
    leavePassage();
    root.hidden = true;
    onClose({ focus: focus && focused });
  }

  return {
    get open() { return open; },
    step,
    // Opens with what is selected in the conversation, as a note does.
    show() {
      if (!open) {
        open = true;
        doc = parent.ownerDocument;
        markMatches = highlightSlot(doc.defaultView, MATCH_HIGHLIGHT);
        markCurrent = highlightSlot(doc.defaultView, CURRENT_HIGHLIGHT);
        root.hidden = false;
        label();
        const selection = doc.getSelection();
        input.value = before.contains(selection.anchorNode) ? selection.toString() : "";
        typed();
      }
      input.focus();
      input.select();
    },
    close,
    // The conversation gained messages or was drawn anew. The passage on show
    // stays, unless its message is gone from the document.
    refresh() {
      if (!open || !match) return;
      const shown = results[current];
      const picked = results[active]?.turn;
      results = search(messages(), match);
      current = shown && bodyOf(shown.entry)?.isConnected ? results.findIndex(result => result.entry === shown.entry) : -1;
      active = Math.max(0, results.findIndex(result => result.turn === picked));
      if (current < 0) leavePassage();
      showList(listed);
    },
  };
}

module.exports = { createSessionSearchBar, matchRanges };
