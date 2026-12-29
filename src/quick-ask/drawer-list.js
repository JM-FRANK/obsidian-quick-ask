const { labelWithHiddenText } = require("./hidden-label");

// One compartment of the sidebar drawer: a scrolling column of cards. The
// drawer decides which cards there are, in what order, and what they do. Rows
// are kept and updated in place, so scrolling, focus and hover survive updates.

// Keep in step with the leaving animation in styles.css.
const LEAVE_DURATION = 170;
// A line fades out over its last pixels (see styles.css). Text that ends this
// close to the edge is too faint to read, so it counts as cut off.
const TITLE_FADE = 20;
const SOURCE_FADE = 12;

function createDrawerList({ doc, ui, parent, kind, onOpen, onMenu }) {
  const win = doc.defaultView;
  const rows = new Map();
  const headings = new Map();
  let visible = [];

  const list = ui.createEl(parent, "div", { cls: `scholar-quick-ask-drawer-list is-${kind}`, attributes: { role: "group" } });
  labelWithHiddenText(ui, list, "", parent);
  const name = parent.lastChild;
  const empty = ui.createEl(list, "div", { cls: "scholar-quick-ask-drawer-empty" });
  list.addEventListener("scroll", fade, { passive: true });

  function fade() {
    list.classList.toggle("has-more-above", list.scrollTop > 1);
    list.classList.toggle("has-more-below", list.scrollHeight - list.clientHeight - list.scrollTop > 1);
  }

  function isCut(element, faded) {
    const range = doc.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().width > element.clientWidth - faded;
  }

  function createRow(id) {
    const row = { id, card: {} };
    row.el = ui.createEl(list, "div", { cls: "scholar-quick-ask-drawer-card" });
    row.main = ui.createEl(row.el, "button", { cls: "scholar-quick-ask-drawer-card-main", attributes: { type: "button" } });
    row.icon = ui.createEl(row.main, "span", { cls: "scholar-quick-ask-drawer-card-icon", attributes: { "aria-hidden": "true" } });
    row.state = ui.createEl(row.main, "span", { cls: "scholar-quick-ask-sr-only" });
    row.text = ui.createEl(row.main, "span", { cls: "scholar-quick-ask-drawer-card-text" });
    row.title = ui.createEl(row.text, "span", { cls: "scholar-quick-ask-drawer-card-title" });
    if (kind === "explorations") row.source = ui.createEl(row.text, "span", { cls: "scholar-quick-ask-drawer-card-source" });
    row.time = ui.createEl(row.text, "span", { cls: "scholar-quick-ask-drawer-card-time" });
    row.more = ui.createEl(row.el, "button", { cls: "clickable-icon scholar-quick-ask-drawer-card-more",
      attributes: { type: "button", "aria-haspopup": "menu" } });
    ui.setIcon(row.more, "ellipsis");
    row.main.addEventListener("click", () => onOpen(row.card));
    row.more.addEventListener("click", () => onMenu(row.card, row.more));
    // Measured only when the pointer arrives. The tooltip sits on the text,
    // so the button keeps the name made of its own content.
    row.main.addEventListener("pointerenter", () => {
      const { card } = row;
      if (card.hidesText || isCut(row.title, TITLE_FADE) || (row.source && isCut(row.source, SOURCE_FADE))) ui.setTooltip(row.text, card.tooltip);
      else row.text.removeAttribute("aria-label");
    });
    return row;
  }

  function update(row, card) {
    const { card: before } = row;
    row.card = card;
    if (card.icon !== before.icon) ui.setIcon(row.icon, card.icon);
    for (const state of ["current", "running", "unread", "missing"]) {
      if (card[state] !== before[state]) row.el.classList.toggle(`is-${state}`, card[state] === true);
    }
    if (card.current !== before.current) row.main.setAttribute("aria-current", String(card.current));
    for (const part of ["state", "title", "source", "time"]) {
      if (row[part] && card[part] !== before[part]) row[part].textContent = card[part];
    }
    if (card.manage !== before.manage) {
      row.more.setAttribute("aria-label", card.manage);
      ui.setTooltip(row.more, card.manage);
    }
  }

  function heading({ key, label }) {
    let element = headings.get(key);
    if (!element) {
      element = ui.createEl(list, "div", { cls: "scholar-quick-ask-drawer-heading", attributes: { role: "heading", "aria-level": "3" } });
      headings.set(key, element);
    }
    if (element.textContent !== label) element.textContent = label;
    return element;
  }

  function leave(row) {
    if (!row.el.isConnected) { row.el.remove(); return; }
    row.el.inert = true;
    row.el.classList.add("is-leaving");
    win.setTimeout(() => row.el.remove(), LEAVE_DURATION);
  }

  // Moves only the nodes that are out of place: a moved node loses focus.
  function arrange(nodes) {
    const wanted = new Set(nodes);
    for (const child of [...list.children]) {
      if (!wanted.has(child) && !child.classList.contains("is-leaving")) child.remove();
    }
    const skipLeaving = node => {
      while (node?.classList.contains("is-leaving")) node = node.nextSibling;
      return node;
    };
    let cursor = skipLeaving(list.firstChild);
    for (const node of nodes) {
      if (node === cursor) cursor = skipLeaving(cursor.nextSibling);
      else list.insertBefore(node, cursor);
    }
  }

  // `sections` are { key, label, cards }. While searching, the matches of all
  // sections form one list without headings.
  function paint(sections, { query, emptyText }) {
    const top = list.scrollTop;
    const active = doc.activeElement;
    const focused = visible.findIndex(row => row.el.contains(active));
    const known = new Set(), nodes = [];
    visible = [];
    for (const section of sections) {
      const start = nodes.length;
      for (const card of section.cards) {
        known.add(card.id);
        if (query && !card.search.toLocaleLowerCase().includes(query)) continue;
        let row = rows.get(card.id);
        if (!row) rows.set(card.id, row = createRow(card.id));
        update(row, card);
        visible.push(row);
        nodes.push(row.el);
      }
      if (section.label && !query && nodes.length > start) nodes.splice(start, 0, heading(section));
    }
    for (const [id, row] of rows) {
      if (known.has(id)) continue;
      rows.delete(id);
      leave(row);
    }
    if (!nodes.length) {
      empty.textContent = emptyText;
      nodes.push(empty);
    }
    arrange(nodes);
    if (focused >= 0) {
      if (visible.some(row => row.el.contains(active))) active.focus({ preventScroll: true });
      else focusAt(focused);
    }
    list.scrollTop = top;
  }

  function focusAt(index) {
    visible[Math.min(index, visible.length - 1)]?.main.focus({ preventScroll: true });
  }

  return {
    list, paint, fade,
    setName(text) { name.textContent = text; },
    nameId: name.getAttribute("id"),
    indexOf: id => visible.findIndex(row => row.id === id),
    // The card a dialog was about, or its neighbour once it is gone.
    focusNear(id, index) {
      const row = rows.get(id);
      if (row && visible.includes(row)) row.main.focus({ preventScroll: true });
      else focusAt(Math.max(0, index));
    },
    // Scrolls to where reading starts: around the current session, or the top.
    settle() {
      const row = visible.find(({ card }) => card.start);
      list.scrollTop = row ? row.el.offsetTop - (list.clientHeight - row.el.offsetHeight) / 2 : 0;
      fade();
    },
    // Focuses the card to start from; false when there is none.
    enter() {
      const row = visible.find(({ card }) => card.start) ?? visible[0];
      row?.main.focus({ preventScroll: true });
      return Boolean(row);
    },
    openFirst() { if (visible.length) onOpen(visible[0].card); },
    // Handles one navigation key; false when the key means nothing here.
    move(key) {
      const count = visible.length;
      const index = visible.findIndex(row => row.el.contains(doc.activeElement));
      if (!count || !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return false;
      if (index < 0 && key.startsWith("Arrow")) return this.enter();
      const target = key === "ArrowDown" ? (index + 1) % count : key === "ArrowUp" ? (index + count - 1) % count
        : key === "Home" ? 0 : count - 1;
      visible[target].main.focus();
      return true;
    },
  };
}

module.exports = { createDrawerList };
