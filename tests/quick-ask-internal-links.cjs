// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createInternalLinks } = require("../src/quick-ask/internal-links");

const ROOT_ATTRIBUTE = "[data-quick-ask-markdown-root]";

// Minimal elements: enough for closest(), contains() and attributes.
function element({ link = null, parent = null, root = false, nativeView = false } = {}) {
  const node = {
    parent, root, link, nativeView,
    getAttribute: name => (name === "data-href" ? link : null),
    closest(selector) {
      for (let at = node; at; at = at.parent) {
        if (selector === "a.internal-link" && at.link !== null) return at;
        if (selector === ROOT_ATTRIBUTE && at.root) return at;
        if (selector === ".markdown-embed, .markdown-preview-view, .bases-view" && at.nativeView) return at;
      }
      return null;
    },
    contains(other) {
      for (let at = other; at; at = at.parent) if (at === node) return true;
      return false;
    },
    ownerDocument: { getSelection: () => node.selection ?? null },
  };
  return node;
}

function setup({ files = ["Papers/A.md", "Notes/Source.md"], modifier = false, dragManager } = {}) {
  const calls = { open: [], hover: [], notices: [], menus: [], fileMenu: [] };
  class Menu {
    constructor() { this.items = []; calls.menus.push(this); }
    addItem(build) {
      const item = { section: null, title: null, icon: null, click: null };
      const api = {
        setSection: value => { item.section = value; return api; },
        setTitle: value => { item.title = value; return api; },
        setIcon: value => { item.icon = value; return api; },
        onClick: value => { item.click = value; return api; },
      };
      build(api);
      this.items.push(item);
      return this;
    }
    showAtMouseEvent(event) { this.shownAt = event; }
  }
  const app = {
    vault: { getFileByPath: path => (files.includes(path) ? { path } : null) },
    metadataCache: {
      getFirstLinkpathDest: path => {
        const found = files.find(file => file === path || file === `${path}.md`);
        return found ? { path: found } : null;
      },
    },
    workspace: {
      openLinkText: async (...args) => { calls.open.push(args); },
      trigger: (name, ...args) => {
        if (name === "hover-link") calls.hover.push(args[0]);
        if (name === "file-menu") calls.fileMenu.push(args);
      },
    },
    dragManager,
  };
  const links = createInternalLinks({
    app, Menu,
    Keymap: { isModEvent: event => (event.ctrlKey ? (event.altKey ? "split" : "tab") : modifier) },
    parseLinktext: text => {
      const hash = text.indexOf("#");
      return hash < 0 ? { path: text, subpath: "" } : { path: text.slice(0, hash), subpath: text.slice(hash) };
    },
    translate: (key, variables = {}) => `${key}${variables.link ? `:${variables.link}` : ""}`,
    notice: message => calls.notices.push(message),
    hoverSource: "quick-ask-view",
  });
  return { calls, links };
}

function bound(links, options = {}) {
  const root = element({ root: true });
  const handlers = {};
  const hoverParent = { hoverPopover: null };
  links.bind(root, { sourcePath: "Notes/Source.md", hoverParent, on: (type, handler) => { handlers[type] = handler; }, ...options });
  return { root, handlers, hoverParent };
}

function event(target, extra = {}) {
  return { target, button: 0, prevented: false, preventDefault() { this.prevented = true; }, ...extra };
}

test("a plain click opens an existing link in place, with its subpath", () => {
  const { calls, links } = setup();
  const { root, handlers } = bound(links);
  const anchor = element({ link: "Papers/A.md#Method", parent: root });
  const text = element({ parent: anchor });
  const click = event(text);
  handlers.click(click);
  assert.equal(click.prevented, true);
  assert.deepEqual(calls.open, [["Papers/A.md#Method", "Notes/Source.md", false]]);
});

test("modifier clicks and middle clicks pick the pane like Reading view", () => {
  const { calls, links } = setup();
  const { root, handlers } = bound(links);
  const anchor = element({ link: "Papers/A", parent: root });
  handlers.click(event(anchor, { ctrlKey: true }));
  handlers.click(event(anchor, { ctrlKey: true, altKey: true }));
  handlers.auxclick(event(anchor, { button: 1 }));
  handlers.click(event(anchor, { button: 2 }));
  handlers.auxclick(event(anchor, { button: 2 }));
  assert.deepEqual(calls.open.map(call => call[2]), ["tab", "split", "tab"]);
});

test("clicking a missing file only shows a notice; its menu stays native", () => {
  const { calls, links } = setup();
  const { root, handlers, hoverParent } = bound(links);
  const anchor = element({ link: "Papers/Missing.md", parent: root });
  handlers.click(event(anchor));
  handlers.auxclick(event(anchor, { button: 1 }));
  handlers.mouseover(event(anchor, { relatedTarget: root }));
  assert.deepEqual(calls.open, []);
  assert.deepEqual(calls.hover, []);
  assert.deepEqual(calls.notices, Array(2).fill("links.missing:Papers/Missing.md"));
  assert.equal(hoverParent.hoverPopover, null);
  // The user accepted that the menu, like Reading view, may create the note,
  // under Reading view's explicit label.
  handlers.contextmenu(event(anchor));
  assert.equal(calls.menus.length, 1);
  assert.deepEqual(calls.menus[0].items.map(item => item.title), ["links.create"]);
  assert.deepEqual(calls.fileMenu, [], "file-menu needs an existing file");
  calls.menus[0].items[0].click({ ctrlKey: false });
  calls.menus[0].items[0].click({ ctrlKey: true });
  assert.deepEqual(calls.open, [["Papers/Missing.md", "Notes/Source.md", false], ["Papers/Missing.md", "Notes/Source.md", "tab"]]);
});

test("a heading link without a path targets the source note", () => {
  const { calls, links } = setup();
  const { root, handlers } = bound(links);
  handlers.click(event(element({ link: "#Results", parent: root })));
  assert.deepEqual(calls.open, [["#Results", "Notes/Source.md", false]]);
  const { calls: noSource, links: other } = setup();
  const { root: bare, handlers: bareHandlers } = bound(other, { sourcePath: "" });
  bareHandlers.click(event(element({ link: "#Results", parent: bare })));
  assert.deepEqual(noSource.open, []);
  assert.equal(noSource.notices.length, 1);
});

test("hovering triggers the host page preview once per entry into the link", () => {
  const { calls, links } = setup();
  const { root, handlers, hoverParent } = bound(links);
  const anchor = element({ link: "Papers/A.md", parent: root });
  const inner = element({ parent: anchor });
  const enter = event(anchor, { relatedTarget: root });
  handlers.mouseover(enter);
  handlers.mouseover(event(inner, { relatedTarget: anchor }));
  assert.equal(calls.hover.length, 1);
  assert.deepEqual(calls.hover[0], { event: enter, source: "quick-ask-view", hoverParent, targetEl: anchor,
    linktext: "Papers/A.md", sourcePath: "Notes/Source.md" });
});

test("the link menu offers the open items, then lets the host and plugins add file-menu items", () => {
  const { calls, links } = setup();
  const { root, handlers } = bound(links);
  const anchor = element({ link: "Papers/A.md", parent: root });
  const right = event(anchor);
  handlers.contextmenu(right);
  assert.equal(right.prevented, true);
  const [menu] = calls.menus;
  assert.deepEqual(menu.items.map(item => [item.section, item.title]),
    [["open", "links.openTab"], ["open", "links.openRight"]]);
  assert.deepEqual(calls.fileMenu, [[menu, { path: "Papers/A.md" }, "link-context-menu"]]);
  assert.equal(menu.shownAt, right);
  for (const item of menu.items) item.click();
  assert.deepEqual(calls.open.map(call => call[2]), ["tab", "split"]);
});

test("dragging uses the host drag manager and falls back to a wikilink", () => {
  const started = [];
  const dragManager = {
    dragLink: (dragEvent, linktext, sourcePath) => ({ type: "link", linktext, sourcePath }),
    onDragStart: (dragEvent, data) => started.push(data),
  };
  const { links } = setup({ dragManager });
  const { root, handlers } = bound(links);
  handlers.dragstart(event(element({ link: "Papers/A.md", parent: root })));
  assert.deepEqual(started, [{ type: "link", linktext: "Papers/A.md", sourcePath: "Notes/Source.md" }]);

  const { links: plain } = setup({ dragManager: { dragLink() { throw new Error("changed"); }, onDragStart() {} } });
  const { root: plainRoot, handlers: plainHandlers } = bound(plain);
  const data = new Map([["text/uri-list", "app://Papers/A.md"]]);
  const dataTransfer = { clearData: () => data.clear(), setData: (type, value) => data.set(type, value) };
  const originalError = console.error;
  console.error = () => {};
  try {
    plainHandlers.dragstart(event(element({ link: "Papers/A.md", parent: plainRoot }), { dataTransfer }));
  } finally {
    console.error = originalError;
  }
  assert.deepEqual([...data], [["text/plain", "[[Papers/A.md]]"]]);
});

test("a missing file drags through the host drag manager like Reading view", () => {
  const started = [];
  const { links } = setup({ dragManager: { dragLink: (e, linktext) => ({ linktext }), onDragStart: (e, data) => started.push(data) } });
  const { root, handlers } = bound(links);
  handlers.dragstart(event(element({ link: "Papers/Missing.md", parent: root })));
  assert.deepEqual(started, [{ linktext: "Papers/Missing.md" }]);
});

test("a text selection reaching outside the link drags as text", () => {
  const started = [];
  const { links } = setup({ dragManager: { dragLink: () => ({}), onDragStart: () => started.push(true) } });
  const { root, handlers } = bound(links);
  const anchor = element({ link: "Papers/A.md", parent: root });
  const outside = element({ parent: root });
  const selection = (anchorNode, focusNode, covers) => ({ isCollapsed: false, anchorNode, focusNode, containsNode: () => covers });
  anchor.selection = selection(outside, anchor, true);
  handlers.dragstart(event(anchor));
  assert.equal(started.length, 0);
  anchor.selection = selection(anchor, anchor, true);
  handlers.dragstart(event(anchor));
  assert.equal(started.length, 1);
  // A selection elsewhere, for example in another message, does not block it.
  anchor.selection = selection(outside, outside, false);
  handlers.dragstart(event(anchor));
  assert.equal(started.length, 2);
});

test("each rendered root handles only its own links and ignores everything else", () => {
  const { calls, links } = setup();
  const { root, handlers } = bound(links);
  const nested = element({ root: true, parent: root });
  const nestedLink = element({ link: "Papers/A.md", parent: nested });
  const external = element({ parent: root });
  for (const target of [nestedLink, external, null]) {
    const click = event(target);
    handlers.click(click);
    handlers.contextmenu(click);
    handlers.mouseover(event(target, { relatedTarget: root }));
    assert.equal(click.prevented, false);
  }
  assert.deepEqual([calls.open, calls.hover, calls.menus, calls.notices], [[], [], [], []]);
});

test("links inside a native embed or Bases view are left to that view", () => {
  const { calls, links } = setup();
  const { root, handlers } = bound(links);
  const embed = element({ nativeView: true, parent: root });
  const inner = element({ link: "Papers/A.md", parent: embed });
  const click = event(inner, { ctrlKey: true });
  handlers.click(click);
  handlers.contextmenu(event(inner));
  handlers.mouseover(event(inner, { relatedTarget: embed }));
  assert.equal(click.prevented, false);
  assert.deepEqual([calls.open, calls.hover, calls.menus], [[], [], []]);
  // A native-styled class on the root itself or an ancestor does not count.
  const outer = element({ nativeView: true });
  const styledRoot = element({ root: true, parent: outer });
  const own = {};
  links.bind(styledRoot, { sourcePath: "", hoverParent: {}, on: (type, handler) => { own[type] = handler; } });
  own.click(event(element({ link: "Papers/A.md", parent: styledRoot })));
  assert.equal(calls.open.length, 1);
});

test("links to missing files get Reading view's is-unresolved class, and lose it once they resolve", () => {
  const files = ["Papers/A.md", "Notes/Source.md"];
  const { links } = setup({ files });
  const root = element({ root: true });
  const anchors = [];
  const link = (href, parent = root) => {
    const node = element({ link: href, parent });
    const classes = new Set(["internal-link"]);
    node.classList = { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: name => classes.has(name) };
    anchors.push(node);
    return node;
  };
  root.querySelectorAll = selector => (selector === "a.internal-link" ? anchors : []);
  const found = link("Papers/A.md");
  const heading = link("#Intro");
  const missing = link("Papers/Missing.md");
  const nested = link("Papers/Missing.md", element({ root: true, parent: root }));
  const embedded = link("Papers/Missing.md", element({ nativeView: true, parent: root }));
  // Only roots with links of their own are worth watching.
  assert.equal(links.markUnresolved(root, "Notes/Source.md"), true);
  const bare = element({ root: true });
  bare.querySelectorAll = () => [nested, embedded];
  assert.equal(links.markUnresolved(bare, ""), false);
  const unresolved = () => [found, heading, missing, nested, embedded].map(node => node.classList.contains("is-unresolved"));
  assert.deepEqual(unresolved(), [false, false, true, false, false]);
  files.push("Papers/Missing.md");
  links.markUnresolved(root, "Notes/Source.md");
  assert.deepEqual(unresolved(), [false, false, false, false, false]);
});

test("dismissing a page preview hides it, or unloads it on hosts without hide()", () => {
  const { links } = setup();
  const seen = [];
  links.dismissHover({ hoverPopover: { hide: () => seen.push("hide"), unload: () => seen.push("unload") } });
  links.dismissHover({ hoverPopover: { unload: () => seen.push("unload") } });
  links.dismissHover({ hoverPopover: null });
  links.dismissHover(undefined);
  assert.deepEqual(seen, ["hide", "unload"]);
});
