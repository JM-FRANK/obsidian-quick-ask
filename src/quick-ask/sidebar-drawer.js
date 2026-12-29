const { createDrawerList } = require("./drawer-list");
const { dayLabels } = require("./answer-time");
const { isCompositionEvent } = require("./file-picker");

// The sidebar's one drawer. It slides out from under the session header, over
// the conversation, and has two compartments side by side: sessions on the
// left and explorations on the right, as their triggers sit in the header. The
// session title opens the first; the round handle left of the role opens the
// second and shows by its look whether anything is inside. While the drawer is
// open, the other trigger slides the contents across; the drawer itself and
// its search box stay put.
//
// A closed drawer is out of the document, has no listeners outside its own
// elements and measures nothing: the handle only toggles classes.

// Keep in step with the closing animation in styles.css.
const CLOSE_DURATION = 160;
// Both compartments get the search box once either holds more cards than this.
const SEARCH_ABOVE = 10;
// The most of the view's height the drawer takes.
const SHARE = 0.64;

function createSidebarDrawer({ doc, ui, translate, language, now, explorations }) {
  const win = doc.defaultView;
  let controller = null;
  let open = false;
  let shown = "sessions";
  let query = "";
  let holds = 0;
  let closeTimer = null;
  let hideMenu = null;
  let unsubscribe = null;
  let summary = "";

  const handle = doc.createElement("button");
  handle.type = "button";
  handle.className = "clickable-icon scholar-quick-ask-explore-handle";
  handle.setAttribute("aria-haspopup", "dialog");
  handle.setAttribute("aria-expanded", "false");
  ui.createEl(handle, "span", { cls: "scholar-quick-ask-explore-knob", attributes: { "aria-hidden": "true" } });
  handle.addEventListener("click", () => toggle("explorations"));
  handle.addEventListener("animationend", () => handle.classList.remove("is-nudged"));

  // Marks the trigger whose compartment shows, on the header's lower edge.
  const line = doc.createElement("span");
  line.className = "scholar-quick-ask-drawer-line";
  line.setAttribute("aria-hidden", "true");

  const panel = doc.createElement("div");
  panel.className = "scholar-quick-ask-drawer";
  panel.setAttribute("role", "dialog");
  panel.tabIndex = -1;
  const searchRow = ui.createEl(panel, "div", { cls: "scholar-quick-ask-drawer-search" });
  ui.setIcon(ui.createEl(searchRow, "span", { cls: "scholar-quick-ask-drawer-search-icon", attributes: { "aria-hidden": "true" } }), "search");
  const input = ui.createEl(searchRow, "input", { attributes: { type: "text", spellcheck: "false" } });
  const viewport = ui.createEl(panel, "div", { cls: "scholar-quick-ask-drawer-viewport" });
  const track = ui.createEl(viewport, "div", { cls: "scholar-quick-ask-drawer-track" });
  const lists = {
    sessions: createDrawerList({ doc, ui, parent: track, kind: "sessions", onMenu: sessionMenu,
      onOpen(card) {
        if (busy()) return;
        close();
        void controller.selectSession(card.id);
      } }),
    explorations: createDrawerList({ doc, ui, parent: track, kind: "explorations", onMenu: explorationMenu,
      onOpen(card) {
        close();
        void explorations.open(card.id);
      } }),
  };
  const kinds = Object.keys(lists);
  const trigger = kind => (kind === "sessions" ? controller.roots.title : handle);
  const busy = () => controller.navigation().kind === "busy";

  input.addEventListener("input", () => search(input.value));
  panel.addEventListener("keydown", onPanelKey);

  function sessionCards(label) {
    return controller.sessionCards().map(({ id, title, lastActivity, running, unread }) => {
      const current = id === controller.activeSessionId;
      return {
        id, title, current, start: current, running, unread: unread && !current,
        icon: running ? "loader" : current ? "check" : unread ? "circle-dot" : "messages-square",
        state: stateText({ running, unread: unread && !current }),
        time: Number.isFinite(Date.parse(lastActivity)) ? label(new Date(lastActivity)) : "",
        tooltip: title, search: title, manage: translate("drawer.manage", { title }),
      };
    });
  }

  function explorationCard(item, label) {
    const { id, title, path, sessionId, missing, running, unread } = item;
    const name = sessionId ? item.sourceName : path.replace(/\.md$/i, "");
    const source = missing ? translate(sessionId ? "drawer.missingSession" : "drawer.missingNote")
      : sessionId ? translate("drawer.fromSession", { name }) : item.sourceName;
    return {
      // On screen now, marked like the current session.
      id, title, current: item.open, running, unread, missing, source,
      icon: running ? "loader" : unread ? "circle-dot" : missing ? "file-x" : sessionId ? "quote" : "file-text",
      state: stateText(item), time: label(new Date(item.lastUsed)),
      // The card of a lost source no longer says which one it was.
      hidesText: missing,
      tooltip: `${title}\n${missing ? translate(sessionId ? "explore.source.goneSession" : "explore.source.goneNote", { name }) : sessionId ? source : name}`,
      search: `${title}\n${name}`, manage: translate("drawer.manage", { title }),
    };
  }

  function stateText({ running, unread }) {
    return running ? translate("explore.state.running") : unread ? translate("explore.chip.unread") : "";
  }

  function paint() {
    const label = dayLabels(new Date(now()), language(), translate);
    const sessions = sessionCards(label);
    const own = [], others = [];
    for (const item of explorations.list()) (item.currentSession ? own : others).push(explorationCard(item, label));
    if (Math.max(sessions.length, own.length + others.length) > SEARCH_ABOVE) searchRow.hidden = false;
    const none = key => translate(query ? "drawer.noMatch" : key);
    lists.sessions.paint([{ cards: sessions }], { query, emptyText: none("sidebar.noSession") });
    lists.explorations.paint([
      { key: "own", label: translate("drawer.thisSession"), cards: own },
      { key: "others", label: translate(own.length ? "drawer.otherExplorations" : "drawer.allExplorations"), cards: others },
    ], { query, emptyText: none("explore.drawer.empty") });
  }

  function search(text) {
    query = text.trim().toLocaleLowerCase();
    // Fewer matches must not pull the drawer's lower edge up under the pointer.
    viewport.style.height = query ? viewport.style.height || `${viewport.offsetHeight}px` : "";
    paint();
    for (const kind of kinds) lists[kind].list.scrollTop = 0;
    fade();
  }

  // Shows which compartment is out. Without `animate`, everything jumps there.
  function mark(animate) {
    panel.classList.toggle("is-still", !animate);
    line.classList.toggle("is-still", !animate);
    panel.classList.toggle("is-explorations", shown === "explorations");
    panel.setAttribute("aria-labelledby", lists[shown].nameId);
    input.setAttribute("placeholder", translate(shown === "sessions" ? "drawer.searchSessions" : "drawer.searchExplorations"));
    for (const kind of kinds) lists[kind].list.inert = kind !== shown;
    markTriggers();
    placeLine();
  }

  function placeLine() {
    const { offsetLeft, offsetWidth } = trigger(shown);
    line.style.left = `${offsetLeft}px`;
    line.style.width = `${offsetWidth}px`;
  }

  function markTriggers() {
    for (const kind of kinds) {
      const active = open && kind === shown;
      trigger(kind).classList.toggle("is-open", active);
      trigger(kind).setAttribute("aria-expanded", String(active));
    }
  }

  function position() {
    if (!open) return;
    panel.style.setProperty("--drawer-height", `${Math.round(controller.roots.container.clientHeight * SHARE)}px`);
    mark(false);
    fade();
  }

  function fade() {
    for (const kind of kinds) lists[kind].fade();
  }

  function enter() {
    if (!lists[shown].enter()) panel.focus({ preventScroll: true });
  }

  function show(kind) {
    finishClosing();
    open = true;
    shown = kind;
    query = input.value = "";
    viewport.style.height = "";
    searchRow.hidden = true;
    lists.sessions.setName(translate("drawer.sessions"));
    lists.explorations.setName(translate("drawer.explorations"));
    paint();
    controller.roots.header.appendChild(panel);
    controller.roots.header.appendChild(line);
    position();
    for (const each of kinds) lists[each].settle();
    enter();
    doc.addEventListener("pointerdown", onLeave, true);
    doc.addEventListener("focusin", onLeave);
    doc.addEventListener("keydown", onEscape, true);
    unsubscribe = explorations.subscribe(refresh);
  }

  function switchTo(kind) {
    shown = kind;
    mark(true);
    // A search goes on in the other compartment.
    if (doc.activeElement !== input) enter();
  }

  function toggle(kind) {
    if (!open) show(kind);
    else if (kind === shown) close();
    else switchTo(kind);
  }

  function finishClosing() {
    if (closeTimer !== null) win.clearTimeout(closeTimer);
    closeTimer = null;
    panel.classList.remove("is-closing");
    line.classList.remove("is-closing");
    panel.inert = false;
    panel.remove();
    line.remove();
  }

  function close({ animate = true } = {}) {
    if (open) {
      open = false;
      markTriggers();
      doc.removeEventListener("pointerdown", onLeave, true);
      doc.removeEventListener("focusin", onLeave);
      doc.removeEventListener("keydown", onEscape, true);
      unsubscribe();
      hideMenu?.();
      hideMenu = null;
      panel.inert = true;
      panel.classList.add("is-closing");
      line.classList.add("is-closing");
      // The timer also covers reduced motion, where no animation ends.
      closeTimer = win.setTimeout(finishClosing, CLOSE_DURATION);
    }
    if (!animate) finishClosing();
  }

  // While a menu or dialog that belongs to a card is up, its clicks and keys
  // are not the drawer's. The key that dismisses it may reach the drawer after
  // it is gone, so the hold ends a moment later.
  function hold() {
    let held = true;
    holds += 1;
    return () => {
      if (!held) return;
      held = false;
      win.setTimeout(() => { holds -= 1; }, 0);
    };
  }

  function onLeave(event) {
    if (!holds && !contains(event.target)) close();
  }

  function onEscape(event) {
    if (event.key !== "Escape" || holds || isCompositionEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (query) {
      input.value = "";
      search("");
      input.focus();
      return;
    }
    close();
    trigger(shown).focus({ preventScroll: true });
  }

  function onPanelKey(event) {
    if (holds || isCompositionEvent(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    const { key } = event;
    const list = lists[shown];
    if (event.target === input) {
      if (key === "Enter" && query) list.openFirst();
      else if (key !== "ArrowDown" || !list.move("Home")) return;
    } else if (key === "ArrowLeft" || key === "ArrowRight") {
      const kind = key === "ArrowLeft" ? "sessions" : "explorations";
      if (kind === shown) return;
      switchTo(kind);
    } else if (!list.move(key)) return;
    event.preventDefault();
  }

  function showMenu(card, anchor, entries) {
    const release = hold();
    hideMenu = ui.actionMenu(anchor, card.title, entries, () => {
      release();
      if (open && !panel.contains(doc.activeElement)) anchor.focus({ preventScroll: true });
    });
  }

  // A dialog, or the card's own removal, can take the focus with it.
  async function manage(kind, { id }, action) {
    const index = lists[kind].indexOf(id);
    await action(id);
    if (open && kind === shown && !panel.contains(doc.activeElement)) lists[kind].focusNear(id, index);
  }

  function sessionMenu(card, anchor) {
    const disabled = busy();
    showMenu(card, anchor, [
      { label: translate("sidebar.renameSession"), icon: "pencil", disabled: disabled || (card.current && controller.composerLocked),
        run: () => manage("sessions", card, id => controller.renameSession(id)) },
      { label: translate("sidebar.deleteSession"), icon: "trash", warning: true, disabled,
        run: () => manage("sessions", card, id => controller.deleteSession(id)) },
    ]);
  }

  function explorationMenu(card, anchor) {
    showMenu(card, anchor, [
      { label: translate("drawer.deleteExploration"), icon: "trash", warning: true,
        run: () => manage("explorations", card, id => explorations.delete(id)) },
    ]);
  }

  function refresh() {
    if (!open) return;
    paint();
    fade();
    placeLine();
  }

  // Solid when any exploration exists; the accent and the running arc speak
  // only for the shown session.
  function refreshHandle({ count, unread, running }) {
    handle.classList.toggle("has-items", count > 0);
    handle.classList.toggle("is-unread", unread);
    handle.classList.toggle("is-running", running);
    const label = [count ? translate("explore.drawer.count", { count }) : translate("explore.drawer.empty"),
      stateText({ running, unread })].filter(Boolean).join(" · ");
    if (label !== summary) {
      summary = label;
      handle.setAttribute("aria-label", label);
      ui.setTooltip(handle, label);
    }
  }

  function contains(node) {
    return panel.contains(node) || handle.contains(node) || controller?.roots.title?.contains(node) === true;
  }

  const drawer = {
    handle, toggle, close, refresh, position, hold, contains,
    // `owner` is the controller of the Quick Ask view on screen in this window,
    // or null; `state` sums up the explorations for the handle.
    render(owner, state) {
      if (owner !== controller) {
        close({ animate: false });
        // The view may already have moved to another window's drawer.
        if (controller?.drawer === drawer) controller.setDrawer(null);
        controller = owner;
        controller?.setDrawer(drawer);
      }
      if (controller) refreshHandle(state);
    },
    // An exploration was just put away here: the handle dips.
    nudge() {
      if (!open && controller) handle.classList.add("is-nudged");
    },
    remove() { drawer.render(null); },
  };
  return drawer;
}

module.exports = { createSidebarDrawer };
