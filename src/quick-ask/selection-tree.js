const { sourceKey } = require("./selection-state");
const { labelWithHiddenText } = require("./hidden-label");
const { createTreeGestures, nodesInBox } = require("./selection-tree-gestures");
const { impliedAncestors } = require("./selection-note-export");

// The exploration tree view: every answer of one exploration drawn as a
// top-down node diagram. The layout is a pure function of the tree, so it is
// tested without a DOM; the view only places nodes and connectors.
//
// Nothing here recurses or rescans the tree per node: a follow-up chain
// thousands of answers deep (well within the byte limits) lays out in linear
// time without growing the call stack.

const NODE_WIDTH = 152;
const NODE_HEIGHT = 60;
const GAP_X = 12;
const GAP_Y = 28;
const PAD = 12;
const SVG = "http://www.w3.org/2000/svg";

// Leaves take consecutive slots in pre-order; a parent sits centered over its
// first and last child. `childrenOf(id)` returns child ids in display order.
// Nodes come back in pre-order, which is also the keyboard order.
function layoutExplorationTree(rootId, childrenOf) {
  const nodes = [];
  const kids = new Map();
  let depth = 0;
  const stack = [{ id: rootId, parentId: null, level: 0 }];
  while (stack.length) {
    const { id, parentId, level } = stack.pop();
    nodes.push({ id, parentId, depth: level, slot: 0 });
    depth = Math.max(depth, level + 1);
    const children = childrenOf(id);
    kids.set(id, children);
    for (let index = children.length - 1; index >= 0; index--) stack.push({ id: children[index], parentId: id, level: level + 1 });
  }
  let nextSlot = 0;
  const byId = new Map();
  for (const node of nodes) {
    byId.set(node.id, node);
    if (!kids.get(node.id).length) node.slot = nextSlot++;
  }
  // Children follow their parent in pre-order, so walking backwards places
  // every child before the parent that centers over it.
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index];
    const children = kids.get(node.id);
    if (children.length) node.slot = (byId.get(children[0]).slot + byId.get(children[children.length - 1]).slot) / 2;
  }
  return { nodes, slots: nextSlot, depth };
}

// Children follow the branch lists: grouped by the passage they quote, in the
// order each passage was first explored, so siblings on one passage sit
// together. One pass over the turns builds every child list.
function layoutHistory(history) {
  const groups = new Map();
  for (const turn of history.view().turns) {
    if (turn.parentId === null) continue;
    let byPassage = groups.get(turn.parentId);
    if (!byPassage) groups.set(turn.parentId, byPassage = new Map());
    const key = sourceKey(turn);
    if (!byPassage.has(key)) byPassage.set(key, []);
    byPassage.get(key).push(turn.id);
  }
  return layoutExplorationTree(0, id => [...(groups.get(id)?.values() ?? [])].flat());
}

function treeGeometry(layout) {
  const position = node => ({
    left: PAD + node.slot * (NODE_WIDTH + GAP_X),
    top: PAD + node.depth * (NODE_HEIGHT + GAP_Y),
  });
  return {
    position,
    width: PAD * 2 + layout.slots * NODE_WIDTH + Math.max(0, layout.slots - 1) * GAP_X,
    height: PAD * 2 + layout.depth * NODE_HEIGHT + Math.max(0, layout.depth - 1) * GAP_Y,
  };
}

// The three stacked carets of the tree toggle, drawn like a Lucide icon so
// Obsidian's icon sizing applies; Lucide has no matching glyph.
function treeIcon(parent) {
  const doc = parent.ownerDocument;
  const svg = doc.createElementNS(SVG, "svg");
  for (const [key, value] of Object.entries({
    viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2",
    "stroke-linecap": "round", "stroke-linejoin": "round", class: "svg-icon scholar-quick-ask-exploration-tree-icon",
    "aria-hidden": "true",
  })) svg.setAttribute(key, value);
  for (const d of ["m9 7 3-3 3 3", "m7.5 13.5 4.5-4.5 4.5 4.5", "m6 20 6-6 6 6"]) {
    const path = doc.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  parent.appendChild(svg);
  return svg;
}

// The line under the tree: the gestures while nothing is selected, then the
// count, and once ancestors are implied, what their lighter style means.
function treeHint(translate, { selected, implied, mac }) {
  if (!selected) return translate(mac ? "explore.tree.hintMac" : "explore.tree.hint");
  return implied
    ? translate("explore.tree.selectedImplied", { count: selected, implied })
    : translate("explore.tree.selected", { count: selected });
}

// `describe(turn)` gives { title, detail, state } for a node: the full text
// shown (clamped by CSS), an optional quoted passage under it, and
// running/stopped/failed or null. The tooltip carries the same full text.
//
// Nodes can be selected for export (see selection-tree-gestures.js): a plain
// click opens a node, Ctrl/Cmd-click toggles it, Shift-click selects the run
// of nodes between it and the last one picked in pre-order, and Space
// toggles the focused node. The popup's Esc clears the selection first. A plain click on a lighter
// implied ancestor selects it instead of opening it.
function createExplorationTreeView({ parent, ui, translate, onOpen, selectedIds = [], anchor = null, onSelectionChange = () => {} }) {
  const doc = parent.ownerDocument;
  const mac = /Mac|iPhone|iPad/.test(doc.defaultView?.navigator?.platform ?? "");
  const pane = ui.createEl(parent, "div", { cls: "scholar-quick-ask-exploration-tree",
    attributes: { role: "group", tabindex: "-1" } });
  // The pane is cleared on every rebuild, so its name lives beside it.
  labelWithHiddenText(ui, pane, translate("explore.tree"), parent);
  pane.hidden = true;
  // A sibling of the pane, so it stays put while the tree scrolls; CSS hides
  // it together with the pane.
  const hint = ui.createEl(parent, "div", { cls: "scholar-quick-ask-exploration-tree-hint", attributes: { "aria-live": "polite" } });
  let size = 0;
  let canvas = null;
  let elements = new Map();
  let history = null;
  let selected = new Set(selectedIds);
  let implied = new Set();
  let current = null;
  // The selection a marquee started from: it adds to this, or replaces it.
  let marqueeBase = null;

  const gestures = createTreeGestures({ pane, ui,
    onMarquee(box, add) {
      if (!canvas) return;
      marqueeBase ??= add ? new Set(selected) : new Set();
      const nodes = [...elements].map(([id, item]) => [id, item.left, item.top]);
      const hits = nodesInBox(nodes, { left: canvas.offsetLeft, top: canvas.offsetTop }, box, NODE_WIDTH, NODE_HEIGHT);
      setSelection([...marqueeBase, ...hits]);
      if (hits.length) anchor = hits.at(-1);
    },
    onMarqueeEnd() { marqueeBase = null; },
    onClear() { setSelection([]); },
  });

  function setSelection(ids) {
    const next = new Set(ids.filter(id => elements.has(id)));
    if (next.size === selected.size && [...next].every(id => selected.has(id))) return;
    selected = next;
    if (anchor !== null && !selected.has(anchor)) anchor = null;
    paintSelection();
    onSelectionChange([...selected]);
  }

  function paintSelection() {
    // Unselected ancestors of the selection are exported question-only.
    implied = history ? impliedAncestors(history.view().turns, selected) : new Set();
    for (const [id, item] of elements) {
      const mark = selected.has(id) ? "selected" : implied.has(id) ? "implied" : null;
      if (item.selection === mark) continue;
      item.el.classList.toggle("is-selected", mark === "selected");
      item.el.classList.toggle("is-implied", mark === "implied");
      item.el.setAttribute("aria-pressed", String(mark === "selected"));
      item.selection = mark;
    }
    hint.textContent = treeHint(translate, { selected: selected.size, implied: implied.size, mac });
  }

  function pick(id, event) {
    if (event.shiftKey) {
      const order = [...elements.keys()];
      const from = order.indexOf(anchor ?? current ?? id);
      const to = order.indexOf(id);
      const range = order.slice(Math.min(from, to), Math.max(from, to) + 1);
      setSelection(event.ctrlKey || event.metaKey ? [...selected, ...range] : range);
      return;
    }
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelection([...next]);
    if (selected.has(id)) anchor = id;
  }

  function build(layout) {
    gestures.cancel();
    marqueeBase = null;
    const geometry = treeGeometry(layout);
    ui.clear(pane);
    elements = new Map();
    canvas = ui.createEl(pane, "div", { cls: "scholar-quick-ask-exploration-tree-canvas" });
    canvas.style.width = `${geometry.width}px`;
    canvas.style.height = `${geometry.height}px`;
    const svg = doc.createElementNS(SVG, "svg");
    svg.setAttribute("class", "scholar-quick-ask-exploration-tree-edges");
    svg.setAttribute("width", String(geometry.width));
    svg.setAttribute("height", String(geometry.height));
    svg.setAttribute("aria-hidden", "true");
    canvas.appendChild(svg);
    const places = new Map(layout.nodes.map(node => [node.id, geometry.position(node)]));
    for (const node of layout.nodes) {
      const { left, top } = places.get(node.id);
      let edge = null;
      if (node.parentId !== null) {
        const from = places.get(node.parentId);
        const x1 = from.left + NODE_WIDTH / 2;
        const y1 = from.top + NODE_HEIGHT;
        const x2 = left + NODE_WIDTH / 2;
        const mid = (y1 + top) / 2;
        edge = doc.createElementNS(SVG, "path");
        edge.setAttribute("d", `M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${top}`);
        svg.appendChild(edge);
      }
      const el = ui.createEl(canvas, "button", { cls: "scholar-quick-ask-exploration-tree-node", attributes: { type: "button" } });
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.width = `${NODE_WIDTH}px`;
      el.style.height = `${NODE_HEIGHT}px`;
      const title = ui.createEl(el, "span", { cls: "scholar-quick-ask-exploration-tree-title" });
      const detail = ui.createEl(el, "span", { cls: "scholar-quick-ask-exploration-tree-detail" });
      const state = ui.createEl(el, "span", { cls: "scholar-quick-ask-exploration-tree-state", attributes: { "aria-hidden": "true" } });
      el.addEventListener("click", event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) pick(node.id, event);
        else if (implied.has(node.id)) pick(node.id, {});
        else onOpen(node.id);
      });
      el.addEventListener("keydown", event => {
        if (event.key !== " ") return;
        // Space would click the button and open the answer.
        event.preventDefault();
        if (!event.repeat) pick(node.id, event);
      });
      el.addEventListener("keyup", event => { if (event.key === " ") event.preventDefault(); });
      elements.set(node.id, { el, edge, title, detail, state, left, top, turn: history.get(node.id), shown: {}, selection: undefined });
    }
    paintSelection();
  }

  // Touches only what changed since the last update, so a status change in a
  // large tree costs one comparison per node rather than DOM writes.
  function update(activeId, describe) {
    const path = new Set(history.ancestors(activeId).map(turn => turn.id));
    for (const [id, item] of elements) {
      const { title, detail = null, state } = describe(item.turn);
      const mark = id === activeId ? "current" : path.has(id) ? "path" : null;
      const shown = item.shown;
      if (shown.mark !== mark) {
        item.el.classList.toggle("is-current", mark === "current");
        item.el.classList.toggle("is-path", mark === "path");
        if (mark === "current") item.el.setAttribute("aria-current", "true");
        else item.el.removeAttribute("aria-current");
        item.edge?.classList.toggle("is-path", mark !== null);
        shown.mark = mark;
      }
      // The label is compared already translated, so a language change
      // rewrites every node even when no answer changed state.
      const stateText = state ? translate(`explore.state.${state}`) : null;
      const label = [title, detail, stateText].filter(Boolean).join(" · ");
      if (shown.label === label && shown.state === state) continue;
      for (const name of ["running", "stopped", "failed"]) item.el.classList.toggle(`is-${name}`, state === name);
      item.title.textContent = title;
      item.detail.textContent = detail ?? "";
      item.detail.hidden = !detail;
      item.state.hidden = !state;
      item.el.setAttribute("aria-label", label);
      ui.setTooltip(item.el, label);
      Object.assign(shown, { label, state });
    }
  }

  return {
    root: pane,
    get anchor() { return anchor; },
    // Pre-order ids of the selected nodes; empty means none are selected.
    selectedIds: () => elements.size ? [...elements.keys()].filter(id => selected.has(id)) : [...selected],
    clearSelection: () => setSelection([]),
    // Turns are only ever appended, never moved or removed, so the shape
    // changes exactly when the count does. Rebuilding only then keeps focus
    // and hover on the node the reader is on through status updates, and the
    // selection survives a new turn.
    render(nextHistory, activeId, describe) {
      history = nextHistory;
      current = activeId;
      if (history.size() !== size) {
        const focused = [...elements].find(([, item]) => item.el === doc.activeElement)?.[0];
        build(layoutHistory(history));
        size = history.size();
        if (focused !== undefined) elements.get(focused)?.el.focus({ preventScroll: true });
      }
      update(activeId, describe);
    },
    // Bring the current node into view, centered where the tree is larger
    // than the pane, and optionally give it focus.
    reveal(activeId, { focus = false } = {}) {
      const item = elements.get(activeId);
      if (!item || !canvas) return;
      const x = canvas.offsetLeft + item.el.offsetLeft + NODE_WIDTH / 2;
      const y = canvas.offsetTop + item.el.offsetTop + NODE_HEIGHT / 2;
      pane.scrollLeft = x - pane.clientWidth / 2;
      pane.scrollTop = y - pane.clientHeight / 2;
      if (focus) item.el.focus({ preventScroll: true });
    },
    dispose() {
      gestures.cancel();
      ui.clear(pane);
      elements = new Map();
      selected = new Set();
      implied = new Set();
      anchor = null;
      canvas = null;
      history = null;
      size = 0;
    },
  };
}

module.exports = { layoutExplorationTree, layoutHistory, treeGeometry, treeIcon, treeHint, createExplorationTreeView, NODE_WIDTH, NODE_HEIGHT };
