// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { runInNewContext } = require("node:vm");
const { createDocument } = require("./dom-shim.cjs");
const { createExplorationLog } = require("../src/quick-ask/exploration-log");
const { t } = require("../src/quick-ask/i18n");
const { createExplorationStorage } = require("../src/quick-ask/exploration-storage");
const { clearQuickAskData } = require("../src/quick-ask/portability");

const directory = "plugin/quick-ask/explorations/";
const index = directory + "index.json";
const file = id => directory + id + ".jsonl";
const path = "Notes/A.md";
const connection = { protocol: "responses", baseUrl: "https://example.invalid/v1", model: "reader", secretId: "key" };
const answer = 'Answer\n<!--QA_SUGGESTIONS-->["One?", "Two?", "Three?"]';
const records = (disk, id) => disk.files.get(file(id)).trim().split("\n").map(line => JSON.parse(line));
const kinds = (disk, id, kind) => records(disk, id).filter(record => record.kind === kind);
const tick = () => new Promise(resolve => setTimeout(resolve, 2));

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await tick();
  }
  assert.ok(condition(), "Condition did not become true");
}

function adapter() {
  const files = new Map(), dirs = new Set(), reads = [];
  const get = name => {
    if (!files.has(name)) throw new Error("ENOENT " + name);
    return files.get(name);
  };
  return {
    files, reads, lists: 0,
    async exists(name) { return files.has(name) || dirs.has(name); },
    async stat(name) { return files.has(name) ? { size: Buffer.byteLength(get(name)), mtime: this.times?.get(name) ?? 1 } : null; },
    async mkdir(name) { dirs.add(name); },
    async list(name) {
      this.lists++;
      return { files: [...files.keys()].filter(key => key.startsWith(name + "/")) };
    },
    async read(name) {
      reads.push(name);
      if (name.endsWith(".jsonl")) await this.gate?.promise;
      return get(name);
    },
    async process(name, update) { files.set(name, update(get(name))); },
    async write(name, text) { files.set(name, text); },
    async append(name, text) { files.set(name, get(name) + text); },
    async remove(name) { files.delete(name); },
  };
}

function find(root, name) {
  return [root, ...(root.children ?? []).flatMap(child => find(child, name))]
    .filter(element => element.classList?.contains("scholar-quick-ask-" + name));
}
function click(element, options = {}) {
  element.dispatchEvent({ type: "click", preventDefault() {}, ...options });
}
function draft(popup, value, submit = false) {
  const form = find(popup.root, "exploration-form")[0];
  const input = form.children[0];
  input.value = value;
  input.dispatchEvent({ type: "input" });
  if (submit) form.dispatchEvent({ type: "submit", preventDefault() {} });
}

function entryModule() {
  const filename = require.resolve("../src/quick-ask/selection-entry");
  const local = createRequire(filename);
  const module = {};
  class MarkdownView {}
  class Menu {
    setUseNativeMenu() { return this; }
    onHide(callback) { this.hide = callback; }
    addItem(build) { build(this); }
    setTitle() { return this; }
    setIcon() { return this; }
    onClick(click) { this.choose = click; }
    showAtPosition() { this.hide(); this.choose(); }
  }
  runInNewContext(readFileSync(filename, "utf8"), {
    module, crypto: globalThis.crypto, require: name => name === "obsidian" ? { MarkdownView, Menu } : local(name),
  }, { filename });
  return { MarkdownView, ...module.exports };
}

function response(delta = answer) {
  return { status: 200, body: [{ type: "response.output_text.delta", delta },
    { type: "response.completed", response: { output: [], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } }]
    .map(event => "data: " + JSON.stringify(event) + "\n\n") };
}

async function open(disk, options = {}) {
  const { MarkdownView, registerSelectionExploration } = entryModule();
  const requests = [], opened = [], notices = options.shared?.notices ?? [], windows = [], events = {}, timers = new Set();
  const notes = new Set([path]);
  const workspace = {
    on(name, fn) { events[name] = fn; },
    getLeavesOfType: name => windows.map(win => ({ view: name === "markdown" ? win.note : win.sidebar })),
  };
  const owner = { app: { workspace, vault: { on: workspace.on } }, register() {}, registerEvent() {} };
  const environment = {
    pluginData: { pluginDirectory: "plugin", dataAdapter: disk },
    vault: { exists: name => notes.has(name), readText: options.read ?? (() => "Frozen note") },
    workspace: { async openNote(name) { opened.push(name); } },
    secrets: { resolve: () => "offline" },
    network: { async fetch(url, init) {
      requests.push(JSON.parse(init.body));
      return options.fetch ? options.fetch(init, requests.length) : response();
    } },
    scheduler: {
      now: () => options.now ?? Date.now(),
      delay(ms, fn) { if (ms === 300) timers.add(fn); return fn; },
      cancelDelay(fn) { timers.delete(fn); },
    },
    ui: {
      notice: message => notices.push(message),
      createEl(parent, tag, opts = {}) {
        const el = parent.createEl(tag, opts);
        const insert = el.insertBefore;
        el.insertBefore = (child, before) => {
          if (before !== child) child.remove();
          return insert(child, before);
        };
        for (const [name, value] of Object.entries(opts.attributes ?? {})) el.setAttribute(name, value);
        return el;
      },
      clear: el => el.empty(), setText: (el, text) => el.setText(text),
      setIcon(el, icon) { el.icon = icon; }, setTooltip() {}, async renderMarkdown() {},
    },
  };
  const log = options.shared?.log ?? createExplorationLog(environment);
  const storage = options.shared?.storage ?? createExplorationStorage({ ...environment, log, budget: options.budget,
    notice: key => notices.push(t("en", key)) });
  const { store } = storage;
  let attach, inspect;
  const registration = registerSelectionExploration(owner, {
    inspect: api => { inspect = api; },
    storage, environment, settings: () => ({ language: "en", quickAsk: options.settings ?? connection }),
    observeWindowDocuments(_, __, callback) { attach = callback; },
    isEnabled: () => true, explorationDrag: { get: () => null },
    sidebar: { viewType: "sidebar", sessions: () => [{ id: "s", title: options.title ?? "Session" }],
      exists: () => true, open: id => { opened.push(id); }, describe: () => ({ title: options.title ?? "Session", connection,
      readRecords: options.readRecords ?? (() => [{ kind: "turn/started", payload: { turnId: "a" } },
        { kind: "turn/finished", payload: { text: "Frozen conversation" } }]) }) },
  });

  function addWindow() {
    const doc = createDocument();
    doc.body.ownerDocument = doc;
    doc.addEventListener = (name, listener) => { (doc._listeners[name] ??= []).push(listener); };
    doc.removeEventListener = (name, listener) => {
      doc._listeners[name] = doc._listeners[name].filter(fn => fn !== listener);
    };
    doc.createElementNS = (_, tag) => doc.createElement(tag);
    const listeners = new Set();
    doc.defaultView = {
      innerWidth: 1024, innerHeight: 768,
      addEventListener(name, listener) { listeners.add(listener); },
      removeEventListener(name, listener) { listeners.delete(listener); },
      requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout() { return 1; }, clearTimeout() {},
    };
    const element = () => {
      const el = doc.body.createDiv();
      el.getBoundingClientRect = () => ({ width: 600, height: 500, top: 0, left: 0, bottom: 500, right: 600 });
      return el;
    };
    const contentEl = element();
    const note = Object.assign(new MarkdownView(), { file: { path }, containerEl: contentEl, contentEl, getMode: () => "preview" });
    const container = element(), header = container.createDiv(), message = container.createDiv();
    const controller = { activeSessionId: "s", drawer: null, roots: { container, header, title: header.createEl("button") },
      navigation: () => ({ kind: "session" }), sessionCards: () => [],
      setDrawer(drawer) {
        this.drawer?.handle.remove();
        this.drawer = drawer;
        if (drawer) header.appendChild(drawer.handle);
      } };
    const sidebar = { containerEl: container, controller };
    message.setAttribute("data-quick-ask-message-key", "a:assistant");
    message.closest = selector => selector.includes("message") ? message : null;
    contentEl.closest = selector => selector.includes("markdown") ? contentEl : null;
    const win = {
      doc, note, sidebar, listeners, explorations: () => inspect.explorations(doc),
      chips: () => find(doc, "explore-chip-main"),
      cards: () => find(doc, "drawer-card-main"),
      entries: () => store.entries(doc),
      switch(name) {
        note.file = { path: name };
        notes.add(name);
        events["active-leaf-change"]({ view: note });
      },
      ask(fromSidebar = false) {
        const body = fromSidebar ? message : contentEl;
        const range = { startContainer: body, endContainer: body, getClientRects: () => [body.getBoundingClientRect()] };
        doc.getSelection = () => ({ rangeCount: 1, toString: () => "Frozen", getRangeAt: () => range });
        doc.dispatchEvent({ type: "contextmenu", target: body, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} });
        return win.entries().at(-1);
      },
    };
    if (options.noSidebar) container.remove();
    windows.push(win);
    workspace.activeLeaf = { view: note };
    win.close = attach(doc);
    return win;
  }

  const win = addWindow();
  await storage.start();
  return { ...win, requests, opened, notices, log, notes, events, store, storage, registration, environment, addWindow,
    delayed() { for (const fn of [...timers]) { timers.delete(fn); fn(); } },
    async saved(id) {
      await until(() => !log.hasPending(id) && disk.files.has(index) && JSON.parse(disk.files.get(index)).some(item => item.id === id));
    },
    disable() { for (const win of windows) win.close(); storage.stop(); },
  };
}

async function complete(app, sidebar = false) {
  const entry = app.ask(sidebar);
  await until(() => !entry.popup.running());
  await app.saved(entry.id);
  return entry;
}
function control(popup, icon) {
  return find(popup.root, "exploration-controls")[0].children.find(el => el.icon === icon);
}

test("restart lists summaries, lazily restores both sources and keeps the full view without sending", async () => {
  const disk = adapter();
  const first = await open(disk);
  first.note.contentEl.scrollTop = 126;
  const { popup, id } = await complete(first);
  click(control(popup, "pin"));
  draft(popup, "Follow up");
  first.delayed();
  await first.saved(id);
  draft(popup, "Follow up", true);
  await until(() => !popup.running());
  draft(popup, "Next");
  popup.moveBy(25, 17);
  find(popup.root, "exploration-content")[0].scrollTop = 87;
  click(find(popup.root, "exploration-tree-toggle")[0]);
  click(find(popup.root, "exploration-tree-node")[1], { ctrlKey: true });
  first.delayed();
  await first.saved(id);
  const expected = popup.snapshot();
  assert.equal(expected.treeOpen, true);
  assert.deepEqual(expected.selectedIds, [1]);
  const sidebar = await complete(first, true);
  const views = kinds(disk, id, "exploration/view");
  assert.equal(views.at(-1).payload.nodes[0].draft, "");
  assert.ok(!disk.files.get(index).includes("Frozen conversation"));
  assert.ok(!disk.files.get(index).includes("Frozen note"));
  await open(disk); // Reconcile logs that grew after their summaries were saved.
  disk.reads.length = 0;
  const second = await open(disk, { read: () => assert.fail("must use the original copy") });
  assert.deepEqual(second.entries(), []);
  assert.deepEqual(disk.reads, [index]);
  const lists = disk.lists;
  second.switch("B.md");
  assert.equal(second.chips().length, 0);
  second.switch(path);
  assert.equal(second.chips().length, 1);
  assert.equal(disk.lists, lists);
  assert.deepEqual(disk.reads, [index]);
  click(second.chips()[0]);
  await until(() => second.entries().length === 1);
  const restored = second.entries()[0];
  assert.equal(restored.card.pinned, false);
  assert.equal(restored.sourcePosition.top, 126);
  const snapshot = restored.popup.snapshot();
  assert.equal(snapshot.history.activeId, 1);
  assert.equal(snapshot.history.turns[1].draft, "Next");
  assert.equal(snapshot.history.turns[1].scroll, 87);
  assert.deepEqual(snapshot.geometry, expected.geometry);
  assert.equal(snapshot.treeOpen, true);
  assert.deepEqual(snapshot.selectedIds, [1]);
  assert.equal(snapshot.request.noteText, "Frozen note");
  second.delayed();
  await second.saved(id);
  assert.equal(kinds(disk, id, "exploration/view").length, views.length);
  click(find(second.doc, "explore-handle")[0]);
  click(second.cards()[0]);
  await until(() => second.entries().length === 2);
  assert.equal(second.entries()[1].id, sidebar.id);
  assert.match(second.entries()[1].popup.snapshot().request.noteText, /Frozen conversation/);
  assert.equal(second.requests.length, 0);
  second.sidebar.controller.activeSessionId = "other";
  second.registration.sessionsChanged();
  assert.equal(second.entries()[1].shown, false);
  second.sidebar.controller.activeSessionId = "s";
  second.registration.sessionsChanged();
  assert.equal(second.entries()[1].shown, true);
});

test("the source page follows its note and opens the original of either source", async () => {
  const app = await open(adapter());
  app.environment.ui.renderMarkdown = () => new Promise(() => {});
  const note = (await complete(app)).popup, sidebar = (await complete(app, true)).popup;
  const link = popup => find(popup.root, "exploration-source")[0];
  const notice = popup => find(popup.root, "source-page-notice")[0].children;
  assert.equal(link(note).lastChild.textContent, "Source · A");
  assert.equal(link(sidebar).lastChild.textContent, "Source · Session");
  click(link(note));
  click(link(sidebar));
  app.notes.add("Notes/B.md");
  app.note.file.path = "Notes/B.md";
  app.events.rename(app.note.file, path);
  await until(() => find(note.root, "exploration-crumbs")[0].children[0].textContent === "B");
  click(notice(note)[1]);
  click(notice(sidebar)[1]);
  assert.deepEqual(app.opened, ["Notes/B.md", "s"]);
  // Moving to another note hides the panel, which comes back on its first page.
  app.switch("C.md");
  app.switch("Notes/B.md");
  assert.equal(find(note.root, "source-page")[0].hidden, true);
  assert.equal(find(sidebar.root, "source-page")[0].hidden, false);
  app.notes.delete("Notes/B.md");
  app.events.delete({ path: "Notes/B.md" });
  assert.equal(link(note).lastChild.textContent, "Original note not found · B");
});

test("interrupted questions are retryable and submitted drafts stay cleared", async () => {
  const disk = adapter();
  const first = await open(disk, { fetch: (_, n) => n === 1 ? response() : new Promise(() => {}) });
  const { popup, id } = await complete(first);
  draft(popup, "Still pending");
  first.delayed();
  await first.saved(id);
  draft(popup, "Still pending", true);
  await first.saved(id);
  const second = await open(disk);
  click(second.chips()[0]);
  await until(() => second.entries().length);
  const reopened = second.entries()[0].popup;
  const turns = reopened.snapshot().history.turns;
  assert.equal(turns[0].draft, "");
  assert.equal(turns[1].status, "stopped");
  assert.equal(second.requests.length, 0);
  click(find(reopened.root, "exploration-actions")[0].children.find(el => el.icon === "rotate-ccw"));
  await until(() => !reopened.running());
  await second.saved(id);
  assert.equal(second.requests.length, 1);
  assert.equal(reopened.snapshot().history.turns[1].status, "completed");
  const asks = kinds(disk, id, "exploration/asked");
  assert.deepEqual(asks.map(item => item.payload.nodeId), [0, 1, 1]);
  assert.equal(new Set(asks.map(item => item.payload.turnId)).size, 3);
});

test("first read gates writes, including an early minimize and rename, and failure still leaves a retryable log", async () => {
  const disk = adapter(), pending = Promise.withResolvers();
  const app = await open(disk, { read: () => pending.promise });
  const { popup, id } = app.ask();
  click(control(popup, "minus"));
  const next = "N.md";
  app.notes.add(next);
  app.note.file.path = next;
  app.events.rename(app.note.file, path);
  app.delayed();
  await tick();
  assert.equal(disk.files.size, 0);
  pending.reject(new Error("gone"));
  await until(() => !popup.running());
  await app.saved(id);
  assert.equal(kinds(disk, id, "exploration/source")[0].payload.path, next);
  assert.equal(kinds(disk, id, "exploration/asked")[0].payload.additions.length, 1);
  assert.equal(kinds(disk, id, "turn/finished")[0].payload.error.code, "note");
  assert.equal(kinds(disk, id, "exploration/view").length, 1);
  assert.equal(app.requests.length, 0);
});

test("missing and damaged indices rebuild, per-file folder moves follow open and unloaded cards, deletion only hides", async () => {
  const disk = adapter();
  const first = await open(disk);
  const a = await complete(first);
  const b = await complete(first);
  disk.files.delete(index);
  const rebuilt = await open(disk);
  assert.equal(rebuilt.chips().length, 2);
  disk.files.set(index, "{");
  const second = await open(disk);
  assert.equal(second.chips().length, 2);
  click(second.chips()[0]);
  await until(() => second.entries().length);
  const next = "Moved/A.md";
  second.notes.delete(path);
  second.notes.add(next);
  second.note.file.path = next;
  second.events.rename({ path: "Moved" }, "Notes");
  second.events.rename(second.note.file, path);
  await tick();
  for (const { id } of [a, b]) {
    await second.saved(id);
    assert.equal(kinds(disk, id, "exploration/source").at(-1).payload.path, next);
  }
  const live = second.entries()[0];
  assert.equal(live.source.path, next);
  second.notes.delete(next);
  second.events.delete(second.note.file);
  assert.equal(live.shown, false);
  assert.equal(second.chips().length, 0);
  second.notes.add(next);
  second.events.create(second.note.file);
  assert.equal(live.shown, true);
  assert.equal(second.chips().length, 1);
  const third = await open(disk);
  third.switch(next);
  assert.equal(third.chips().length, 2);
});

test("one window owns a body, closing a popout stops the answer and restores from memory", async () => {
  const disk = adapter();
  let signal;
  const main = await open(disk, { fetch(init) { signal = init.signal; return new Promise(() => {}); } });
  const other = main.addWindow();
  const entry = other.ask();
  await until(() => signal);
  await main.saved(entry.id);
  assert.equal(main.chips().length, 0);
  other.close();
  assert.equal(signal.aborted, true);
  await main.saved(entry.id);
  assert.equal(kinds(disk, entry.id, "turn/finished")[0].payload.state, "stopped");
  const reads = disk.reads.length;
  click(main.chips()[0]);
  assert.equal(main.entries()[0].popup.snapshot().history.turns[0].status, "stopped");
  assert.equal(disk.reads.length, reads);
  assert.equal(main.requests.length, 1);
});

test("slow reads are exclusive and cannot mount after switching notes or closing", async () => {
  const disk = adapter();
  const first = await open(disk);
  const { id } = await complete(first);
  const app = await open(disk);
  const other = app.addWindow();
  disk.gate = Promise.withResolvers();
  disk.reads.length = 0;
  click(app.chips()[0]);
  click(app.chips()[0]);
  await tick();
  assert.deepEqual(disk.reads, [file(id)]);
  assert.equal(other.chips().length, 0);
  app.switch("B.md");
  disk.gate.resolve();
  await until(() => other.chips().length === 1);
  assert.equal(app.entries().length, 0);
  app.switch(path);
  disk.gate = Promise.withResolvers();
  click(app.chips()[0]);
  await tick();
  click(find(app.doc, "explore-chip-close")[0]);
  disk.gate.resolve();
  await until(() => !disk.files.has(file(id)));
  assert.equal(app.entries().length, 0);
  assert.equal(other.chips().length, 0);
});

test("disable preserves logs, session deletion removes unopened and active cards, clear includes all exploration data", async () => {
  const disk = adapter();
  const app = await open(disk);
  const note = await complete(app);
  const a = await complete(app, true);
  app.disable();
  assert.equal(app.store.get(note.id), undefined);
  assert.ok(disk.files.has(file(a.id)));
  const enabled = await open(disk, { shared: app });
  assert.equal(enabled.chips().length, 1);
  const b = await complete(enabled, true);
  await enabled.storage.forgetSession("s");
  assert.equal(enabled.entries().length, 0);
  assert.ok(!disk.files.has(file(a.id)) && !disk.files.has(file(b.id)));
  assert.ok(disk.files.has(file(note.id)));
  await complete(enabled);
  await clearQuickAskData({ pluginData: enabled.environment.pluginData, explorations: enabled.storage,
    sessionsDirectory: "plugin/quick-ask/sessions" });
  assert.equal(disk.files.size, 0);
  assert.equal(enabled.chips().length, 0);
  assert.equal(enabled.entries().length, 0);
});

test("failed delete survives index loss, retries on activation, and a late answer cannot recreate a log", async () => {
  const disk = adapter(), pending = Promise.withResolvers();
  const app = await open(disk, { fetch: () => pending.promise });
  const { id, popup } = app.ask();
  await until(() => app.requests.length);
  await app.saved(id);
  const remove = disk.remove;
  disk.remove = async name => {
    if (name === file(id)) throw new Error("busy");
    return remove(name);
  };
  click(control(popup, "x"));
  pending.resolve(response());
  await until(() => disk.files.has(file(id) + ".delete"));
  disk.files.delete(index);
  const second = await open(disk);
  assert.equal(second.chips().length, 0);
  disk.remove = remove;
  const third = await open(disk);
  assert.equal(third.chips().length, 0);
  assert.equal(disk.files.size, 0);
});

test("a failed write retries with the next write, repeated failures notify once and conflicts preserve external edits", async () => {
  const disk = adapter();
  const write = disk.write;
  disk.write = async (...args) => { disk.write = write; throw new Error("once"); };
  const app = await open(disk);
  const { id, popup } = await complete(app);
  assert.equal(app.notices.length, 1);
  assert.equal(kinds(disk, id, "turn/finished").length, 1);
  const append = disk.append;
  disk.append = async () => { throw new Error("full"); };
  for (const text of ["one", "two", "three"]) {
    draft(popup, text);
    app.delayed();
    await tick();
  }
  await until(() => app.notices.length === 2);
  assert.equal(popup.snapshot().history.turns[0].draft, "three");
  disk.append = append;
  click(control(popup, "minus"));
  await app.saved(id);
  assert.equal(kinds(disk, id, "exploration/view").at(-1).payload.nodes[0].draft, "three");
  assert.equal(app.notices.length, 2);
  const external = disk.files.get(file(id)) + "\n";
  disk.files.set(file(id), external);
  draft(popup, "local");
  app.delayed();
  await until(() => app.notices.length === 3);
  draft(popup, "another");
  app.delayed();
  await tick();
  assert.equal(disk.files.get(file(id)), external);
  assert.equal(app.notices.length, 3);
});

test("late suggestions persist only their own usage", async () => {
  const disk = adapter();
  const app = await open(disk, { fetch: (_, n) => response(n === 1 ? "Text" : '["A?", "B?", "C?"]') });
  const { id, popup } = app.ask();
  await until(() => popup.snapshot().history.turns[0].suggestions.length);
  await app.saved(id);
  assert.equal(kinds(disk, id, "exploration/suggestions")[0].payload.usageSamples.length, 1);
  const next = await open(disk);
  click(next.chips()[0]);
  await until(() => next.entries().length);
  const turn = next.entries()[0].popup.snapshot().history.turns[0];
  assert.deepEqual(turn.suggestions, ["A?", "B?", "C?"]);
  assert.equal(turn.usageSamples.length, 2);
  assert.equal(next.requests.length, 0);
});

test("a deleted connection cannot send with a surviving key and the model menu can recover", async () => {
  const disk = adapter();
  const first = await open(disk);
  const { id } = await complete(first);
  const second = await open(disk, { settings: { ...connection, baseUrl: "https://replacement.invalid/v1" } });
  click(second.chips()[0]);
  await until(() => second.entries().length);
  const { popup } = second.entries()[0];
  draft(popup, "Next", true);
  await until(() => !popup.running());
  assert.equal(popup.snapshot().history.turns[1].error, "config");
  assert.equal(second.requests.length, 0);
  second.environment.ui.modelMenu = (_, groups) => groups[0].entries[0].choose();
  const action = icon => find(popup.root, "exploration-actions")[0]?.children.find(el => el.icon === icon);
  // The failed turn is painted after the run has ended.
  await until(() => action("sliders-horizontal"));
  click(action("sliders-horizontal"));
  click(action("rotate-ccw"));
  await until(() => !popup.running());
  await second.saved(id);
  assert.equal(second.requests.length, 1);
  assert.equal(kinds(disk, id, "turn/finished").at(-1).payload.state, "complete");
});

test("a permanently unwritable log does not interrupt the answer or lose the in-memory body", async () => {
  const disk = adapter();
  disk.write = async () => { throw new Error("full"); };
  const app = await open(disk);
  const { id, popup } = app.ask();
  await until(() => !popup.running() && app.notices.length);
  draft(popup, "Saved in memory");
  click(control(popup, "minus"));
  await tick();
  click(app.chips()[0]);
  assert.equal(app.entries()[0].popup, popup);
  assert.equal(app.log.hasPending(id), true);
  assert.equal(popup.snapshot().history.turns[0].answer, "Answer");
  assert.equal(popup.snapshot().history.turns[0].draft, "Saved in memory");
  assert.equal(app.notices.length, 1);
  click(control(popup, "x"));
  await until(() => !app.log.hasPending(id));
  assert.equal(disk.files.size, 0);
});

test("immediate re-enable waits for the previous registration's first write", async () => {
  const disk = adapter(), gate = Promise.withResolvers();
  const write = disk.write;
  disk.write = async (name, text) => { await gate.promise; return write(name, text); };
  const first = await open(disk);
  const { popup, id } = first.ask();
  await until(() => !popup.running());
  first.disable();
  const next = open(disk, { shared: first });
  await tick();
  gate.resolve();
  const second = await next;
  assert.equal(second.chips().length, 1);
  assert.equal(second.store.get(id).body, null);
});

test("two live branches survive a crash as independent stopped attempts", async () => {
  const disk = adapter();
  const app = await open(disk, { fetch: (_, n) => n === 1 ? response() : new Promise(() => {}) });
  const { id, popup } = await complete(app);
  draft(popup, "Left", true);
  click(find(popup.root, "exploration-crumbs")[0].firstChild);
  draft(popup, "Right", true);
  await app.saved(id);
  const restarted = await open(disk);
  click(restarted.chips()[0]);
  await until(() => restarted.entries().length);
  const { history } = restarted.entries()[0].popup.snapshot();
  assert.equal(history.activeId, 2);
  assert.deepEqual(history.turns.slice(1).map(turn => [turn.text, turn.parentId, turn.status]),
    [["Left", 0, "stopped"], ["Right", 0, "stopped"]]);
  assert.equal(restarted.requests.length, 0);
});

test("startup checks cached sizes after a missed rename, and ordinary answer growth waits for startup", async () => {
  const disk = adapter();
  const app = await open(disk);
  const { id, popup } = await complete(app);
  const original = disk.files.get(index);
  draft(popup, "Second", true);
  await until(() => !popup.running());
  await app.saved(id);
  assert.equal(disk.files.get(index), original);
  const moved = "Moved.md";
  app.storage.rename(path, moved);
  await until(() => JSON.parse(disk.files.get(index))[0].path === moved);
  disk.files.set(index, original);
  disk.reads.length = 0;
  const next = await open(disk);
  assert.ok(disk.reads.includes(file(id)));
  assert.equal(next.chips().length, 0);
  next.switch(moved);
  assert.equal(next.chips().length, 1);
  assert.equal(JSON.parse(disk.files.get(index))[0].size, (await disk.stat(file(id))).size);
  disk.reads.length = 0;
  await open(disk);
  assert.deepEqual(disk.reads, [index]);
});

test("a failed listing retries on the next new exploration, never on note switches", async () => {
  const disk = adapter();
  const first = await open(disk);
  const { id } = await complete(first);
  const list = disk.list;
  disk.list = async () => { disk.list = list; throw new Error("busy"); };
  const app = await open(disk);
  app.switch("Other.md");
  app.switch(path);
  assert.equal(app.store.get(id), undefined);
  await complete(app);
  assert.equal(app.chips().length, 1);
  assert.equal(app.store.get(id).body, null);
});

test("a partial index cannot give a deletion count even when some explorations are known", async () => {
  const disk = adapter(), first = await open(disk);
  const known = await complete(first, true), hidden = await complete(first, true);
  disk.files.delete(index);
  const read = disk.read;
  disk.read = async function(name) {
    if (name === file(hidden.id)) throw new Error("busy");
    return read.call(this, name);
  };
  const app = await open(disk);
  assert.ok(app.store.get(known.id));
  assert.equal(await app.storage.countForSession("s"), null);
  assert.equal(await app.storage.countForSession("other"), null);
  disk.read = read;
  await app.storage.forgetSession("s");
  assert.ok(!disk.files.has(file(known.id)) && !disk.files.has(file(hidden.id)));
  assert.equal(await app.storage.countForSession("s"), 0);
});

test("session deletion retries partial reconstruction and does not retry damaged logs forever", async () => {
  const disk = adapter();
  const first = await open(disk);
  const note = await complete(first);
  const sidebar = await complete(first, true);
  disk.files.delete(index);
  disk.files.set(file(note.id), "broken\n");
  const read = disk.read;
  disk.read = async function(name) {
    if (name === file(sidebar.id)) { disk.read = read; throw new Error("busy"); }
    return read.call(this, name);
  };
  const app = await open(disk);
  assert.equal(app.store.get(sidebar.id), undefined);
  await app.storage.forgetSession("s");
  assert.equal(disk.files.has(file(sidebar.id)), false);
  const lists = disk.lists;
  await app.storage.forgetSession("other");
  assert.equal(disk.lists, lists);
  assert.ok(disk.files.has(file(note.id)));
});

test("reactivation never mounts older history while the failed queue is pending", async () => {
  const disk = adapter();
  const app = await open(disk);
  const { id, popup } = await complete(app);
  const append = disk.append;
  disk.append = async () => { throw new Error("full"); };
  draft(popup, "First", true);
  await until(() => !popup.running() && app.notices.length);
  app.disable();
  const next = await open(disk, { shared: app });
  next.notices.length = 0;
  click(next.chips()[0]);
  await until(() => !next.store.get(id).body?.loading);
  assert.equal(next.entries().length, 0);
  assert.deepEqual(next.notices, [t("en", "explore.saveFailed")]);
  disk.append = append;
  click(next.chips()[0]);
  await until(() => next.entries().length);
  const resumed = next.entries()[0].popup;
  assert.equal(resumed.snapshot().history.turns[1].status, "completed");
  draft(resumed, "Second", true);
  await until(() => !resumed.running());
  await next.saved(id);
  const again = await open(disk);
  click(again.chips()[0]);
  await until(() => again.entries().length);
  assert.deepEqual(again.entries()[0].popup.snapshot().history.turns.map(turn => turn.text), ["Frozen", "First", "Second"]);
});

test("closing a card reaches its own log while another card's append is blocked", async () => {
  const disk = adapter();
  const app = await open(disk);
  const a = await complete(app), b = await complete(app);
  const gate = Promise.withResolvers(), append = disk.append;
  disk.append = async (name, text) => { await gate.promise; return append(name, text); };
  draft(a.popup, "Waiting");
  app.delayed();
  click(control(b.popup, "x"));
  try { await until(() => !disk.files.has(file(b.id))); }
  finally { gate.resolve(); }
  await app.saved(a.id);
});

test("clear snapshots the directory before waiting on an older index write", async () => {
  const disk = adapter(), gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const app = await open(disk);
  const write = disk.write;
  disk.write = async (name, text) => {
    if (name === index) { entered.resolve(); await gate.promise; }
    return write(name, text);
  };
  const old = app.ask();
  await entered.promise;
  const clear = app.storage.clear();
  const next = app.addWindow().ask();
  await until(() => !next.popup.running() && !app.log.hasPending(next.id));
  gate.resolve();
  await clear;
  assert.ok(!disk.files.has(file(old.id)));
  assert.ok(disk.files.has(file(next.id)));
  draft(next.popup, "New", true);
  await until(() => !next.popup.running());
  await app.saved(next.id);
  assert.equal(kinds(disk, next.id, "turn/finished").length, 2);
});

test("failed listing still clears known explorations and sessions", async () => {
  const disk = adapter();
  const app = await open(disk);
  const { id } = await complete(app);
  const sessionsDirectory = "plugin/quick-ask/sessions";
  const session = sessionsDirectory + "/a.jsonl";
  disk.files.set(session, "session");
  const list = disk.list;
  disk.list = function(name) {
    return name === sessionsDirectory ? list.call(this, name) : Promise.reject(new Error("busy"));
  };
  const result = await clearQuickAskData({ pluginData: app.environment.pluginData, explorations: app.storage, sessionsDirectory });
  assert.ok(result.removed.includes(file(id)) && result.removed.includes(session));
  assert.equal(disk.files.size, 0);
});

test("a failed deletion and failed marker do not skip another ID or report a save failure", async () => {
  const disk = adapter();
  const app = await open(disk);
  const a = await complete(app, true), b = await complete(app, true);
  const remove = disk.remove, write = disk.write;
  disk.remove = async name => { if (name === file(a.id)) throw new Error("busy"); return remove(name); };
  disk.write = async (name, text) => { if (name.endsWith(".delete")) throw new Error("full"); return write(name, text); };
  await app.storage.forgetSession("s");
  assert.ok(!disk.files.has(file(b.id)));
  assert.deepEqual(app.notices, ["This exploration couldn't be deleted from disk. It will be retried the next time Quick Ask is enabled."]);
  disk.remove = remove;
  app.disable();
  await open(disk, { shared: app });
  assert.ok(!disk.files.has(file(a.id)));
});

test("cache writes are silent and missing or damaged bodies explain why the card cannot open", async () => {
  const disk = adapter(), write = disk.write;
  disk.write = async (name, text) => {
    if (name === index) throw new Error("full");
    return write(name, text);
  };
  const app = await open(disk);
  const { id, popup } = app.ask();
  await until(() => !popup.running() && !app.log.hasPending(id));
  assert.deepEqual(app.notices, []);
  disk.write = write;
  const next = await open(disk);
  const raw = disk.files.get(file(id));
  disk.files.delete(file(id));
  click(next.chips()[0]);
  await until(() => next.notices.length);
  assert.equal(next.notices[0], "This exploration can't be opened. Its file is damaged or missing.");
  disk.files.set(file(id), raw);
  assert.ok((await next.store.inspect(id)).snapshot);
  disk.files.set(file(id), "broken\n");
  click(next.chips()[0]);
  await until(() => next.notices.length === 2);
  assert.equal(next.notices[1], next.notices[0]);
});

test("future explorations explain read-only questions, suggestion requests and retries", async () => {
  for (const stopped of [false, true]) {
    const disk = adapter();
    const app = await open(disk);
    const { id } = await complete(app);
    const data = records(disk, id);
    const { declaration } = require("../src/quick-ask/session-format");
    if (stopped) data.splice(data.findIndex(record => record.kind === "turn/started"));
    else delete data.find(record => record.kind === "turn/finished").payload.suggestions;
    data.push(declaration(data.length - 1, null, "future"));
    const raw = data.map(record => JSON.stringify(record) + "\n").join("");
    disk.files.set(file(id), raw);
    const next = await open(disk);
    click(next.chips()[0]);
    await until(() => next.entries().length);
    const { popup } = next.entries()[0];
    if (stopped) click(find(popup.root, "exploration-actions")[0].children.find(el => el.icon === "rotate-ccw"));
    else {
      draft(popup, "Question", true);
      click(find(popup.root, "exploration-suggestion-retry")[0]);
    }
    assert.deepEqual(next.notices, Array(stopped ? 1 : 2).fill("This exploration uses features from a newer Quick Ask, so this version can only show it. Update Quick Ask to continue."));
    assert.equal(next.requests.length, 0);
    assert.equal(disk.files.get(file(id)), raw);
  }
});

test("continuous typing saves the latest draft at the first deadline", async () => {
  const disk = adapter();
  const app = await open(disk);
  const { popup, id } = await complete(app);
  let scheduled = 0;
  const delay = app.environment.scheduler.delay;
  app.environment.scheduler.delay = (ms, fn) => { scheduled++; return delay(ms, fn); };
  for (const text of ["a", "ab", "abc"]) draft(popup, text);
  assert.equal(scheduled, 1);
  app.delayed();
  await app.saved(id);
  assert.equal(kinds(disk, id, "exploration/view").at(-1).payload.nodes[0].draft, "abc");
});

test("minimizing puts a card ahead of restored cards even when its body is suspended", async () => {
  const disk = adapter();
  const first = await open(disk);
  const old = await complete(first);
  const app = await open(disk);
  const fresh = await complete(app);
  click(control(fresh.popup, "minus"));
  click(app.chips().at(-1));
  assert.equal(fresh.card.minimized, false);
  click(control(fresh.popup, "minus"));
  const other = app.addWindow();
  app.close();
  assert.ok(app.store.get(fresh.id).body.snapshot);
  click(other.chips().at(-1));
  assert.equal(other.entries()[0].id, fresh.id);
  assert.equal(app.store.get(old.id).body, null);
});

test("the least recently used body goes first, even when its answer just arrived", async () => {
  const pending = Promise.withResolvers();
  const app = await open(adapter(), { budget: 25000, read: () => "a".repeat(10000),
    fetch: (_, n) => n === 1 ? pending.promise : response() });
  const a = app.ask();
  await until(() => app.requests.length);
  click(control(a.popup, "minus"));
  const b = await complete(app);
  click(control(b.popup, "minus"));
  pending.resolve(response());
  await app.saved(a.id);
  await until(() => !a.popup.running());
  assert.equal(a.card.body.entry, a);
  const c = await complete(app);
  await until(() => !a.card.body);
  assert.equal(b.card.body.entry, b);
  assert.equal(c.card.body.entry, c);
  assert.equal(a.card.unread, true);
  assert.ok(app.chips()[0].parentNode.classList.contains("is-unread"));
  click(app.chips()[0]);
  await until(() => a.card.body?.entry && !b.card.body);
  assert.equal(a.card.unread, false);
  assert.equal(b.card.body, null);
  assert.equal(app.requests.length, 3);
});

test("activation updates recency independently of tray order", async () => {
  const app = await open(adapter(), { budget: 25000, read: () => "文".repeat(3300) });
  const a = await complete(app), b = await complete(app);
  a.popup.root.dispatchEvent({ type: "pointerdown" });
  click(control(a.popup, "minus"));
  click(control(b.popup, "minus"));
  await complete(app);
  await until(() => !b.card.body);
  assert.equal(a.card.body.entry, a);
});

test("visible and pinned panels may exceed budget and keep asking until hidden", async () => {
  const app = await open(adapter(), { budget: 1 });
  const a = await complete(app);
  click(control(a.popup, "pin"));
  app.switch("B.md");
  const b = await complete(app);
  draft(a.popup, "Follow up", true);
  await until(() => !a.popup.running());
  await app.saved(a.id);
  assert.equal(app.entries().length, 2);
  assert.equal(a.shown, true);
  assert.equal(app.requests.length, 3);
  assert.deepEqual(app.notices, []);
  click(control(a.popup, "minus"));
  await until(() => !a.card.body);
  assert.equal(b.card.body.entry, b);
  assert.equal(app.chips().length, 1);
  app.switch(path);
  assert.equal(app.chips().length, 1);
  app.switch("C.md");
  click(app.chips()[0]);
  await until(() => a.card.body?.entry);
  const reopened = a.card.body.entry;
  assert.equal(reopened.source.path, path);
  assert.equal(control(reopened.popup, "pin").getAttribute("aria-pressed"), "true");
  assert.equal(reopened.card.away, true);
  assert.equal(app.doc.activeElement, reopened.popup.root);
  assert.equal(app.requests.length, 3);
  click(control(reopened.popup, "pin"));
  await until(() => !a.card.body);
  assert.equal(app.chips().length, 0);
});

test("an inactive branch protects the body through the separate suggestion request", async () => {
  const answerGate = Promise.withResolvers(), suggestions = Promise.withResolvers();
  const disk = adapter();
  const app = await open(disk, { budget: 1, fetch: (_, n) =>
    n === 1 ? response() : n === 2 ? answerGate.promise : suggestions.promise });
  const { id, card, popup } = await complete(app);
  draft(popup, "Background", true);
  click(find(popup.root, "exploration-crumbs")[0].firstChild);
  click(control(popup, "minus"));
  await until(() => app.requests.length === 2);
  await app.saved(id);
  assert.equal(card.body.entry.popup, popup);
  answerGate.resolve(response("Plain answer"));
  await until(() => app.requests.length === 3);
  await app.saved(id);
  assert.equal(card.body.entry.popup, popup);
  assert.equal(popup.running(), false);
  suggestions.resolve(response('["X?", "Y?", "Z?"]'));
  await until(() => !card.body);
  assert.deepEqual(kinds(disk, id, "exploration/suggestions")[0].payload.suggestions, ["X?", "Y?", "Z?"]);
  assert.equal(card.unread, true);
});

test("reopening while the view is being written prevents release, and a failed view stays resident", async () => {
  const disk = adapter(), gate = Promise.withResolvers();
  const app = await open(disk, { budget: 1 });
  const { id, card, popup } = await complete(app);
  const append = disk.append;
  disk.append = async (...args) => { await gate.promise; return append(...args); };
  draft(popup, "Still editing");
  click(control(popup, "minus"));
  await tick();
  assert.equal(app.log.hasPending(id), true);
  click(app.chips()[0]);
  gate.resolve();
  await app.saved(id);
  assert.equal(card.body.entry.popup, popup);
  disk.append = async () => { throw new Error("full"); };
  draft(popup, "Latest draft");
  click(control(popup, "minus"));
  await until(() => app.notices.length);
  assert.equal(card.body.entry.popup, popup);
  disk.append = append;
  click(app.chips()[0]);
  click(control(popup, "minus"));
  await until(() => !card.body);
  assert.equal(kinds(disk, id, "exploration/view").at(-1).payload.nodes[0].draft, "Latest draft");
});

test("returning reloads open panels in their old stack without focus or requests, even after a stale read", async () => {
  const disk = adapter();
  const app = await open(disk, { budget: 1 });
  const baseline = app.listeners.size;
  const a = await complete(app), b = await complete(app);
  draft(a.popup, "Branch", true);
  await until(() => !a.popup.running());
  draft(a.popup, "Next question");
  a.popup.moveBy(23, 31);
  // The answer may still be rendering, when only a reader's scroll counts.
  const content = find(a.popup.root, "exploration-content")[0];
  content.dispatchEvent({ type: "wheel", deltaY: 1 });
  content.scrollTop = 89;
  click(find(a.popup.root, "exploration-tree-toggle")[0]);
  click(find(a.popup.root, "exploration-tree-node")[1], { ctrlKey: true });
  find(a.popup.root, "exploration-tree")[0].scrollTop = 75;
  const previous = a.popup.snapshot();
  const stack = [a, b].map(entry => entry.popup.root.style.zIndex);
  assert.ok(Number(stack[0]) > Number(stack[1]));
  app.note.contentEl.focus();
  app.switch("Away.md");
  await until(() => !a.card.body && !b.card.body);
  const other = app.addWindow();
  assert.equal(other.chips().length, 0);
  disk.gate = Promise.withResolvers();
  disk.reads.length = 0;
  app.switch(path);
  app.switch(path);
  await until(() => disk.reads.length === 2);
  app.switch("Away.md");
  disk.gate.resolve();
  await until(() => !a.card.body && !b.card.body);
  assert.equal(app.entries().length, 0);
  for (let i = 0; i < 3; i++) {
    assert.equal(app.listeners.size, baseline);
    assert.equal(find(app.doc, "exploration").length, 0);
    assert.equal(app.store.listSaved().length, 0);
    app.switch(path);
    await until(() => app.entries().length === 2);
    const panels = [a, b].map(({ card }) => card.body.entry.popup);
    assert.deepEqual(panels.map(popup => popup.root.style.zIndex), stack);
    assert.equal(app.doc.activeElement, app.note.contentEl);
    assert.equal(app.requests.length, 3);
    assert.equal(app.chips().length, 0);
    const restored = panels[0].snapshot();
    assert.equal(restored.history.activeId, 1);
    assert.equal(restored.history.turns[1].draft, "Next question");
    assert.equal(restored.history.turns[1].scroll, 89);
    assert.deepEqual(restored.geometry, previous.geometry);
    assert.deepEqual(restored.selectedIds, [1]);
    assert.equal(restored.treeOpen, true);
    assert.equal(find(panels[0].root, "exploration-tree")[0].scrollTop, 75);
    app.switch("Away.md");
    await until(() => !a.card.body && !b.card.body);
    assert.ok(panels.every(panel => !panel.root.isConnected));
  }
});

test("session changes reload expanded panels only, preserving drawer cards", async () => {
  const app = await open(adapter(), { budget: 1 });
  const a = await complete(app, true), b = await complete(app, true);
  click(control(b.popup, "minus"));
  app.sidebar.controller.activeSessionId = "away";
  app.registration.sessionsChanged();
  await until(() => !a.card.body && !b.card.body);
  app.sidebar.containerEl.focus();
  app.sidebar.controller.activeSessionId = "s";
  app.registration.sessionsChanged();
  await until(() => app.entries().length === 1);
  assert.equal(app.entries()[0].id, a.id);
  assert.equal(app.doc.activeElement, app.sidebar.containerEl);
  assert.equal(b.card.body, null);
  click(find(app.doc, "explore-handle")[0]);
  click(app.cards().find(card => !card.parentNode.classList.contains("is-current")));
  await until(() => app.entries().length === 2);
  assert.equal(app.requests.length, 2);
});

test("a closed popout releases its snapshot under pressure only after saving", async () => {
  const disk = adapter(), gate = Promise.withResolvers();
  const app = await open(disk, { budget: 1 });
  const other = app.addWindow();
  const { id, card, popup } = other.ask();
  await until(() => !popup.running());
  await app.saved(id);
  const append = disk.append;
  disk.append = async (...args) => { await gate.promise; return append(...args); };
  draft(popup, "From the popout");
  other.close();
  await tick();
  assert.ok(card.body.snapshot);
  assert.equal(card.doc, null);
  gate.resolve();
  await until(() => !card.body);
  click(app.chips()[0]);
  await until(() => app.entries().length);
  assert.equal(app.entries()[0].popup.snapshot().history.turns[0].draft, "From the popout");
  assert.equal(app.requests.length, 1);
});

test("eviction saves the latest hidden scroll before releasing and rechecks after the write", async () => {
  const disk = adapter(), gate = Promise.withResolvers();
  const app = await open(disk, { budget: 15000, read: () => "x".repeat(10000) });
  const { card, popup, id } = await complete(app);
  click(control(popup, "minus"));
  await app.saved(id);
  const content = find(popup.root, "exploration-content")[0];
  content.scrollTop = 231;
  content.dispatchEvent({ type: "scroll" });
  const append = disk.append;
  disk.append = async (name, text) => {
    if (name === file(id)) await gate.promise;
    return append(name, text);
  };
  const second = app.ask();
  await until(() => app.log.hasPending(id));
  assert.equal(card.body.entry.popup, popup);
  click(app.chips()[0]);
  gate.resolve();
  await app.saved(id);
  await app.saved(second.id);
  assert.equal(card.body.entry.popup, popup);
  assert.equal(kinds(disk, id, "exploration/view").at(-1).payload.nodes[0].scroll, 231);
  click(control(popup, "minus"));
  await until(() => !card.body);
});

test("eviction keeps the newer answer and draft when the saved log is replaced or missing", async () => {
  for (const missing of [false, true]) {
    const disk = adapter();
    const app = await open(disk, { budget: 1 });
    const { id, card, popup } = await complete(app);
    const old = disk.files.get(file(id));
    draft(popup, "Follow up", true);
    await until(() => !popup.running());
    draft(popup, "Important draft");
    app.delayed();
    await app.saved(id);
    if (missing) disk.files.delete(file(id));
    else disk.files.set(file(id), old);
    app.switch("Away.md");
    await until(() => !card.body || app.notices.length);
    assert.deepEqual(app.notices, [t("en", "explore.saveFailed")]);
    app.switch(path);
    assert.equal(card.body.entry.popup, popup);
    const turn = popup.snapshot().history.turns[1];
    assert.equal(turn.answer, "Answer");
    assert.equal(turn.draft, "Important draft");
    app.switch("Away.md");
    await tick();
    assert.equal(app.notices.length, 1);
    assert.equal(disk.files.get(file(id)), missing ? undefined : old);
  }
});

test("revision verification rechecks a reopened panel and a late scroll before release", async () => {
  const disk = adapter(), app = await open(disk, { budget: 1 });
  const { card, id, popup } = await complete(app);
  for (const reopen of [true, false]) {
    disk.gate = Promise.withResolvers();
    disk.reads.length = 0;
    app.switch("Away.md");
    await until(() => disk.reads.includes(file(id)));
    if (reopen) app.switch(path);
    else {
      const content = find(popup.root, "exploration-content")[0];
      content.scrollTop = 152;
      content.dispatchEvent({ type: "scroll" });
    }
    disk.gate.resolve();
    if (reopen) {
      await app.log.readSummary(id);
      assert.equal(card.body.entry.popup, popup);
    } else {
      await until(() => !card.body);
      assert.equal(kinds(disk, id, "exploration/view").at(-1).payload.nodes[0].scroll, 152);
    }
  }
});

test("an index retry cannot adopt a synced draft as the revision of an open body", async () => {
  const disk = adapter(), first = await open(disk);
  const a = await complete(first), b = await complete(first);
  disk.files.delete(index);
  const read = disk.read;
  disk.read = async function(name) {
    if (name === file(b.id)) { disk.read = read; throw new Error("busy"); }
    return read.call(this, name);
  };
  const app = await open(disk);
  assert.equal(app.chips().length, 1);
  click(app.chips()[0]);
  await until(() => app.entries().length);
  const { popup } = app.entries()[0];
  const remote = createExplorationLog(app.environment);
  const { snapshot } = await remote.read(a.id);
  snapshot.history.turns[0].draft = "Remote draft";
  await remote.saveView(a.id, snapshot);
  const synced = disk.files.get(file(a.id));
  await complete(app);
  assert.ok(app.store.get(b.id));
  popup.moveBy(8, 9);
  app.delayed();
  await until(() => app.notices.length || !app.log.hasPending(a.id));
  assert.deepEqual(app.notices, [t("en", "explore.saveFailed")]);
  assert.equal(disk.files.get(file(a.id)), synced);
  assert.equal(app.log.hasPending(a.id), true);
});

test("the reasoning pane regains its own offset after delayed Markdown rendering", async () => {
  const app = await open(adapter(), { budget: 1, fetch: () => response("<think>" + "x".repeat(5000) + "</think>" + answer) });
  // Supply the nested disclosure lookup and render timer for this offline view.
  const ui = app.environment.ui, create = ui.createEl;
  ui.createEl = (...args) => {
    const el = create(...args);
    if (el.classList.contains("scholar-quick-ask-process")) {
      el.querySelector = selector => selector === "details" ? find(el, "reasoning")[0] : null;
    }
    return el;
  };
  const { card, popup } = await complete(app);
  const process = find(popup.root, "process")[0];
  process.open = true;
  process.dispatchEvent({ type: "toggle" });
  find(process, "reasoning")[0].open = true;
  find(process, "process-body")[0].scrollTop = 285;
  app.switch("Away.md");
  await until(() => !card.body);
  const gate = Promise.withResolvers(), rendering = Promise.withResolvers();
  app.doc.defaultView.setTimeout = setTimeout;
  app.doc.defaultView.clearTimeout = clearTimeout;
  ui.renderMarkdown = async el => {
    if (el.classList.contains("scholar-quick-ask-reasoning-text")) {
      rendering.resolve();
      await gate.promise;
    }
  };
  app.switch(path);
  await until(() => card.body?.entry);
  const restored = find(card.body.entry.popup.root, "process")[0];
  const reasoning = find(restored, "reasoning")[0];
  assert.ok(restored.open && reasoning.open);
  const body = find(restored, "process-body")[0];
  reasoning.dispatchEvent({ type: "toggle" });
  await rendering.promise;
  body.scrollTop = 0; // The empty pane cannot scroll yet.
  gate.resolve();
  await until(() => body.scrollTop === 285);
  assert.equal(app.requests.length, 1);
});

test("automatic read failure leaves a clickable card and layout changes never retry it", async () => {
  for (const sidebar of [false, true]) {
    const disk = adapter(), app = await open(disk, { budget: 1 });
    const { id, card } = await complete(app, sidebar);
    function show(visible) {
      if (!sidebar) return app.switch(visible ? path : "Away.md");
      app.sidebar.controller.activeSessionId = visible ? "s" : "away";
      app.registration.sessionsChanged();
    }
    show(false);
    await until(() => !card.body);
    const read = disk.read;
    let attempts = 0;
    disk.read = async function(name) {
      if (name === file(id) && ++attempts === 1) throw new Error("busy");
      return read.call(this, name);
    };
    show(true);
    await until(() => app.notices.length && !card.body);
    assert.equal(card.minimized, true);
    for (let n = 0; n < 3; n++) app.events["layout-change"]();
    await tick();
    assert.equal(attempts, 1);
    if (sidebar) click(find(app.doc, "explore-handle")[0]);
    const cards = sidebar ? app.cards() : app.chips();
    assert.equal(cards.length, 1);
    click(cards[0]);
    await until(() => card.body?.entry);
    assert.equal(attempts, 2);
    assert.equal(app.requests.length, 1);
  }
});

test("beta sidebar logs never mask other explorations, even with a matching cached size", async () => {
  const disk = adapter();
  const first = await open(disk);
  const old = await complete(first, true);
  const other = await complete(first, true);
  const note = await complete(first);
  const records = disk.files.get(file(old.id)).trim().split("\n").map(JSON.parse);
  for (const record of records) {
    if (record.kind === "exploration/source") record.payload = { kind: "sidebar", sessionId: "s",
      messageKey: "a:assistant", conversation: "<conversation>beta</conversation>", selection: "<selection/>" };
    if (record.kind === "exploration/asked") delete record.payload.additions;
  }
  const original = records.map(record => JSON.stringify(record) + "\n").join("");
  disk.files.set(file(old.id), original);
  const cached = JSON.parse(disk.files.get(index));
  const summary = cached.find(card => card.id === old.id);
  summary.size = (await disk.stat(file(old.id))).size;
  disk.files.set(index, JSON.stringify(cached));
  const listed = await open(disk);
  const card = listed.store.get(old.id);
  assert.equal(card.sessionId, "s");
  await listed.store.restore(old.id, listed.doc, () => assert.fail("beta body opened"));
  assert.deepEqual(listed.notices, [t("en", "explore.openFailed")]);
  assert.equal(disk.files.get(file(old.id)), original);
  disk.files.delete(index);
  const rebuilt = await open(disk);
  assert.equal(rebuilt.store.get(old.id), undefined);
  for (const next of [listed, rebuilt]) {
    assert.equal(next.store.get(other.id).sessionId, "s");
    assert.equal(next.store.get(note.id).path, path);
    assert.equal(disk.files.get(file(old.id)), original);
  }
  await listed.storage.discard([card]);
  assert.equal(disk.files.has(file(old.id)), false);
  assert.equal(listed.store.get(old.id), undefined);
});

test("a failed sidebar read retries after restart and freezes the new title without reading it as a file", async () => {
  const disk = adapter();
  const first = await open(disk, { readRecords() { throw new Error("unavailable"); } });
  first.doc.createRange = () => ({
    selectNodeContents() {}, setEnd() {}, setStart() { this.after = true; },
    toString() { return this.after ? " conversation" : ""; },
  });
  const { id } = await complete(first, true);
  const pending = kinds(disk, id, "exploration/source")[0].payload;
  assert.equal(pending.frozen, false);
  assert.equal(pending.text, "Frozen");
  assert.equal(first.requests.length, 0);
  const reads = [];
  const read = name => reads.push(name);
  async function restore(options) {
    const app = await open(disk, { ...options, read });
    click(find(app.doc, "explore-handle")[0]);
    click(app.cards()[0]);
    await until(() => app.entries().length);
    return { app, popup: app.entries()[0].popup };
  }
  const { app, popup } = await restore({ title: "Not a path: <Test>" });
  click(find(popup.root, "exploration-actions")[0].children.find(el => el.icon === "rotate-ccw"));
  await until(() => !popup.running());
  await app.saved(id);
  const asks = kinds(disk, id, "exploration/asked");
  assert.equal(asks.length, 2);
  assert.equal(asks[0].payload.additions, undefined);
  const [file, selection] = asks[1].payload.additions;
  assert.equal(file.path, "Not a path: <Test>");
  assert.equal(selection.path, file.path);
  assert.match(file.text, /> Frozen conversation/);
  assert.deepEqual(selection, { kind: "selection", path: file.path, text: "Frozen", from: null, to: null,
    startLine: 1, startColumn: null, startUnit: null, lineOrigin: "callout" });
  const reopened = await restore({ title: "Renamed.md", readRecords() { reads.push("session"); } });
  draft(reopened.popup, "More?", true);
  await until(() => !reopened.popup.running());
  await reopened.app.saved(id);
  assert.deepEqual(reopened.app.requests[0].input.slice(0, 4), app.requests[0].input);
  assert.match(JSON.stringify(app.requests[0]), /Not a path: &lt;Test&gt;/);
  assert.deepEqual(reads, []);
  assert.equal(records(disk, id).flatMap(r => r.payload?.additions ?? []).length, 2);
});

test("a later budget check retries failed verification without repeating the notice", async () => {
  const disk = adapter(), app = await open(disk, { budget: 1 });
  const { card, id } = await complete(app);
  const read = disk.read;
  let failures = 0;
  disk.read = async function(name) {
    if (name === file(id)) {
      failures++;
      throw new Error("busy");
    }
    return read.call(this, name);
  };
  app.switch("Away.md");
  await until(() => app.notices.length);
  assert.ok(card.body);
  assert.equal(app.log.hasPending(id), false);
  const first = failures;
  app.store.trim();
  await tick();
  assert.ok(failures > first);
  assert.deepEqual(app.notices, [t("en", "explore.saveFailed")]);
  assert.ok(card.body);
  disk.read = read;
  app.store.trim();
  await until(() => !card.body);
});

test("the exploration list waits for the index before the first sidebar opens", async () => {
  const disk = adapter(), first = await open(disk);
  const { id } = await complete(first, true);
  disk.files.delete(index);
  disk.reads.length = 0;
  disk.gate = Promise.withResolvers();
  const starting = open(disk, { noSidebar: true });
  await until(() => disk.reads.includes(file(id)));
  disk.gate.resolve();
  const app = await starting;
  const [item] = app.explorations().list();
  assert.equal(item.id, id);
  assert.equal(item.currentSession, false);
  assert.equal(item.sourceName, "Session");
});

test("drawer lists summaries in log time order without reading bodies, files or layout", async () => {
  const disk = adapter(), first = await open(disk);
  const note = await complete(first), session = await complete(first, true);
  await open(disk); // Reconcile the cached sizes.
  const cached = JSON.parse(disk.files.get(index));
  cached.find(item => item.id === note.id).lastUsed = 999;
  disk.files.set(index, JSON.stringify(cached));
  disk.times = new Map([[file(note.id), 12], [file(session.id), 23]]);
  disk.reads.length = 0;
  const options = { title: "Renamed", now: 34 };
  const app = await open(disk, options);
  const drawer = app.explorations();
  assert.deepEqual(disk.reads, [index]);
  const [a, b] = drawer.list();
  assert.deepEqual({ ...a }, { id: session.id, title: "Frozen", path: null, sessionId: "s", sourceKind: "sidebar",
    sourceName: "Renamed", missing: false, currentSession: true, lastUsed: 23, unread: false, running: false, open: false });
  assert.deepEqual({ ...b }, { id: note.id, title: "Frozen", path, sessionId: undefined, sourceKind: "note",
    sourceName: "A", missing: false, currentSession: false, lastUsed: 12, unread: false, running: false, open: false });
  await drawer.open(session.id);
  assert.equal(drawer.list()[0].open, true);
  assert.equal(app.store.get(session.id).pinned, false);
  await drawer.open(note.id);
  assert.equal(drawer.list()[1].open, true);
  const card = app.store.get(note.id);
  assert.equal(card.pinned, false);
  draft(card.body.entry.popup, "New draft");
  app.delayed();
  await app.saved(note.id);
  assert.equal(drawer.list()[0].id, note.id);
  assert.equal(drawer.list()[0].lastUsed, 34);
  options.title = "Newest";
  app.sidebar.controller.activeSessionId = "other";
  app.registration.sessionsChanged();
  for (let i = 0; i < 400; i++) app.store.add({ id: String(i), title: "More", path: "B.md", lastUsed: i + 100 });
  for (const method of ["read", "stat", "exists", "list"]) disk[method] = () => assert.fail(method);
  app.sidebar.containerEl.getBoundingClientRect = () => assert.fail("layout");
  card.body.entry.popup.snapshot = () => assert.fail("snapshot");
  const list = drawer.list();
  assert.equal(list.length, 402);
  assert.equal(list[0].id, "399");
  assert.equal(list.at(-1).sourceName, "Newest");
  assert.equal(list.at(-1).currentSession, false);
});

test("drawer retries and saves frozen material with a missing note, hidden session or closed sidebar", async () => {
  for (const source of ["missing", "hidden", "closed"]) {
    const disk = adapter(), first = await open(disk);
    const { id, popup } = await complete(first, source !== "missing");
    first.environment.network.fetch = () => new Promise(() => {});
    draft(popup, "Interrupted", true);
    await first.saved(id);
    const reads = [];
    const app = await open(disk, { read: name => reads.push(name), readRecords: () => reads.push("session") });
    app.switch("Renamed.md");
    app.notes.delete(path);
    if (source === "closed") app.sidebar.containerEl.remove();
    else app.sidebar.controller.activeSessionId = "other";
    app.registration.sessionsChanged();
    const drawer = app.explorations();
    assert.equal(drawer.list()[0].missing, source === "missing");
    assert.equal(drawer.list()[0].currentSession, false);
    await drawer.open(id);
    const entry = app.entries()[0];
    assert.ok(entry.shown && entry.card.pinned);
    assert.equal(app.requests.length, 0);
    assert.equal(entry.popup.snapshot().history.turns[1].status, "stopped");
    click(find(entry.popup.root, "exploration-actions")[0].children.find(el => el.icon === "rotate-ccw"));
    await until(() => !entry.popup.running());
    draft(entry.popup, "More?", true);
    await until(() => !entry.popup.running());
    await app.saved(id);
    assert.deepEqual(reads, []);
    assert.equal(app.requests.length, 2);
    for (const request of app.requests) assert.match(JSON.stringify(request), source === "missing" ? /Frozen note/ : /Frozen conversation/);
    click(control(entry.popup, "minus"));
    assert.equal(entry.card.pinned, false);
    assert.equal(app.chips().length, 0);
    const saved = await app.log.read(id);
    assert.equal(saved.snapshot.history.turns[2].answer, "Answer");
    if (source === "missing") assert.equal(saved.source.path, path);
  }
});

test("drawer pins are temporary, manual pins still travel, and unpinning away minimizes", async () => {
  const app = await open(adapter());
  const { id, popup, card } = await complete(app);
  const drawer = app.explorations();
  const pin = control(popup, "pin"), minus = control(popup, "minus");
  app.switch("Other.md");
  await drawer.open(id);
  assert.equal(pin.getAttribute("aria-pressed"), "true");
  click(minus);
  assert.equal(app.chips().length, 0);
  await drawer.open(id);
  click(pin);
  assert.equal(drawer.list()[0].open, false);
  app.switch(path);
  assert.equal(drawer.list()[0].open, false);
  assert.equal(app.chips().length, 1);
  await drawer.open(id);
  assert.equal(pin.getAttribute("aria-pressed"), "false");
  click(pin);
  app.switch("Other.md");
  click(minus);
  await drawer.open(id);
  click(minus);
  assert.ok(card.pinned);
  assert.equal(app.chips().length, 1);
  await drawer.open(id);
  click(pin);
  assert.ok(card.minimized && !card.pinned);
  assert.equal(app.chips().length, 0);
  await drawer.open(id);
  app.switch(path);
  click(minus);
  assert.equal(card.pinned, false);
  assert.equal(app.chips().length, 1);
  app.switch("Other.md");
  assert.equal(app.chips().length, 0);
});

test("drawer changes follow answer boundaries, unread state and source loss, never text deltas", async () => {
  const gate = Promise.withResolvers(), done = Promise.withResolvers();
  const app = await open(adapter(), { fetch: () => ({ status: 200, body: (async function* () {
    await gate.promise;
    for (let i = 0; i < 12; i++) yield response("part").body[0];
    await done.promise;
    yield* response().body;
  })() }) });
  const drawer = app.explorations();
  const changes = [];
  const unsubscribe = drawer.subscribe(() => changes.push(drawer.list()[0]));
  const { id, popup } = app.ask();
  click(control(popup, "minus"));
  await app.saved(id);
  await tick();
  assert.equal(changes.at(-1).running, true);
  const count = changes.length;
  gate.resolve();
  await until(() => popup.snapshot().history.turns[0].answer.length >= 40);
  assert.equal(changes.length, count);
  done.resolve();
  await until(() => changes.at(-1)?.unread);
  assert.equal(changes.at(-1).running, false);
  await app.saved(id);
  app.notes.delete(path);
  app.events.delete({ path });
  await tick();
  assert.equal(changes.at(-1).missing, true);
  await drawer.open(id);
  assert.ok(changes.at(-1).open && !changes.at(-1).unread);
  unsubscribe();
  const after = changes.length;
  await drawer.delete(id);
  assert.equal(changes.length, after);
});

test("drawer counts across windows and deletes cold, loading and running explorations by id", async () => {
  const disk = adapter(), first = await open(disk);
  const cold = await complete(first, true), loading = await complete(first, true);
  let signal;
  const app = await open(disk, { fetch(init) { signal = init.signal; return new Promise(() => {}); } });
  const drawer = app.explorations();
  const other = app.addWindow();
  const running = other.ask(true);
  await app.saved(running.id);
  assert.equal(await app.storage.countForSession("s"), 3);
  assert.equal(await app.storage.countForSession("other"), 0);
  assert.equal(drawer.list().length, 2);
  disk.reads.length = 0;
  await drawer.delete(cold.id);
  assert.deepEqual(disk.reads, []);
  disk.gate = Promise.withResolvers();
  const opening = drawer.open(loading.id);
  await until(() => disk.reads.length);
  assert.ok(!other.explorations().list().some(item => item.id === loading.id));
  await other.explorations().delete(loading.id);
  assert.ok(disk.files.has(file(loading.id)));
  const deleting = drawer.delete(loading.id);
  disk.gate.resolve();
  await Promise.all([opening, deleting]);
  assert.equal(app.entries().length, 0);
  const second = other.explorations();
  await second.delete(running.id);
  assert.ok(signal.aborted);
  second.subscribe(() => assert.fail("closed window received an update"));
  other.close();
  assert.equal(await app.storage.countForSession("s"), 0);
  assert.equal((await open(disk)).store.listSaved().length, 0);
});

test("a drawer click during automatic restore keeps the single read when the source leaves", async () => {
  const disk = adapter(), app = await open(disk, { budget: 1 });
  const { id, card } = await complete(app, true);
  const drawer = app.explorations();
  function show(sessionId) {
    app.sidebar.controller.activeSessionId = sessionId;
    app.registration.sessionsChanged();
  }
  show("other");
  await until(() => !card.body);
  disk.reads.length = 0;
  disk.gate = Promise.withResolvers();
  show("s");
  await until(() => disk.reads.length);
  const opening = drawer.open(id);
  show("other");
  disk.gate.resolve();
  await opening;
  assert.deepEqual(disk.reads, [file(id)]);
  assert.equal(app.entries().length, 1);
  assert.ok(drawer.list()[0].open && card.autoPinned);
  assert.equal(app.doc.activeElement, card.body.entry.popup.root);
});

test("the sidebar drawer lists every exploration, opens it pinned and deletes it from its menu without asking", async () => {
  const disk = adapter(), first = await open(disk);
  const note = await complete(first), session = await complete(first, true);
  const app = await open(disk, { shared: { notices: [] } });
  const handle = find(app.doc, "explore-handle")[0], { controller } = app.sidebar;
  const states = () => ["has-items", "is-unread", "is-running"].filter(name => handle.classList.contains(name));
  assert.deepEqual(states(), ["has-items"]);
  assert.equal(handle.getAttribute("aria-label"), "Selection explorations: 2");
  app.switch("Other.md");
  app.notes.delete(path);
  app.events.delete({ path });
  assert.equal(app.chips().length, 0);
  const text = name => find(app.doc, "drawer-" + name).map(element => element.textContent);
  click(handle);
  assert.deepEqual(text("heading"), ["This session", "Other explorations"]);
  assert.deepEqual(text("card-source"), ["Session: Session", "Note not found"]);
  // The shown session has none of its own.
  controller.activeSessionId = "other";
  app.registration.sessionsChanged();
  await tick();
  assert.deepEqual(text("heading"), ["All explorations"]);
  assert.deepEqual(states(), ["has-items"]);
  const card = title => find(app.doc, "drawer-card").find(element => find(element, "drawer-card-source")[0].textContent === title);
  click(find(card("Note not found"), "drawer-card-main")[0]);
  assert.equal(handle.getAttribute("aria-expanded"), "false");
  await until(() => app.entries().length === 1);
  assert.ok(app.entries()[0].id === note.id && app.entries()[0].card.pinned);
  // It goes back into the drawer, not into the tray of the note on screen.
  click(control(app.entries()[0].popup, "minus"));
  assert.ok(handle.classList.contains("is-nudged"));
  assert.equal(app.chips().length, 0);
  app.environment.ui.actionMenu = (_, __, entries, onHide) => { onHide(); entries[0].run(); };
  app.environment.ui.confirm = () => assert.fail("asked");
  click(handle);
  click(find(card("Note not found"), "drawer-card-more")[0]);
  await until(() => !app.store.get(note.id) && !disk.files.has(file(note.id)));
  assert.ok(disk.files.has(file(session.id)));
  await app.explorations().delete(session.id);
  assert.deepEqual(states(), []);
  assert.equal(handle.getAttribute("aria-label"), "No explorations yet");
});

test("the handle's accent and arc speak for the shown session only, and minimizing to a note's tray leaves it alone", async () => {
  const done = Promise.withResolvers();
  const app = await open(adapter(), { fetch: () => ({ status: 200, body: (async function* () {
    await done.promise;
    yield* response().body;
  })() }) });
  const handle = find(app.doc, "explore-handle")[0];
  const states = () => ["has-items", "is-unread", "is-running"].filter(name => handle.classList.contains(name));
  function show(sessionId) {
    app.sidebar.controller.activeSessionId = sessionId;
    app.registration.sessionsChanged();
  }
  assert.deepEqual(states(), []);
  const note = app.ask();
  click(control(note.popup, "minus"));
  assert.ok(!handle.classList.contains("is-nudged"));
  assert.deepEqual(states(), ["has-items"]);
  const own = app.ask(true);
  click(control(own.popup, "minus"));
  assert.ok(handle.classList.contains("is-nudged"));
  assert.deepEqual(states(), ["has-items", "is-running"]);
  show("other");
  assert.deepEqual(states(), ["has-items"]);
  done.resolve();
  await until(() => !own.popup.running() && !note.popup.running());
  assert.deepEqual(states(), ["has-items"]);
  show("s");
  assert.deepEqual(states(), ["has-items", "is-unread"]);
  click(handle);
  const cards = find(app.doc, "drawer-card");
  assert.deepEqual(cards.map(card => card.classList.contains("is-unread")), [true, true]);
});

test("the drawer follows the sidebar into another window and leaves nothing behind on unload", async () => {
  const app = await open(adapter());
  await complete(app);
  const other = app.addWindow();
  const { controller } = app.sidebar;
  const idle = app.doc._listeners.pointerdown.length + app.doc._listeners.keydown.length;
  const listening = () => app.doc._listeners.pointerdown.length + app.doc._listeners.keydown.length + (app.doc._listeners.focusin ?? []).length;
  click(find(app.doc, "explore-handle")[0]);
  assert.equal(listening(), idle + 3);
  // Collapsing the sidebar puts the drawer away at once.
  const bounds = app.sidebar.containerEl.getBoundingClientRect;
  app.sidebar.containerEl.getBoundingClientRect = () => ({ width: 0, height: 0 });
  app.registration.sessionsChanged();
  assert.equal(listening(), idle);
  assert.equal(find(app.doc, "drawer").length + find(app.doc, "explore-handle").length, 0);
  app.sidebar.containerEl.getBoundingClientRect = bounds;
  app.registration.sessionsChanged();
  assert.ok(controller.drawer);
  const before = controller.drawer;
  click(find(app.doc, "explore-handle")[0]);
  // The other window takes the view over before this one has let go of it.
  controller.roots.container.ownerDocument = other.doc;
  other.sidebar.controller = controller;
  app.registration.sessionsChanged();
  assert.notEqual(controller.drawer, before);
  assert.ok(controller.roots.header.contains(controller.drawer.handle));
  other.close();
  app.close();
  assert.equal(controller.drawer, null);
  assert.equal(find(controller.roots.header, "explore-handle").length, 0);
});
