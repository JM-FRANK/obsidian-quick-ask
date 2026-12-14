const { createExplorationTray } = require("./selection-tray");

// The sidebar keeps its minimized explorations in a drawer (QA-065). A small
// round handle sits in the session header, left of the role; its look tells
// whether anything is inside. Clicking it slides the drawer out from under
// the header, centred on the handle, over the top of the conversation. The
// drawer holds the same cards as the note tray, docked instead of tucked.
//
// Nothing is measured or listened to while the drawer is closed: the handle
// only toggles classes, and the drawer is out of the document.

// How long an empty drawer stays out before it closes by itself.
const EMPTY_LINGER = 1200;
// Space, in px, kept between the drawer and the sidebar's edges.
const EDGE = 8;
// The drawer is always centred on the handle: its width is twice the
// handle's distance to the nearer sidebar edge, less the margins. It never
// grows past the note tray's width, which only matters if the handle ever
// sits far from both edges.
const MAX_WIDTH = 252;
// Keep in step with the closing animation in styles.css.
const CLOSE_DURATION = 160;

function createExplorationDrawer({ doc, ui, translate }) {
  const win = doc.defaultView;
  let controller = null;
  let sessionId = null;
  let items = [];
  let open = false;
  let emptyTimer = null;
  let closeTimer = null;
  let summary = "";

  const handle = doc.createElement("button");
  handle.type = "button";
  handle.className = "clickable-icon scholar-quick-ask-explore-handle";
  handle.setAttribute("aria-expanded", "false");
  ui.createEl(handle, "span", { cls: "scholar-quick-ask-explore-knob", attributes: { "aria-hidden": "true" } });
  handle.addEventListener("click", () => (open ? close() : show()));
  handle.addEventListener("animationend", () => handle.classList.remove("is-nudged"));

  const drawer = doc.createElement("div");
  drawer.className = "scholar-quick-ask-explore-drawer";
  const empty = ui.createEl(drawer, "div", { cls: "scholar-quick-ask-explore-drawer-empty", text: translate("explore.drawer.empty") });
  const tray = createExplorationTray({ doc, ui, translate, container: () => drawer });

  function onPointerDown(event) {
    if (!drawer.contains(event.target) && !handle.contains(event.target)) close();
  }

  function onKeyDown(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    const inside = drawer.contains(doc.activeElement);
    close();
    if (inside) handle.focus();
  }

  // Centre the drawer under the handle, inside the sidebar, below the header.
  function position() {
    if (!open || !controller) return;
    const box = controller.roots.container.getBoundingClientRect();
    const header = controller.roots.header.getBoundingClientRect();
    const knob = handle.getBoundingClientRect();
    const centre = knob.left + knob.width / 2 - box.left;
    const width = Math.max(0, Math.min(MAX_WIDTH, 2 * Math.min(centre - EDGE, box.width - centre - EDGE)));
    const left = centre - width / 2;
    drawer.style.setProperty("--drawer-width", `${width}px`);
    drawer.style.setProperty("--drawer-top", `${header.bottom - box.top}px`);
    drawer.style.setProperty("--drawer-left", `${left}px`);
    tray.position();
  }

  function clearEmptyTimer() {
    if (emptyTimer !== null) win.clearTimeout(emptyTimer);
    emptyTimer = null;
  }

  function show() {
    if (!controller) return;
    if (closeTimer !== null) { win.clearTimeout(closeTimer); closeTimer = null; }
    open = true;
    handle.classList.add("is-open");
    handle.setAttribute("aria-expanded", "true");
    drawer.classList.remove("is-closing");
    drawer.classList.toggle("is-empty", !items.length);
    controller.roots.container.appendChild(drawer);
    position();
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("keydown", onKeyDown, true);
    clearEmptyTimer();
    if (!items.length) emptyTimer = win.setTimeout(close, EMPTY_LINGER);
  }

  function close({ animate = true } = {}) {
    clearEmptyTimer();
    if (!open) return;
    open = false;
    handle.classList.remove("is-open");
    handle.setAttribute("aria-expanded", "false");
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    if (!animate) { drawer.remove(); return; }
    drawer.classList.add("is-closing");
    // The timer also covers reduced motion, where no animation ends.
    closeTimer = win.setTimeout(() => {
      closeTimer = null;
      drawer.classList.remove("is-closing");
      if (!open) drawer.remove();
    }, CLOSE_DURATION);
  }

  function refreshHandle() {
    const count = items.length;
    handle.classList.toggle("has-items", count > 0);
    handle.classList.toggle("is-unread", items.some(item => item.unread));
    handle.classList.toggle("is-running", items.some(item => item.running));
    const label = count ? translate("explore.drawer.count", { count }) : translate("explore.drawer.empty");
    if (label !== summary) {
      summary = label;
      handle.setAttribute("aria-label", label);
      ui.setTooltip(handle, label);
    }
  }

  // `owner` is the controller of the Quick Ask view showing `session`, or
  // null when no session is shown or exploration is off; `list` holds that
  // session's tray items.
  function render(owner, session, list) {
    if (!owner) {
      close({ animate: false });
      controller?.setHeaderAccessory(null);
      controller = null;
      sessionId = null;
      items = [];
      tray.render([]);
      return;
    }
    // A different view or session starts afresh, without a nudge.
    const fresh = owner !== controller || session !== sessionId;
    if (fresh) {
      close({ animate: false });
      if (owner !== controller) controller?.setHeaderAccessory(null);
      controller = owner;
      sessionId = session;
      items = [];
    }
    controller.setHeaderAccessory(handle);
    const before = items.length;
    // Restoring an exploration also puts the drawer away.
    items = list.map(item => ({ ...item, restore: () => { close(); item.restore(); } }));
    tray.render(items);
    refreshHandle();
    // Something was just put away: the handle gives a small nudge.
    if (!fresh && !open && items.length > before) {
      handle.classList.remove("is-nudged");
      void handle.offsetWidth; // restart a nudge that is still running
      handle.classList.add("is-nudged");
    }
    if (open) {
      drawer.classList.toggle("is-empty", !items.length);
      if (!items.length && before) close();
      else position();
    }
  }

  return {
    render,
    position,
    remove() {
      close({ animate: false });
      if (closeTimer !== null) win.clearTimeout(closeTimer);
      controller?.setHeaderAccessory(null);
      controller = null;
      tray.remove();
      empty.remove();
    },
    contains: node => handle.contains(node) || drawer.contains(node),
  };
}

module.exports = { createExplorationDrawer };
