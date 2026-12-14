const { labelWithHiddenText } = require("./hidden-label");

// The minimized-exploration tray of one window: a vertical stack of chips
// pinned to the lower-right corner of the current note. The caller decides
// which explorations are listed and what restoring or closing one does; the
// tray only draws the chips, follows the note and animates focus.
//
// With `container`, the tray is docked instead: it lives inside that element
// (the sidebar's exploration drawer), its cards are not tucked, and the
// container positions it.

// Space, in px, that opens on each side of a hovered or focused tray card.
const CHIP_EASE = 3;

function createExplorationTray({ doc, ui, translate, noteElement = () => null, container = null }) {
  const win = doc.defaultView;
  let tray = null;

  function removeTray() {
    if (!tray) return;
    tray.observer?.disconnect();
    if (tray.frame !== null) win.cancelAnimationFrame(tray.frame);
    tray.root.remove();
    tray = null;
  }

  function fadeTray() {
    const { root } = tray;
    root.classList.toggle("has-more-above", root.scrollTop > 1);
    root.classList.toggle("has-more-below", root.scrollHeight - root.clientHeight - root.scrollTop > 1);
  }

  // Follow the note's lower-right corner. Sidebar toggles and pane drags
  // resize the note without resizing the window, so the note itself is
  // observed and Obsidian's workspace "resize" event is handled as well.
  function positionTray() {
    if (!tray) return;
    if (container) { fadeTray(); return; }
    const bounds = noteElement()?.getBoundingClientRect();
    tray.root.hidden = !bounds?.width || !bounds.height;
    if (tray.root.hidden) return;
    tray.root.style.maxWidth = `${Math.max(160, bounds.width - 12)}px`;
    // Flush with the note's right edge, which clips the tucked cards.
    tray.root.style.right = `${Math.max(0, win.innerWidth - bounds.right)}px`;
    // Obsidian's status bar floats over the lower right of the rightmost
    // note; sit above it wherever the two would overlap.
    let bottom = win.innerHeight - bounds.bottom + 12;
    const bar = doc.querySelector(".status-bar")?.getBoundingClientRect();
    const left = bounds.right - tray.root.offsetWidth;
    if (bar?.height && bar.top < bounds.bottom && bar.left < bounds.right && bar.right > left) {
      bottom = Math.max(bottom, win.innerHeight - bar.top + 8);
    }
    tray.root.style.bottom = `${Math.max(12, bottom)}px`;
    fadeTray();
  }

  function schedulePositionTray() {
    if (tray && tray.frame === null) tray.frame = win.requestAnimationFrame(() => {
      if (!tray) return;
      tray.frame = null;
      positionTray();
    });
  }

  // Cards are flat, equal-width tabs tucked about a third past the note's
  // right edge, which clips them; the newest sits in front. Hovering or
  // focusing a card slides it fully out, brings it to the front and dims
  // the others; its neighbours open a little vertical space. All of this is
  // done with transforms, so the resting layout never changes.
  function applyFocus() {
    if (!tray) return;
    const { order } = tray;
    const key = tray.hovered ?? tray.focused;
    const focal = key !== null ? order.indexOf(key) : -1;
    order.forEach((chipKey, index) => {
      const chip = tray.chips.get(chipKey);
      const active = index === focal;
      chip.el.style.setProperty("--chip-shift", focal < 0 || active ? "0px" : `${index < focal ? -CHIP_EASE : CHIP_EASE}px`);
      chip.el.style.zIndex = String(active ? order.length + 1 : index + 1);
      chip.el.classList.toggle("is-focal", active);
      chip.el.classList.toggle("is-dimmed", focal >= 0 && !active);
    });
  }

  // Hover follows the pointer's height against the cards' resting layout.
  // A slid-out card no longer covers the pointer's x, and testing x would
  // make it trade hover with the tucked card behind it.
  function cardAtHeight(clientY) {
    const { root } = tray;
    const y = clientY - root.getBoundingClientRect().top - root.clientTop + root.scrollTop;
    let found = null;
    for (const key of tray.order) {
      const el = tray.chips.get(key).el;
      if (y >= el.offsetTop && y < el.offsetTop + el.offsetHeight) found = key;
    }
    return found;
  }

  function createChip(key) {
    const chip = { key, item: null, icon: null };
    chip.el = ui.createEl(tray.root, "div", { cls: "scholar-quick-ask-explore-chip is-entering" });
    chip.el.addEventListener("focusin", () => { tray.focused = key; applyFocus(); });
    chip.el.addEventListener("animationend", () => chip.el.classList.remove("is-entering"), { once: true });
    chip.main = ui.createEl(chip.el, "button", { cls: "scholar-quick-ask-explore-chip-main", attributes: { type: "button" } });
    chip.iconEl = ui.createEl(chip.main, "span", { cls: "scholar-quick-ask-explore-chip-icon", attributes: { "aria-hidden": "true" } });
    chip.title = ui.createEl(chip.main, "span", { cls: "scholar-quick-ask-explore-chip-title" });
    chip.main.addEventListener("click", () => chip.item?.restore());
    chip.close = ui.createEl(chip.el, "button", { cls: "clickable-icon scholar-quick-ask-explore-chip-close", attributes: { type: "button" } });
    ui.setIcon(chip.close, "x");
    ui.setTooltip(chip.close, translate("explore.close"));
    chip.close.addEventListener("click", () => chip.item?.close());
    return chip;
  }

  function updateChip(chip, item) {
    chip.item = item;
    chip.el.classList.toggle("is-running", item.running);
    chip.el.classList.toggle("is-unread", item.unread);
    const icon = item.running ? "loader" : item.unread ? "circle-dot" : "message-square";
    if (chip.icon !== icon) { ui.setIcon(chip.iconEl, icon); chip.icon = icon; }
    if (chip.title.textContent !== item.title) chip.title.textContent = item.title;
    const state = item.running ? translate("explore.state.running") : item.unread ? translate("explore.chip.unread") : null;
    const label = state ? `${item.title} · ${state}` : item.title;
    chip.main.setAttribute("aria-label", translate("explore.chip.restore", { title: label }));
    ui.setTooltip(chip.main, label);
    chip.close.setAttribute("aria-label", translate("explore.chip.close", { title: item.title }));
  }

  function leaveChip(chip) {
    chip.item = null;
    chip.el.inert = true;
    chip.el.classList.remove("is-entering");
    chip.el.classList.add("is-leaving");
    // The timer also covers reduced motion, where no animation ends.
    win.setTimeout(() => chip.el.remove(), 200);
  }

  // `items` are { key, title, running, unread, restore, close } in display
  // order; an empty list removes the tray. Chips are kept and updated in
  // place, so focus, hover and running animations survive status changes;
  // only added and removed chips animate.
  function render(items) {
    if (!items.length) {
      removeTray();
      return;
    }
    if (!tray) {
      const root = ui.createEl(container ? container() : doc.body, "div", { cls: `scholar-quick-ask-explore-tray${container ? " is-docked" : ""}`,
        attributes: { role: "toolbar", "aria-orientation": "vertical" } });
      // A toolbar aria-label would show as a tooltip between the cards. The
      // hidden name is never a chip, so chip ordering moves cards around it.
      labelWithHiddenText(ui, root, translate("explore.tray"));
      root.addEventListener("scroll", () => {
        // Focusing a control in a card's tucked part scrolls the tray
        // sideways to reveal it; the card slides out instead.
        if (root.scrollLeft) root.scrollLeft = 0;
        fadeTray();
      }, { passive: true });
      root.addEventListener("pointermove", event => {
        if (!tray) return;
        const key = cardAtHeight(event.clientY);
        if (key !== tray.hovered) { tray.hovered = key; applyFocus(); }
      });
      root.addEventListener("pointerleave", () => { if (tray) { tray.hovered = null; applyFocus(); } });
      root.addEventListener("focusout", event => {
        if (tray && !root.contains(event.relatedTarget)) { tray.focused = null; applyFocus(); }
      });
      tray = { root, chips: new Map(), order: [], hovered: null, focused: null, frame: null, observed: null,
        observer: container ? null : new win.ResizeObserver(() => schedulePositionTray()) };
    }
    const keys = new Set(items.map(item => item.key));
    for (const [key, chip] of tray.chips) if (!keys.has(key)) { tray.chips.delete(key); leaveChip(chip); }
    let added = false;
    const skipLeaving = node => {
      while (node?.classList.contains("is-leaving")) node = node.nextSibling;
      return node;
    };
    let cursor = skipLeaving(tray.root.firstChild);
    items.forEach(item => {
      let chip = tray.chips.get(item.key);
      if (!chip) { chip = createChip(item.key); tray.chips.set(item.key, chip); added = true; }
      updateChip(chip, item);
      if (chip.el === cursor) cursor = skipLeaving(cursor.nextSibling);
      else tray.root.insertBefore(chip.el, cursor);
    });
    tray.order = items.map(item => item.key);
    applyFocus();
    const view = container ? null : noteElement();
    if (view && tray.observed !== view) {
      if (tray.observed) tray.observer.unobserve(tray.observed);
      tray.observer.observe(view);
      tray.observed = view;
    }
    positionTray();
    // The newest chip sits at the bottom, nearest the note's corner.
    if (added) tray.root.scrollTop = tray.root.scrollHeight;
    fadeTray();
  }

  return {
    render,
    position: positionTray,
    remove: removeTray,
    contains: node => tray?.root.contains(node) === true,
  };
}

module.exports = { createExplorationTray };
