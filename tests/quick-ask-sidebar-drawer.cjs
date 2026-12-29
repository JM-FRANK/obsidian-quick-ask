// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDocument } = require("./dom-shim.cjs");
const { t } = require("../src/quick-ask/i18n");
const { createSidebarDrawer } = require("../src/quick-ask/sidebar-drawer");
const { dayLabels } = require("../src/quick-ask/answer-time");

const NOW = new Date(2026, 11, 28, 18, 0).getTime();
const HOUR = 3600e3;

function find(root, name) {
  return [root, ...(root.children ?? []).flatMap(child => find(child, name))]
    .filter(element => element.classList?.contains("scholar-quick-ask-" + name));
}
const click = element => element.dispatchEvent({ type: "click" });

// The shim's moves neither detach a node first nor link siblings.
function createWindow() {
  const doc = createDocument(), timers = new Set();
  doc.body.ownerDocument = doc;
  const create = doc.createElement;
  doc.createElement = tag => {
    const element = create(tag);
    const { appendChild, insertBefore } = element;
    element.appendChild = child => { child.remove(); return appendChild(child); };
    element.insertBefore = (child, before) => {
      child.remove();
      return before ? insertBefore(child, before) : appendChild(child);
    };
    Object.defineProperty(element, "nextSibling", { get() {
      const siblings = this.parentNode?.children;
      return siblings?.[siblings.indexOf(this) + 1] ?? null;
    } });
    return element;
  };
  doc.listeners = [];
  doc.addEventListener = (type, listener) => doc.listeners.push([type, listener]);
  doc.removeEventListener = (type, listener) => {
    doc.listeners = doc.listeners.filter(entry => entry[0] !== type || entry[1] !== listener);
  };
  doc.fire = event => { for (const [type, listener] of [...doc.listeners]) if (type === event.type) listener(event); };
  doc.defaultView = {
    setTimeout(callback, delay) { const timer = { callback, delay }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer),
  };
  doc.elapse = () => { for (const timer of [...timers]) { timers.delete(timer); timer.callback(); } };
  return doc;
}

function open({ sessions = 3, explorations = 3, language = "en" } = {}) {
  const doc = createWindow(), calls = [], tooltips = new Map(), menus = [], subscribers = new Set();
  const ui = {
    createEl(parent, tag, options = {}) {
      const element = parent.createEl(tag, options);
      for (const [name, value] of Object.entries(options.attributes ?? {})) element.setAttribute(name, value);
      return element;
    },
    setIcon(element, icon) { element.icon = icon; },
    setTooltip: (element, text) => tooltips.set(element, text),
    actionMenu(anchor, title, entries, onHide) {
      const menu = { anchor, title, entries, open: true,
        hide() { if (menu.open) { menu.open = false; onHide(); } },
        choose(index) { menu.hide(); return entries[index].run(); } };
      menus.push(menu);
      return menu.hide;
    },
  };
  const data = {
    sessions: Array.from({ length: sessions }, (_, i) => ({ id: "s" + i, title: "Session " + i, running: false, unread: false,
      lastActivity: new Date(NOW - i * 20 * HOUR).toISOString() })),
    explorations: Array.from({ length: explorations }, (_, i) => ({ id: "x" + i, title: "Passage " + i, path: `Notes/Note ${i}.md`,
      sessionId: undefined, sourceName: "Note " + i, missing: false, currentSession: false, lastUsed: NOW - i * HOUR,
      unread: false, running: false, open: false })),
  };
  const container = doc.body.createDiv(), header = container.createDiv();
  const title = header.createEl("button");
  const controller = {
    roots: { container, header, title }, activeSessionId: sessions ? "s1" : null, busy: false, drawer: null,
    setDrawer(drawer) {
      this.drawer?.handle.remove();
      this.drawer = drawer;
      if (drawer) header.appendChild(drawer.handle);
    },
    navigation() { return { kind: this.busy ? "busy" : "session" }; },
    sessionCards: () => data.sessions.map(session => ({ ...session })),
    async selectSession(id) { calls.push(["select", id]); },
    async renameSession(id) { calls.push(["rename", id]); },
    async deleteSession(id) {
      calls.push(["deleteSession", id]);
      data.sessions = data.sessions.filter(session => session.id !== id);
      drawer.refresh();
    },
  };
  const drawer = createSidebarDrawer({ doc, ui, translate: (key, values) => t(language, key, values), language: () => language, now: () => NOW,
    explorations: {
      list: () => data.explorations.map(item => ({ ...item })),
      subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
      async open(id) { calls.push(["open", id]); },
      async delete(id) {
        calls.push(["delete", id]);
        data.explorations = data.explorations.filter(item => item.id !== id);
        for (const listener of subscribers) listener();
      },
    } });
  const state = { count: explorations, unread: false, running: false };
  drawer.render(controller, state);
  title.addEventListener("click", () => drawer.toggle("sessions"));
  const app = {
    doc, drawer, controller, data, calls, tooltips, menus, subscribers, title, handle: drawer.handle, state,
    get panel() { return find(doc, "drawer")[0]; },
    get input() { return find(app.panel, "drawer-search")[0].children.find(child => child.tagName === "INPUT"); },
    list: kind => find(app.panel, "drawer-list").find(element => element.classList.contains("is-" + kind)),
    cards: kind => find(app.list(kind), "drawer-card").filter(card => !card.classList.contains("is-leaving")),
    titles: kind => app.cards(kind).map(card => find(card, "drawer-card-title")[0].textContent),
    main: (kind, index) => find(app.cards(kind)[index], "drawer-card-main")[0],
    more: (kind, index) => find(app.cards(kind)[index], "drawer-card-more")[0],
    search(text) { app.input.value = text; app.input.dispatchEvent({ type: "input" }); },
    // As the browser does: the document's capture listeners, then the drawer's own.
    key(key, options = {}) {
      const event = { type: "keydown", key, target: doc.activeElement, prevented: false, stopped: false,
        preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...options };
      const { panel } = app;
      doc.fire(event);
      if (!event.stopped && panel?.contains(event.target)) panel.dispatchEvent(event);
      return event;
    },
    get focused() { return doc.activeElement; },
  };
  return app;
}

test("either trigger opens its compartment, the other one changes over, and the last choice stands", () => {
  const app = open();
  const shown = () => [app.title, app.handle].map(element => element.getAttribute("aria-expanded"));
  assert.equal(app.panel, undefined);
  click(app.title);
  const { panel } = app;
  assert.deepEqual(shown(), ["true", "false"]);
  assert.deepEqual([app.list("sessions").inert, app.list("explorations").inert], [false, true]);
  const name = () => find(panel, "sr-only").find(element => element.getAttribute("id") === panel.getAttribute("aria-labelledby")).textContent;
  assert.equal(name(), "Sessions");
  for (const trigger of [app.handle, app.title, app.handle, app.title, app.handle]) click(trigger);
  assert.equal(app.panel, panel);
  assert.deepEqual(shown(), ["false", "true"]);
  assert.deepEqual([app.list("sessions").inert, app.list("explorations").inert], [true, false]);
  assert.equal(name(), "Selection explorations");
  assert.equal(app.focused, app.main("explorations", 0));
  click(app.handle);
  assert.deepEqual(shown(), ["false", "false"]);
  app.doc.elapse();
  assert.equal(app.panel, undefined);
  click(app.handle);
  assert.deepEqual(shown(), ["false", "true"]);
});

test("a closed drawer has no listeners, subscription or place in the document", () => {
  const app = open();
  const idle = () => app.doc.listeners.length === 0 && app.subscribers.size === 0 && !app.panel && !find(app.doc, "drawer-line").length;
  const watched = [app.controller.roots.container, app.title, app.handle];
  for (const element of watched) {
    for (const property of ["clientHeight", "offsetWidth", "offsetLeft"]) {
      Object.defineProperty(element, property, { configurable: true, get: () => assert.fail("layout read while closed") });
    }
  }
  app.drawer.render(app.controller, { count: 4, unread: true, running: true });
  app.drawer.refresh();
  app.drawer.position();
  app.drawer.nudge();
  assert.ok(idle());
  for (const element of watched) for (const property of ["clientHeight", "offsetWidth", "offsetLeft"]) delete element[property];
  // By its trigger, a click outside, focus elsewhere, a card, the view closing, and unload.
  const closing = [() => click(app.title), () => app.doc.fire({ type: "pointerdown", target: app.controller.roots.container }),
    () => app.doc.fire({ type: "focusin", target: app.doc.body }), () => click(app.main("sessions", 0)),
    () => app.drawer.close({ animate: false }), () => app.drawer.remove()];
  for (const close of closing) {
    click(app.title);
    assert.equal(app.doc.listeners.length, 3);
    assert.equal(app.subscribers.size, 1);
    close();
    assert.equal(app.doc.listeners.length + app.subscribers.size, 0);
    app.doc.elapse();
    assert.ok(idle());
  }
  assert.equal(app.controller.drawer, null);
});

test("session cards keep the marks and order of the index and have times; the current one is where reading starts", () => {
  const app = open({ sessions: 6 });
  Object.assign(app.data.sessions[1], { unread: true });
  Object.assign(app.data.sessions[2], { running: true });
  Object.assign(app.data.sessions[3], { unread: true });
  click(app.title);
  assert.deepEqual(app.titles("sessions"), app.data.sessions.map(session => session.title));
  assert.deepEqual(app.cards("sessions").map(card => find(card, "drawer-card-icon")[0].icon),
    ["messages-square", "check", "loader", "circle-dot", "messages-square", "messages-square"]);
  assert.deepEqual(app.cards("sessions").map(card => find(card, "sr-only")[0].textContent), ["", "", "Answering", "New answer", "", ""]);
  assert.equal(app.main("sessions", 1).getAttribute("aria-current"), "true");
  assert.equal(app.focused, app.main("sessions", 1));
  assert.deepEqual(app.cards("sessions").map(card => find(card, "drawer-card-time")[0].textContent),
    ["18:00", "Yesterday 22:00", "Yesterday 02:00", "Dec 26", "Dec 25", "Dec 24"]);
  const label = dayLabels(new Date(NOW), "zh-CN", (key, values) => t("zh-CN", key, values));
  assert.deepEqual([label(new Date(NOW - 20 * HOUR)), label(new Date(2025, 0, 2))], ["昨天 22:00", "2025年1月2日"]);
});

test("explorations list the shown session's first, and say where each comes from", () => {
  const app = open({ explorations: 4, language: "zh-CN" });
  const [first, own, gone, lost] = app.data.explorations;
  Object.assign(own, { path: null, sessionId: "s1", sourceName: "Session 1", currentSession: true });
  Object.assign(gone, { missing: true });
  Object.assign(lost, { path: null, sessionId: "deleted", sourceName: "新会话", missing: true });
  Object.assign(first, { open: true });
  click(app.handle);
  assert.deepEqual(find(app.panel, "drawer-heading").map(element => element.textContent), ["这个会话", "其他探索"]);
  assert.deepEqual(app.titles("explorations"), ["Passage 1", "Passage 0", "Passage 2", "Passage 3"]);
  assert.deepEqual(app.cards("explorations").map(card => find(card, "drawer-card-source")[0].textContent),
    ["会话：Session 1", "Note 0", "原笔记找不到", "原会话找不到"]);
  const icons = app.cards("explorations").map(card => find(card, "drawer-card-icon")[0].icon);
  assert.deepEqual(icons, ["quote", "file-text", "file-x", "file-x"]);
  assert.equal(app.main("explorations", 1).getAttribute("aria-current"), "true");
  own.currentSession = false;
  app.drawer.refresh();
  assert.deepEqual(find(app.panel, "drawer-heading").map(element => element.textContent), ["所有探索"]);
});

test("a tooltip shows the whole text only when it is cut off, and names a lost source", () => {
  const app = open();
  app.data.explorations[1].missing = true;
  click(app.handle);
  const text = index => find(app.cards("explorations")[index], "drawer-card-text")[0];
  const hover = (index, width) => {
    app.doc.createRange = () => ({ selectNodeContents() {}, getBoundingClientRect: () => ({ width }) });
    app.tooltips.delete(text(index));
    app.main("explorations", index).dispatchEvent({ type: "pointerenter" });
    return app.tooltips.get(text(index));
  };
  assert.equal(hover(0, 40), undefined);
  assert.equal(hover(0, 900), "Passage 0\nNotes/Note 0");
  assert.equal(hover(1, 40), "Passage 1\nOriginal note not found · Notes/Note 1");
});

test("a search box for both appears above ten cards, searches both compartments and empties on Esc before closing", () => {
  const few = open({ sessions: 10, explorations: 10 });
  click(few.title);
  assert.equal(find(few.panel, "drawer-search")[0].hidden, true);
  const app = open({ sessions: 3, explorations: 11 });
  click(app.title);
  assert.equal(find(app.panel, "drawer-search")[0].hidden, false);
  app.search(" NOTE 1");
  assert.deepEqual(app.titles("sessions"), []);
  assert.equal(find(app.list("sessions"), "drawer-empty")[0].textContent, "Nothing found");
  assert.deepEqual(app.titles("explorations"), ["Passage 1", "Passage 10"]);
  assert.equal(find(app.panel, "drawer-heading").length, 0);
  app.input.focus();
  click(app.handle);
  assert.equal(app.focused, app.input);
  assert.equal(app.key("ArrowLeft").prevented, false);
  assert.equal(app.list("explorations").inert, false);
  app.key("ArrowDown");
  assert.equal(app.focused, app.main("explorations", 0));
  app.key("Escape", { isComposing: true });
  assert.equal(app.input.value, " NOTE 1");
  app.key("Escape");
  assert.equal(app.input.value, "");
  assert.equal(app.focused, app.input);
  assert.equal(app.titles("explorations").length, 11);
  assert.ok(app.key("Escape").stopped);
  assert.equal(app.doc.listeners.length, 0);
  assert.equal(app.focused, app.handle);
  assert.equal(app.key("Escape").prevented, false);
  // The next opening starts without the old search.
  app.doc.elapse();
  click(app.handle);
  app.search("passage 7");
  app.input.focus();
  app.key("Enter");
  assert.deepEqual(app.calls, [["open", "x7"]]);
  app.doc.elapse();
  click(app.title);
  assert.equal(app.titles("explorations").length, 11);
});

test("arrows, Home and End walk a compartment and Left and Right change it, leaving shortcuts alone", () => {
  const app = open();
  click(app.title);
  const at = kind => app.cards(kind).findIndex(card => card.contains(app.focused));
  const walk = (kind, ...keys) => keys.map(key => { app.key(key); return at(kind); });
  assert.deepEqual(walk("sessions", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End"), [2, 0, 2, 0, 2]);
  app.more("sessions", 1).focus();
  assert.deepEqual(walk("sessions", "ArrowDown"), [2]);
  for (const options of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    assert.equal(app.key("ArrowRight", options).prevented, false);
    assert.equal(at("sessions"), 2);
  }
  assert.equal(app.key("p").prevented, false);
  assert.equal(app.key("ArrowLeft").prevented, false);
  assert.deepEqual(walk("explorations", "ArrowRight", "End"), [0, 2]);
  assert.deepEqual(walk("sessions", "ArrowLeft"), [1]);
});

test("choosing a card closes the drawer and acts, but a busy sidebar neither switches nor edits", () => {
  const app = open();
  app.controller.busy = true;
  click(app.title);
  click(app.main("sessions", 0));
  assert.deepEqual(app.calls, []);
  assert.equal(app.title.getAttribute("aria-expanded"), "true");
  click(app.more("sessions", 0));
  assert.deepEqual(app.menus[0].entries.map(entry => entry.disabled), [true, true]);
  app.menus[0].hide();
  app.controller.busy = false;
  click(app.main("sessions", 0));
  assert.deepEqual(app.calls, [["select", "s0"]]);
  assert.equal(app.title.getAttribute("aria-expanded"), "false");
  click(app.handle);
  click(app.main("explorations", 2));
  assert.deepEqual(app.calls.at(-1), ["open", "x2"]);
});

test("a card's menu survives updates, keeps Esc to itself and acts on its own card", async () => {
  const app = open();
  click(app.title);
  click(app.more("sessions", 2));
  const [menu] = app.menus;
  assert.deepEqual([menu.title, ...menu.entries.map(entry => entry.label)], ["Session 2", "Rename session", "Delete session"]);
  app.data.sessions.unshift(app.data.sessions.pop());
  for (const listener of app.subscribers) listener();
  assert.ok(menu.open);
  assert.equal(app.key("Escape").prevented, false);
  // The menu goes first; the same key press must not reach the drawer.
  menu.hide();
  assert.equal(app.key("Escape").prevented, false);
  assert.equal(app.doc.listeners.length, 3);
  app.doc.elapse();
  click(app.more("sessions", 0));
  await app.menus.at(-1).choose(0);
  click(app.more("sessions", 1));
  await app.menus.at(-1).choose(1);
  assert.deepEqual(app.calls, [["rename", "s2"], ["deleteSession", "s0"]]);
  assert.deepEqual(app.titles("sessions"), ["Session 2", "Session 1"]);
  assert.equal(app.doc.listeners.length, 3);
  click(app.handle);
  click(app.more("explorations", 2));
  assert.deepEqual(app.menus.at(-1).entries.map(entry => entry.label), ["Delete exploration"]);
  app.more("explorations", 2).focus();
  await app.menus.at(-1).choose(0);
  assert.deepEqual(app.calls.at(-1), ["delete", "x2"]);
  assert.equal(app.focused, app.main("explorations", 1));
  // Closing the drawer takes an open menu along.
  click(app.more("explorations", 0));
  app.drawer.close();
  assert.equal(app.menus.at(-1).open, false);
});

test("a dialog of a card does not count as leaving the drawer", () => {
  const app = open();
  click(app.title);
  const release = app.drawer.hold();
  app.doc.fire({ type: "focusin", target: app.doc.body });
  app.doc.fire({ type: "pointerdown", target: app.doc.body });
  assert.equal(app.key("Escape").prevented, false);
  release();
  release();
  assert.equal(app.key("Escape").prevented, false);
  assert.equal(app.doc.listeners.length, 3);
  app.doc.elapse();
  app.key("Escape");
  assert.equal(app.doc.listeners.length, 0);
});

test("updates keep nodes, scroll position and focus, and an unchanged list is not touched", () => {
  const app = open({ explorations: 40 });
  click(app.handle);
  const list = app.list("explorations"), nodes = app.cards("explorations"), focused = app.main("explorations", 20);
  focused.focus();
  list.scrollTop = 640;
  const { insertBefore, removeChild } = list;
  list.insertBefore = list.removeChild = () => assert.fail("rebuilt");
  for (const listener of app.subscribers) listener();
  Object.assign(list, { insertBefore, removeChild });
  // Another exploration is used: only its own card moves.
  const moved = [];
  list.insertBefore = (child, before) => { moved.push(child); return insertBefore(child, before); };
  const [used] = app.data.explorations.splice(30, 1);
  app.data.explorations.unshift({ ...used, unread: true, lastUsed: NOW + 1 });
  for (const listener of app.subscribers) listener();
  assert.deepEqual(moved, [nodes[30]]);
  assert.equal(app.titles("explorations")[0], "Passage 30");
  assert.ok(nodes[30].classList.contains("is-unread"));
  assert.equal(list.scrollTop, 640);
  assert.equal(app.focused, focused);
  // The focused one goes away: its neighbour takes over.
  app.data.explorations.splice(21, 1);
  for (const listener of app.subscribers) listener();
  assert.ok(nodes[20].classList.contains("is-leaving") && nodes[20].inert);
  assert.equal(find(app.focused.parentNode, "drawer-card-title")[0].textContent, "Passage 21");
  app.doc.elapse();
  assert.equal(nodes[20].parentNode, null);
});

test("without sessions or explorations both compartments say so and the drawer still answers the keyboard", () => {
  const app = open({ sessions: 0, explorations: 0 });
  click(app.handle);
  assert.deepEqual(find(app.panel, "drawer-empty").map(element => element.textContent), ["No sessions yet", "No explorations yet"]);
  assert.equal(app.focused, app.panel);
  app.key("ArrowDown");
  app.key("ArrowLeft");
  assert.equal(app.list("sessions").inert, false);
  app.key("Escape");
  assert.equal(app.focused, app.title);
});

test("a session that cannot be edited can still be deleted, and a bad time only leaves its card without one", () => {
  const app = open();
  app.controller.composerLocked = true;
  app.data.sessions[2].lastActivity = "not a date";
  click(app.title);
  assert.equal(find(app.cards("sessions")[2], "drawer-card-time")[0].textContent, "");
  const disabled = index => {
    click(app.more("sessions", index));
    const menu = app.menus.at(-1);
    menu.hide();
    return menu.entries.map(entry => Boolean(entry.disabled));
  };
  assert.deepEqual(disabled(1), [true, false]);
  assert.deepEqual(disabled(0), [false, false]);
});

test("the handle fills for any exploration and takes the accent and arc from the state it is given", () => {
  const app = open();
  const states = () => ["has-items", "is-unread", "is-running"].filter(name => app.handle.classList.contains(name));
  assert.deepEqual(states(), ["has-items"]);
  app.drawer.render(app.controller, { count: 3, unread: true, running: true });
  assert.deepEqual(states(), ["has-items", "is-unread", "is-running"]);
  assert.equal(app.handle.getAttribute("aria-label"), "Selection explorations: 3 · Answering");
  app.drawer.render(app.controller, { count: 0, unread: false, running: false });
  assert.deepEqual(states(), []);
  app.drawer.nudge();
  assert.ok(app.handle.classList.contains("is-nudged"));
  app.handle.dispatchEvent({ type: "animationend" });
  click(app.handle);
  app.drawer.nudge();
  assert.ok(!app.handle.classList.contains("is-nudged"));
});
