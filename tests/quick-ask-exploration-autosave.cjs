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
    async stat(name) { return files.has(name) ? { size: Buffer.byteLength(get(name)) } : null; },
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
  const requests = [], notices = options.shared?.notices ?? [], windows = [], events = {}, timers = new Set();
  const notes = new Set([path]);
  const workspace = {
    on(name, fn) { events[name] = fn; },
    getLeavesOfType: name => windows.map(win => ({ view: name === "markdown" ? win.note : win.sidebar })),
  };
  const owner = { app: { workspace, vault: { on: workspace.on } }, register() {}, registerEvent() {} };
  const environment = {
    pluginData: { pluginDirectory: "plugin", dataAdapter: disk },
    vault: { exists: name => notes.has(name), readText: options.read ?? (() => "Frozen note") },
    secrets: { resolve: () => "offline" },
    network: { async fetch(url, init) {
      requests.push(JSON.parse(init.body));
      return options.fetch ? options.fetch(init, requests.length) : response();
    } },
    scheduler: {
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
  let attach;
  const registration = registerSelectionExploration(owner, {
    storage, environment, settings: () => ({ language: "en", quickAsk: options.settings ?? connection }),
    observeWindowDocuments(_, __, callback) { attach = callback; },
    isEnabled: () => true, explorationDrag: { get: () => null },
    sidebar: { viewType: "sidebar", describe: () => ({ title: "Session", connection,
      readRecords: () => [{ kind: "turn/started", payload: { turnId: "a" } },
        { kind: "turn/finished", payload: { text: "Frozen conversation" } }] }) },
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
    const sidebar = { containerEl: container, controller: { activeSessionId: "s", roots: { container, header },
      setHeaderAccessory(handle) { if (handle && !header.contains(handle)) header.appendChild(handle); } } };
    message.setAttribute("data-quick-ask-message-key", "a:assistant");
    message.closest = selector => selector.includes("message") ? message : null;
    contentEl.closest = selector => selector.includes("markdown") ? contentEl : null;
    const win = {
      doc, note, sidebar, listeners, chips: () => find(doc, "explore-chip-main"),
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
    windows.push(win);
    workspace.activeLeaf = { view: note };
    win.close = attach(doc);
    return win;
  }

  const win = addWindow();
  await storage.start();
  return { ...win, requests, notices, log, notes, events, store, storage, registration, environment, addWindow,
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
  click(second.chips()[0]);
  await until(() => second.entries().length === 2);
  assert.equal(second.entries()[1].id, sidebar.id);
  assert.match(second.entries()[1].popup.snapshot().request.sidebar.conversation, /Frozen conversation/);
  assert.equal(second.requests.length, 0);
  second.sidebar.controller.activeSessionId = "other";
  second.registration.sessionsChanged();
  assert.equal(second.entries()[1].shown, false);
  second.sidebar.controller.activeSessionId = "s";
  second.registration.sessionsChanged();
  assert.equal(second.entries()[1].shown, true);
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
  const actions = find(popup.root, "exploration-actions")[0];
  click(actions.children.find(el => el.icon === "sliders-horizontal"));
  click(actions.children.find(el => el.icon === "rotate-ccw"));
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
  find(a.popup.root, "exploration-content")[0].scrollTop = 89;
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
  click(app.chips()[0]);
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
    assert.equal(app.chips().length, 1);
    click(app.chips()[0]);
    await until(() => card.body?.entry);
    assert.equal(attempts, 2);
    assert.equal(app.requests.length, 1);
  }
});
