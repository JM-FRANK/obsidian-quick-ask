// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDocument } = require("./dom-shim.cjs");
const { locateSource } = require("../src/quick-ask/selection-source-position");
const { createSelectionPopup } = require("../src/quick-ask/selection-popup");
const { freezeConversation } = require("../src/quick-ask/selection-conversation-source");
const { currentSelectionPosition } = require("../src/quick-ask/selection-position");
const { t } = require("../src/quick-ask/i18n");

const unknown = { startLine: null, startColumn: null, startUnit: null, lineOrigin: "capture" };
const text = value => ({ nodeType: 3, textContent: value, length: value.length });

// A rendered block: just enough of an element to read its text and classes.
function block(cls, ...children) {
  const node = { nodeType: 1, isConnected: true, parentElement: null,
    childNodes: children.map(child => typeof child === "string" ? text(child) : child),
    get textContent() { return node.childNodes.map(child => child.textContent).join(""); },
    matches: selector => selector.split(/,\s*/).some(item => item === cls || item === "." + cls),
    closest: selector => node.matches(selector) ? node : node.parentElement?.closest(selector) ?? null,
    contains: other => Boolean(other) && (other === node || node.contains(other.parentElement)),
    querySelectorAll: selector => node.childNodes.filter(child => child.nodeType === 1)
      .flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]),
  };
  for (const child of node.childNodes) if (child.nodeType === 1) child.parentElement = node;
  return node;
}

function locate(body, noteText, passage, position, sidebar) {
  const { passage: marked, place } = locateSource(body, { noteText, rootPosition: position, passage, sidebar },
    (scope, quote) => ({ scope, ...quote }));
  return { marked, place };
}
function selected(note, passage, nth = 0) {
  let from = -1;
  do from = note.indexOf(passage, from + 1); while (nth--);
  return currentSelectionPosition(note, from, from + passage.length);
}

test("a Live Preview selection is found without its Markdown, whichever line breaks the note uses", () => {
  const passage = "when $d_k$ is large, **the [[softmax|function]]** saturates";
  const body = block("body", block("frontmatter", "title: the function"), "\n", block("h", "Scaled"), "\n",
    block("p", "Here, when ", block("math", "d_k"), " is large, the function saturates. Then ", block("math", ""), "."));
  for (const eol of ["\n", "\r\n"]) {
    const note = ["---", "title: the function", "---", "# Scaled", "", `Here, ${passage}. Then $x$.`].join(eol);
    const { marked, place } = locate(body, note, passage, selected(note, passage));
    assert.equal(marked.text, "when d_k is large, the function saturates");
    assert.equal(place, marked);
  }
});

test("the recorded position tells repeated passages apart, even in identical surroundings", () => {
  const note = "- Same line.\n- Same line.\n- Same line.\n\n%% Same line. %%\n\n| a |\n| --- |\n| Same line. |";
  const body = block("body", block("li", "Same line."), "\n", block("li", "Same line."), "\n", block("li", "Same line."), "\n",
    block("td", "a"), "\n", block("td", "Same line."));
  const starts = [0, 11, 22, 35];
  for (const [nth, start] of [[0, 0], [1, 1], [2, 2], [4, 3]]) {
    assert.equal(locate(body, note, "Same line.", selected(note, "Same line.", nth)).marked.offset, starts[start]);
  }
});

test("a passage that occurs once is found where the text beside it renders differently", () => {
  const passage = "central limit theorem";
  const note = `# Theory\n\nThis defines the &ldquo;${passage}&rdquo; in detail.`;
  const body = block("body", block("h1", "Theory"), "\n", block("p", `This defines the \u201c${passage}\u201d in detail.`));
  assert.equal(locate(body, note, passage, selected(note, passage)).marked.text, passage);
});

test("a comment marker inside code hides nothing after it", () => {
  const passage = "central limit theorem";
  const note = `# Simulation\n\n\`\`\`matlab\n%% Setup\nx = 2;\n\`\`\`\n\nThe ${passage} applies, and the ${passage} holds.`;
  const body = block("body", block("h1", "Simulation"), "\n", block("pre", "%% Setup\nx = 2;\n"), "\n",
    block("p", `The ${passage} applies, and the ${passage} holds.`));
  const { marked } = locate(body, note, passage, selected(note, passage, 1));
  assert.equal(body.textContent.slice(marked.offset), `${passage} holds.`);
});

test("a Reading view selection needs a single match, and is never guessed", () => {
  const note = "A **bold** term.\n\nTwice. Twice.";
  const body = block("body", block("p", "A bold term."), "\n", block("p", "Twice. Twice."));
  assert.equal(locate(body, note, "bold term", unknown).marked.text, "bold term");
  assert.deepEqual(locate(body, note, "Twice.", unknown), { marked: null, place: null });
  assert.deepEqual(locate(body, note, "Gone", unknown), { marked: null, place: null });
});

test("a phrase that is unique only in the Markdown is not taken for the selected one", () => {
  const note = "The **central** limit theorem here.\n\nA central limit theorem there.";
  const body = block("body", block("p", "The central limit theorem here."), "\n", block("p", "A central limit theorem there."));
  assert.deepEqual(locate(body, note, "central limit theorem", unknown), { marked: null, place: null });
  // A recorded place that holds other text is no better, but still a place to start from.
  assert.deepEqual(locate(body, note, "central limit theorem", { ...unknown, startLine: 1, startColumn: 0 }),
    { marked: null, place: body.childNodes[0] });
  // With its place recorded, each one is found.
  for (const [passage, nth, offset] of [["**central** limit theorem", 0, 4], ["central limit theorem", 0, 34]]) {
    assert.equal(locate(body, note, passage, selected(note, passage, nth)).marked.offset, offset);
  }
  // An embed's words can be selected in Reading view as well.
  const embedding = block("body", block("p", "One phrase."), "\n", block("internal-embed", "One phrase."));
  assert.equal(locate(embedding, "One phrase.\n\n![[Other]]", "One phrase", unknown).marked, null);
});

test("a long repetitive note is searched in time that grows with its length only", () => {
  const rows = Array.from({ length: 3000 }, (_, i) => i);
  const filler = "Plain words that fill the note. ".repeat(4000);
  const note = `# Symbols\n\n${rows.map(i => `| $x_{${i}}$ | $\\sum_{${i}}$ | real number |`).join("\n")}\n\n$$\nE\n$$\n\n${filler}`;
  const body = block("body", block("h1", "Symbols"), "\n",
    ...rows.flatMap(() => [block("tr", block("math", ""), block("math", ""), "real number"), "\n"]),
    block("math", ""), "\n", block("p", filler));
  const started = performance.now();
  const formula = locate(body, note, "E\n", selected(note, "E\n$$"));
  const frequent = locate(body, note, "real number", selected(note, "real number", 1500));
  const middle = locate(body, note, "words", selected(note, "words", 2000));
  // Comparing every row or phrase with every other takes most of a minute here.
  assert.ok(performance.now() - started < 3000);
  assert.deepEqual(formula, { marked: null, place: body.childNodes[0] });
  assert.equal(frequent.marked, null);
  assert.deepEqual(middle, { marked: null, place: body.childNodes.at(-1) });
});

test("a passage that is not text falls back to the closest line above it, unmarked", () => {
  const note = "First paragraph here.\n\nBefore the formula.\n\n$$\nE = mc^2\n$$\n\nAfter E = mc^2.";
  const body = block("body", block("p", "First paragraph here."), "\n", block("p", "Before the formula."), "\n",
    block("math", ""), "\n", block("p", "After E = mc^2."));
  const { marked, place } = locate(body, note, "E = mc^2", selected(note, "E = mc^2"));
  assert.equal(marked, null);
  assert.equal(place, body.childNodes[2]);
});

test("the same words elsewhere are not marked when the surroundings do not fit", () => {
  const note = "Alpha <b>gone</b> omega.\n\n```query\n```";
  const body = block("body", block("p", "Alpha omega."), "\n", block("p", "Results: gone"));
  assert.equal(locate(body, note, "gone", selected(note, "gone")).marked, null);
});

const turn = (id, question, answer) => [
  { kind: "turn/started", at: "2026-12-26T15:30:12.000Z", payload: { turnId: id } },
  { kind: "item/input", payload: { items: [{ role: "user", content: question }] } },
  { kind: "turn/finished", payload: { turnId: id, text: answer } },
];
const records = [...turn("a", "Why this rotation?", "This rotation helps."),
  ...turn("b", "And then?", "This rotation, then this rotation again.\n\n> [!note] Aside\n> Inner words.")];
function session(messageKey, passage, before = "", after = "") {
  const frozen = freezeConversation(records, { sessionId: "s", messageKey, text: passage, before, after });
  const title = messageKey.startsWith("a:") ? "Why this rotation?" : "And then?";
  const { startLine } = selected(frozen.noteText, `> [!question] ${title}`);
  return { ...frozen, passage, rootPosition: { ...unknown, startLine, lineOrigin: "callout" } };
}
function conversation() {
  const first = block("callout", block("title", "Why this rotation?"), "\n", block("p", "This rotation helps."));
  const inner = block("callout", block("title", "Aside"), "\n", block("p", "Inner words."));
  const second = block("callout", block("title", "And then?"), "\n", block("p", "This rotation, then this rotation again."), "\n", inner);
  return { body: block("body", first, "\n", second), first, second };
}

test("a sidebar passage is looked for in its own callout, with its surroundings", () => {
  const { body, second } = conversation();
  const find = frozen => locate(body, frozen.noteText, frozen.passage, frozen.rootPosition, frozen.sidebar);
  const repeated = find(session("b:assistant", "his rotation", "This rotation, then t", " again."));
  assert.equal(repeated.marked.scope, second);
  assert.equal(repeated.marked.offset, second.textContent.indexOf("this rotation") + 1);
  assert.equal(find(session("b:assistant", "Inner words")).marked.scope, second);
  assert.deepEqual(find(session("b:assistant", "Not there")), { marked: null, place: second });
  assert.deepEqual(find(session("b:assistant", "his rotation")), { marked: null, place: second }, "either of two is a guess");
});

test("a passage selected in rendered text is found with the glyphs of its formulas", () => {
  // MathJax 4 draws glyphs as text, which the selection holds; MathJax 3 has none.
  for (const glyphs of ["𝑒−𝑡/𝑆", ""]) {
    const passage = `falls as\n${glyphs}\nover time`;
    const paragraph = () => block("p", "Recall falls as ", block("math", glyphs), " over time.");
    const callout = block("callout", block("title", "Why?"), "\n", paragraph());
    const frozen = freezeConversation(turn("m", "Why?", "Recall falls as $e^{-t/S}$ over time."),
      { sessionId: "s", messageKey: "m:assistant", text: passage, before: "Recall ", after: "." });
    const sidebar = locate(block("body", callout), frozen.noteText, passage, frozen.rootPosition, frozen.sidebar);
    assert.equal(sidebar.marked.text, `falls as ${glyphs} over time`);
    const reading = locate(block("body", paragraph()), "Recall falls as $e^{-t/S}$ over time.", passage, unknown);
    assert.equal(reading.marked.text, `falls as ${glyphs} over time`);
  }
});

test("a sidebar passage without a matching callout is still found by its surroundings", () => {
  const frozen = session("a:assistant", "This rotation", "", " helps.");
  const body = block("body", "Why this rotation?\nThis rotation helps.\nThis rotation, then this rotation again.");
  assert.equal(locate(body, frozen.noteText, frozen.passage, frozen.rootPosition, frozen.sidebar).marked.offset, 19);
});

// ---- the page in the popup ----

const NOTE = "Intro.\n\nThe explored passage is here.";
const connection = { protocol: "responses", baseUrl: "https://example.invalid/v1", model: "reader", secretId: "key" };
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
function find(root, name) {
  return [root, ...(root.children ?? []).flatMap(child => find(child, name))]
    .filter(element => element.classList?.contains("scholar-quick-ask-" + name));
}
const one = (root, name) => find(root, name)[0];
const click = element => element.dispatchEvent({ type: "click", target: element, preventDefault() {} });

function setup(t0, { sidebar = false, status = "completed", fetch, exists = true, render, saved = true, readNote } = {}) {
  const doc = createDocument();
  doc.body.ownerDocument = doc;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  const observers = new Set(), textObservers = new Set();
  doc.defaultView = { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout, setTimeout() { return 1; }, clearTimeout() {},
    ResizeObserver: class {
      constructor(changed) { this.changed = changed; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    MutationObserver: class {
      constructor(changed) { this.changed = changed; }
      observe() { textObservers.add(this); }
      disconnect() { textObservers.delete(this); }
    } };
  const app = { exists, title: "Talk", opened: [], rendered: [], cleared: [], views: 0, pending: Promise.withResolvers() };
  const ui = {
    createEl(parent, tag, options = {}) {
      const el = parent.createEl(tag, options);
      const insert = el.insertBefore;
      el.insertBefore = (child, before) => { if (before !== child) child.remove(); return insert(child, before); };
      for (const [name, value] of Object.entries(options.attributes ?? {})) el.setAttribute(name, value);
      return el;
    },
    clear(el) { app.cleared.push(el); el.empty(); }, setText: (el, value) => el.setText(value), setIcon() {}, setTooltip() {},
    async renderMarkdown(root, markdown, path) {
      if (!root.classList.contains("scholar-quick-ask-source-page-body")) return;
      app.rendered.push({ root, markdown, path });
      await render?.();
      // The shim keeps no layout or real text ranges; the locator has its own tests.
      root.childNodes = [];
      root.matches = () => false;
      root.querySelectorAll = () => [];
      root.textContent = "Intro.\nThe explored passage is here.";
      root.childNodes = [text(root.textContent)];
    },
  };
  doc.defaultView.NodeFilter = { SHOW_TEXT: 4 };
  doc.createTreeWalker = root => { const nodes = [...root.childNodes]; return { nextNode: () => nodes.shift() ?? null }; };
  app.marks = new Map();
  doc.defaultView.CSS = { highlights: app.marks };
  doc.defaultView.Highlight = Set;
  const boxes = { getClientRects: () => [{}], getBoundingClientRect: () => ({ top: 400 }) };
  doc.createRange = () => ({ collapsed: false, setStart() {}, setEnd() {}, ...boxes });
  const frozen = sidebar && session("b:assistant", "Inner words");
  const request = { connection, ...(sidebar
    ? { noteText: frozen.noteText, rootPosition: frozen.rootPosition, sidebar: frozen.sidebar, sessionTitle: "Old title" }
    : { noteText: NOTE, rootPosition: selected(NOTE, "explored passage") }) };
  const root = { id: 0, kind: "selection", text: sidebar ? "Inner words" : "explored passage", parentId: null, quote: null, status,
    answer: "Answer", reasoning: "", suggestions: ["One?"], draft: "Draft", draftQuote: null, scroll: 40 };
  app.popup = createSelectionPopup({
    doc, environment: { ui, secrets: { resolve: () => "offline" }, network: { fetch }, scheduler: { delay: () => 1, cancelDelay() {} } },
    settings: () => ({ language: "en", quickAsk: connection }), translate: (key, values) => t("en", key, values),
    text: root.text, anchor: doc.body.getBoundingClientRect(), explorationDrag: { get: () => null },
    ...(sidebar ? { sidebar: { text: root.text, connection }, sourceName: app.title, sessionTitle: () => app.title }
      : { path: "Notes/Deep/Paper.md", readNote: readNote ?? (() => NOTE) }),
    original: { exists: () => app.exists, open: () => app.opened.push(true) },
    persistence: { changed() {}, saveView() { app.views++; }, ask() {}, finish() {}, suggestions() {}, cancel() {}, rename() {} },
    onMinimize() {}, onClose() {}, saved: saved ? { request, history: { activeId: 0, turns: [root] } } : undefined,
  });
  t0.after(() => app.popup.close());
  const { root: panel } = app.popup;
  return Object.assign(app, { doc, panel, observers, textObservers,
    link: () => one(panel, "exploration-source"), content: one(panel, "exploration-content"), page: one(panel, "source-page"),
    crumbs: () => one(panel, "exploration-crumbs").children.map(el => el.textContent),
    async open() { click(app.link()); await tick(); await tick(); },
    escape() {
      const event = { type: "keydown", key: "Escape", preventDefault() { event.defaultPrevented = true; } };
      panel.dispatchEvent(event);
      return event.defaultPrevented === true;
    },
  });
}

test("the first page leads to its note, and the path or Esc leads back with everything in place", async t0 => {
  const app = setup(t0);
  assert.equal(app.link().hidden, false);
  assert.equal(app.link().lastChild.textContent, "Source · Paper");
  assert.equal(app.rendered.length, 0);
  assert.equal(app.escape(), false, "Esc on the first page is left to the window");
  app.content.scrollTop = 40;
  const before = app.popup.snapshot();
  await app.open();
  assert.equal(app.page.hidden, false);
  assert.deepEqual(app.rendered.map(item => [item.markdown, item.path]), [[NOTE, "Notes/Deep/Paper.md"]]);
  assert.deepEqual(app.crumbs(), ["Paper", "›", "explored passage"]);
  assert.equal(one(app.panel, "exploration-crumbs").children[0].getAttribute("aria-current"), "location");
  assert.equal(one(app.panel, "exploration-export").hidden, true);
  assert.equal(app.doc.activeElement, one(app.page, "source-page-scroll"));
  assert.equal(app.marks.get("scholar-quick-ask-explore-branch").size, 1);
  assert.deepEqual(app.popup.snapshot(), before, "the source page is not part of what is saved");
  assert.equal(app.escape(), true);
  assert.equal(app.page.hidden, true);
  assert.equal(app.page.children.length, 0);
  assert.equal(app.doc.activeElement, app.link());
  assert.equal(app.marks.size, 0);
  assert.equal(app.observers.size, 0);
  assert.ok(app.cleared.includes(app.rendered[0].root), "the rendered note is released");
  assert.equal(one(app.panel, "exploration-export").hidden, false);
  assert.equal(one(app.panel, "exploration-nav").hidden, true);
  assert.equal(app.content.scrollTop, 40);
  assert.equal(one(app.panel, "exploration-form").children[0].value, "Draft");
  await app.open();
  click(one(app.panel, "exploration-crumbs").children[2]);
  assert.equal(app.page.hidden, true);
  assert.equal(app.rendered.length, 2);
});

test("the passage stays in place until the reader scrolls", async t0 => {
  const app = setup(t0);
  await app.open();
  const scroller = one(app.page, "source-page-scroll");
  const [observer] = app.observers;
  const placed = scroller.scrollTop;
  assert.ok(placed > 0);
  observer.changed();
  assert.ok(scroller.scrollTop > placed, "placed again when the height changes");
  scroller.dispatchEvent({ type: "wheel" });
  scroller.scrollTop = 7;
  observer.changed();
  assert.equal(scroller.scrollTop, 7);
});

test("the passage is looked for again when formulas change the text", async t0 => {
  const app = setup(t0);
  const { createRange } = app.doc;
  app.doc.createRange = () => Object.assign(createRange(), { setStart(_, offset) { this.start = offset; } });
  await app.open();
  const [observer] = app.observers;
  const marked = () => [...app.marks.get("scholar-quick-ask-explore-branch")];
  const [first] = marked();
  observer.changed();
  assert.equal(marked()[0], first, "the same text needs no new search");
  const { root } = app.rendered[0];
  root.textContent = "x = 1. " + root.textContent;
  root.childNodes = [text(root.textContent)];
  observer.changed();
  assert.deepEqual(marked().map(range => range.start), [first.start + 7]);
});

test("a formula that changes no size is noticed by its text", async t0 => {
  const app = setup(t0);
  const { createRange } = app.doc;
  app.doc.createRange = () => Object.assign(createRange(), { setStart(_, offset) { this.start = offset; } });
  await app.open();
  const [observer] = app.textObservers;
  const start = () => [...app.marks.get("scholar-quick-ask-explore-branch")][0].start;
  const first = start();
  const { root } = app.rendered[0];
  for (const glyph of ["x", "="]) {
    root.textContent = glyph + root.textContent;
    root.childNodes = [text(root.textContent)];
    observer.changed();
  }
  assert.equal(start(), first, "formulas drawn together are handled once, in the next frame");
  await tick();
  assert.equal(start(), first + 2);
  observer.changed();
  app.escape();
  assert.equal(app.textObservers.size, 0);
  await tick();
  assert.equal(app.marks.size, 0, "nothing is marked after the page closes");
});

test("a missing original keeps the saved text and offers nothing to open", async t0 => {
  for (const sidebar of [false, true]) {
    const app = setup(t0, { sidebar });
    const kind = sidebar ? "conversation" : "note";
    await app.open();
    const notice = () => one(app.page, "source-page-notice");
    assert.equal(notice().children[0].textContent, "Saved when you asked");
    assert.equal(notice().children[1].textContent, sidebar ? "Open conversation" : "Open original note");
    click(notice().children[1]);
    assert.equal(app.opened.length, 1);
    app.exists = false;
    app.popup.sourceChanged();
    assert.equal(notice().children.length, 1);
    assert.ok(notice().classList.contains("is-missing"));
    assert.match(notice().children[0].textContent, new RegExp(`^Original ${kind} not found`));
    assert.equal(app.crumbs()[0], sidebar ? "Old title" : "Paper");
    assert.equal(app.rendered.length, 1, "the text is not drawn again");
    app.escape();
    assert.match(app.link().lastChild.textContent, new RegExp(`^Original ${kind} not found · `));
  }
});

test("a conversation source is named by its title, which is never a link path", async t0 => {
  const app = setup(t0, { sidebar: true });
  await app.open();
  assert.equal(app.rendered[0].path, "");
  assert.match(app.rendered[0].markdown, /^> \[!question\] Why this rotation\?/);
  app.title = "Renamed";
  app.popup.sourceChanged();
  assert.equal(app.crumbs()[0], "Renamed");
});

test("the source page covers the tree's answer, not the tree", async t0 => {
  const app = setup(t0);
  await app.open();
  click(one(app.panel, "exploration-tree-toggle"));
  assert.equal(app.page.inert, true);
  assert.equal(one(app.panel, "exploration-export").hidden, false);
  assert.equal(app.escape(), true);
  assert.equal(app.page.inert, false);
  assert.equal(app.page.hidden, false, "the first Esc closes only the tree");
  click(one(app.panel, "exploration-tree-toggle"));
  click(one(app.panel, "exploration-tree-node"));
  assert.equal(app.page.hidden, true, "opening the first answer from the tree leaves the source");
});

test("minimizing and restoring leads back to the first page", async t0 => {
  const app = setup(t0);
  app.content.scrollTop = 40;
  await app.open();
  app.popup.minimize();
  app.popup.restore();
  assert.equal(app.page.hidden, true);
  assert.equal(app.page.children.length, 0);
  assert.equal(app.popup.snapshot().history.turns[0].scroll, 40);
});

test("a source page closed while rendering leaves nothing behind", async t0 => {
  const gate = Promise.withResolvers();
  const app = setup(t0, { render: () => gate.promise });
  await app.open();
  assert.equal(app.rendered.length, 1);
  app.popup.close();
  gate.resolve();
  await tick();
  assert.equal(app.marks.size, 0);
  assert.equal(app.observers.size, 0);
  const early = setup(t0);
  click(early.link());
  early.escape();
  await tick();
  assert.equal(early.rendered.length, 0, "leaving before the first frame draws nothing");
});

test("an answer keeps running behind the source page, which starts no exploration", async t0 => {
  const gate = Promise.withResolvers(), read = Promise.withResolvers();
  const frame = event => "data: " + JSON.stringify(event) + "\n\n";
  const app = setup(t0, { saved: false, readNote: () => read.promise, fetch: async () => ({ status: 200, body: (async function* () {
    yield frame({ type: "response.output_text.delta", delta: "Half" });
    await gate.promise;
    yield frame({ type: "response.output_text.delta", delta: ' done\n<!--QA_SUGGESTIONS-->["1?","2?","3?"]' });
    yield frame({ type: "response.completed", response: { output: [] } });
  })() }) });
  assert.equal(app.link().hidden, true, "nothing to show before the note has been read");
  read.resolve(NOTE);
  while (app.link().hidden) await tick();
  await app.open();
  assert.equal(app.popup.quoteAt({}), null);
  assert.equal(app.popup.running(), true);
  gate.resolve();
  while (app.popup.running()) await tick();
  assert.equal(app.page.hidden, false);
  assert.equal(app.popup.snapshot().history.turns.length, 1);
  await tick();
  app.escape();
  assert.equal(app.popup.snapshot().history.turns[0].answer, "Half done");
  assert.equal(one(app.panel, "exploration-form").hidden, false);
  assert.equal(one(app.panel, "exploration-suggestions").children.length, 3);
});

test("source page strings exist in both locales", () => {
  for (const key of ["", ".goneNote", ".goneSession", ".saved", ".missingNote", ".missingSession", ".openNote", ".openSession"]) {
    assert.notEqual(t("en", "explore.source" + key), t("zh-CN", "explore.source" + key));
  }
});
