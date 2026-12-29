const { createSelectionExploration } = require("./selection-exploration");
const { withRefusalExplanation } = require("./conversation-messages");
const { captureExploration, explorationTitle } = require("./selection-transfer");
const { createSelectionHistory, createByteMeter } = require("./selection-state");
const { createProcessView } = require("./process-view");
const { createScrollFollow, updateStreamText } = require("./stream-presentation");
const { createSelectionRequests } = require("./selection-requests");
const { createExplorationTreeView, treeIcon } = require("./selection-tree");
const { createSourcePage } = require("./selection-source-page");
const { createExportButton } = require("./selection-export-button");
const { resolveExportScope, renderExplorationNote, blockIdSuffix, rootOffsetFor, turnTitle: exportTurnTitle } = require("./selection-note-export");
const { labelWithHiddenText, hiddenHint } = require("./hidden-label");
const { REASONING_LEVELS } = require("./reasoning");
const { normalizeDisplaySettings, explorationDisplay, conversationStyles } = require("./settings");
const { createUsagePill, buildUsageDetail, usageTotals } = require("./usage-pill");

const EDGE = 12;
const GAP = 8;
const COLUMN_WIDTH = 410;
const INITIAL_HEIGHT = 520;
const INPUT_MAX_HEIGHT = 120;
const FLASH_MS = 1600;
// Longer paths show the root, an ellipsis that opens the tree, and the last few.
const PATH_LIMIT = 5;
const PATH_TAIL = 3;
const BRANCH_HIGHLIGHT = "scholar-quick-ask-explore-branch";
const FOCUS_HIGHLIGHT = "scholar-quick-ask-explore-focus";

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function placeSelectionButton(button, rect) {
  const win = button.ownerDocument.defaultView;
  const { offsetWidth, offsetHeight } = button;
  const left = clamp(rect.left, EDGE, win.innerWidth - offsetWidth - EDGE);
  const top = rect.top - GAP - offsetHeight >= EDGE ? rect.top - GAP - offsetHeight : rect.bottom + GAP;
  button.style.left = `${left}px`;
  button.style.top = `${clamp(top, EDGE, win.innerHeight - offsetHeight - EDGE)}px`;
}

function pointerGesture(handle, accept, start, move) {
  let gesture = null;
  handle.addEventListener("pointerdown", event => {
    if (event.button !== 0 || gesture || !accept(event)) return;
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: start() };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener("pointermove", event => {
    if (gesture?.id === event.pointerId) move(gesture.origin, event.clientX - gesture.x, event.clientY - gesture.y);
  });
  handle.addEventListener("lostpointercapture", () => { gesture = null; });
}

function passageAt(body, range) {
  if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
  const text = range.toString();
  if (!text.trim()) return null;
  const prefix = body.ownerDocument.createRange();
  prefix.selectNodeContents(body);
  prefix.setEnd(range.startContainer, range.startOffset);
  const offset = prefix.toString().length;
  const end = offset + text.length;
  const rendered = body.textContent;
  return { text, offset, before: rendered.slice(Math.max(0, offset - 80), offset), after: rendered.slice(end, end + 80) };
}

// Quotes store text offsets in the rendered answer. Prefer the recorded
// offset and fall back to the first match if a re-render shifted the text.
function passageRange(body, quote) {
  if (!body || !quote?.text) return null;
  const text = body.textContent;
  const start = text.startsWith(quote.text, quote.offset) ? quote.offset : text.indexOf(quote.text);
  if (start < 0) return null;
  const end = start + quote.text.length;
  const doc = body.ownerDocument;
  const walker = doc.createTreeWalker(body, doc.defaultView.NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let seen = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = seen + node.length;
    if (!started && start < next) {
      range.setStart(node, start - seen);
      started = true;
    }
    if (started && end <= next) {
      range.setEnd(node, end - seen);
      return range;
    }
    seen = next;
  }
  return null;
}

// CSS Custom Highlights mark text without touching the rendered Markdown DOM,
// so selections and quote offsets stay valid. Older hosts skip the marks.
// Every popup in a window shares one Highlight per name and adds or removes
// only its own ranges, so one popup never clears another's marks.
function highlightSlot(win, name) {
  let owned = [];
  return ranges => {
    const registry = win.CSS?.highlights;
    if (!registry || typeof win.Highlight !== "function") return;
    let shared = registry.get(name);
    if (!shared) {
      if (!ranges.length) { owned = []; return; }
      shared = new win.Highlight();
      registry.set(name, shared);
    }
    for (const range of owned) shared.delete(range);
    owned = [...ranges];
    for (const range of owned) shared.add(range);
    if (!shared.size) registry.delete(name);
  };
}

function createSelectionPopup({
  path = null, readNote, sidebar = null, sourceName = null, sessionTitle, text, capture, anchor, doc, environment, settings, translate, saved,
  explorationId = saved?.explorationId ?? globalThis.crypto.randomUUID(), persistence, original,
  onMinimize, onClose, onTransfer = null, explorationDrag, isPinned = () => false, onPin = () => {},
  container = doc.body, focusOnOpen = true, panelState, onChange = () => {}, onActivate = () => {},
}) {
  const { ui, network, secrets, scheduler } = environment;
  const win = doc.defaultView;
  // A sidebar exploration passes its session source instead of a note.
  const runtime = createSelectionExploration({ path, readNote, sidebar, sessionTitle, translate, getSettings: () => settings().quickAsk, secrets, network, scheduler,
    snapshot: panelState ? { ...saved.request, nonStreaming: panelState.nonStreaming } : saved?.request });
  const history = createSelectionHistory(text, saved?.history, capture);
  const markBranchRanges = highlightSlot(win, BRANCH_HIGHLIGHT);
  const markFocus = highlightSlot(win, FOCUS_HIGHLIGHT);
  const meter = createByteMeter();
  const requests = createSelectionRequests({ runtime, network, history, persistence,
    current: () => current, repaint, branchChanged, paintTree, onChange });
  const { send, suggest } = requests;
  const readOnly = saved?.readOnly === true;
  const changed = () => persistence?.changed();
  const create = (parent, tag, cls, text, attributes) => ui.createEl(parent, tag, { cls, text, attributes });
  const button = (parent, text, action, attributes = {}, cls) => {
    const control = create(parent, "button", cls, text, { type: "button", ...attributes });
    control.addEventListener("click", action);
    return control;
  };
  function iconButton(parent, icon, label, action, cls) {
    const control = button(parent, null, action, { "aria-label": label }, cls ? `clickable-icon ${cls}` : "clickable-icon");
    ui.setIcon(control, icon);
    ui.setTooltip(control, label);
    return control;
  }

  const panel = create(container, "section", "scholar-quick-ask-exploration", null, { role: "dialog", tabindex: "-1" });
  function applyAppearance() {
    const styles = conversationStyles(explorationDisplay(normalizeDisplaySettings(settings().quickAsk?.display)));
    for (const [property, value] of Object.entries(styles)) panel.style.setProperty(property, value);
  }
  applyAppearance();
  // Containers are named through hidden text: Obsidian shows an aria-label as
  // a tooltip, which would follow the pointer across the whole panel.
  labelWithHiddenText(ui, panel, translate("explore.title"));
  // Any press or focus inside a panel raises it above the other explorations.
  panel.addEventListener("pointerdown", () => onActivate(), true);
  panel.addEventListener("focusin", () => onActivate());
  // Esc inside a panel with the tree or the source page open returns to the
  // answer; the window handler then sees the handled event and does not
  // minimize the panel.
  panel.addEventListener("keydown", event => {
    if (!(treeOpen || sourcePage.shown) || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    // A selection is cleared first, then the next Esc closes the tree.
    if (!treeOpen) closeSource({ focus: true });
    else if (tree.selectedIds().length) tree.clearSelection();
    else setTree(false, { focus: true });
  });
  const header = create(panel, "div", "scholar-quick-ask-exploration-header");
  // Several panels can be open, so each is titled by the passage it explores.
  const rootText = history.get(0)?.text ?? text;
  create(header, "strong", null, shorten(rootText));
  // A pinned panel can float over another note; this names the note it
  // belongs to while that note is off screen.
  const origin = create(header, "span", "scholar-quick-ask-exploration-origin",
    translate("explore.pinnedFrom", { name: sourceName ?? explorationTitle({ path }) }));
  origin.hidden = true;
  const controls = create(header, "div", "scholar-quick-ask-exploration-controls");
  // The title bar holds only window controls: stop shows while the shown
  // answer runs; pin keeps the panel up in other notes; minimize hides the
  // panel and keeps its requests running; close ends the exploration.
  // Taking content out lives at the end of the path, the model beside the
  // question box.
  const stopButton = iconButton(controls, "square", translate("explore.stop"), () => requests.stop(current?.turn.id));
  stopButton.hidden = true;
  // Model and effort belong to this exploration. The button sits beside the
  // question box, or beside retry when an answer failed or stopped: the
  // choice applies to the next request, and the answer already asked keeps
  // what it was asked with. The name shows only on hover.
  let closeModelMenu;
  const chooseLabel = translate("editing.chooseModelEffort");
  const effortLabel = value => value === null ? translate("reasoning.providerDefault") : REASONING_LEVELS[value] ?? value;
  const modelButton = iconButton(doc.createElement("div"), "sliders-horizontal", chooseLabel, () => {
    closeModelMenu?.();
    const options = runtime.modelOptions(translate("providers.default"), settings().language);
    // A model can disappear or lose its key between opening and choosing.
    const pick = (change, failure) => {
      if (closed) return;
      if (change()) { describeSelection(); changed(); }
      else if (failure) ui.notice(translate(failure));
    };
    closeModelMenu = ui.modelMenu(modelButton, [
      { label: translate("providers.chooseModel"), entries: options.models.map(choice => ({
        label: choice.label, detail: choice.detail, current: choice.current, choose: () => pick(() => runtime.selectModel(choice.profileId, choice.model), "explore.modelUnavailable"),
      })) },
      { label: translate("reasoning.effort"), entries: [null, ...options.efforts].map(value => ({
        label: effortLabel(value), current: value === options.effort, choose: () => pick(() => runtime.setReasoningEffort(value)),
      })) },
    ], chooseLabel);
  });
  modelButton.setAttribute("aria-haspopup", "menu");
  modelButton.setAttribute("aria-expanded", "false");
  function describeSelection() {
    const { connection, reasoningEffort } = runtime.selection();
    ui.setTooltip(modelButton, `${chooseLabel}\n${connection.model} · ${effortLabel(reasoningEffort)}`);
  }
  describeSelection();
  // Moves the model button into the shown answer's slot; a menu anchored to
  // its old place closes first.
  function dockModel(slot, before = null) {
    if (modelButton.parentElement === slot && modelButton.nextSibling === before) return;
    closeModelMenu?.();
    slot.insertBefore(modelButton, before);
  }
  // Pinned, the panel stays on screen when its note does not, for example to
  // drag an export into another note or to write beside the answers.
  const pinButton = iconButton(controls, "pin", translate("explore.pin"), () => {
    onPin(!isPinned());
    paintPin();
  }, "scholar-quick-ask-exploration-pin");
  paintPin();
  function paintPin() {
    const pinned = isPinned();
    pinButton.setAttribute("aria-pressed", String(pinned));
    pinButton.classList.toggle("is-active", pinned);
    const label = translate(pinned ? "explore.unpin" : "explore.pin");
    pinButton.setAttribute("aria-label", label);
    ui.setTooltip(pinButton, label);
  }
  iconButton(controls, "minus", translate("explore.minimize"), onMinimize);
  iconButton(controls, "x", translate("explore.close"), onClose);
  const nav = create(panel, "nav", "scholar-quick-ask-exploration-nav");
  labelWithHiddenText(ui, nav, translate("explore.path"));
  // The tree toggle stays put while the path beside it scrolls.
  const treeButton = button(nav, null, () => setTree(!treeOpen, { focus: true }),
    { "aria-label": translate("explore.tree.toggle"), "aria-pressed": "false" }, "clickable-icon scholar-quick-ask-exploration-tree-toggle");
  treeIcon(treeButton);
  ui.setTooltip(treeButton, translate("explore.tree.toggle"));
  const crumbs = create(nav, "div", "scholar-quick-ask-exploration-crumbs");
  // The Markdown, drag preview and sidebar transfer share one scope.
  const exportButton = createExportButton({ parent: nav, ui, translate, explorationDrag,
    onTransfer: onTransfer && ((captured, sessionId) => onTransfer(captured, sessionId, runtime.selection())),
    exportNote({ drag }) {
      const turns = history.view().turns;
      const request = treeOpen ? { view: "tree", selected: tree.selectedIds() } : { view: "answer", activeId: history.active.id };
      const scope = resolveExportScope(turns, request);
      if (!scope.full.size) {
        ui.notice(translate("explore.export.empty"));
        return { markdown: "", count: 0 };
      }
      const { noteText, rootPosition, sidebar: material } = runtime.snapshot();
      const markdown = renderExplorationNote({ turns, scope, order: settings().quickAsk?.selectionExportOrder, path, noteText,
        rootOffset: rootOffsetFor(noteText, rootPosition, rootText), translate, suffix: blockIdSuffix() });
      const captured = drag && onTransfer ? captureExploration(path, turns, scope, rootPosition,
        material && { ...material, explorationId, sessionTitle: sessionTitle() }) : null;
      return { markdown, count: scope.full.size, captured };
    },
  });
  function describeExport() {
    const count = treeOpen ? tree.selectedIds().length : 0;
    exportButton.describe(!treeOpen ? "path" : count ? "selection" : "tree", count);
    // The source page has no answers to take out.
    exportButton.el.hidden = sourcePage.shown && !treeOpen;
  }
  // The tree covers the answer instead of replacing it, so a streaming answer
  // keeps rendering and keeps its scroll position underneath.
  const stage = create(panel, "div", "scholar-quick-ask-exploration-stage");
  const content = create(stage, "div", "scholar-quick-ask-exploration-content");
  const sourcePage = createSourcePage({ parent: stage, ui, translate, mark: highlightSlot(win, BRANCH_HIGHLIGHT), passageRange });
  const tree = createExplorationTreeView({ parent: stage, ui, translate, selectedIds: saved?.selectedIds, anchor: panelState?.anchor,
    onSelectionChange: () => { describeExport(); changed(); }, onOpen: id => {
    if (id === current?.turn.id) {
      setTree(false);
      closeSource();
      current.focusTitle();
    } else show(id, { focus: true });
  } });
  const resize = create(panel, "div", "scholar-quick-ask-exploration-resize", null, { "aria-hidden": "true" });
  const geometry = saved?.geometry;
  let { width = COLUMN_WIDTH, height = INITIAL_HEIGHT, left = anchor.left, top = anchor.top } = geometry ?? {};
  let closed = false;
  let frame = null;
  let current = null;
  let treeOpen = false;
  let paintedSource = null;
  describeExport();

  function layout() {
    const actualWidth = Math.min(width, Math.max(0, win.innerWidth - EDGE * 2));
    const actualHeight = Math.min(height, Math.max(0, win.innerHeight - EDGE * 2));
    Object.assign(panel.style, {
      left: `${clamp(left, EDGE, win.innerWidth - actualWidth - EDGE)}px`,
      top: `${clamp(top, EDGE, win.innerHeight - actualHeight - EDGE)}px`,
      width: `${actualWidth}px`,
      height: `${actualHeight}px`,
    });
  }

  if (!geometry) {
    if (anchor.right + GAP + width <= win.innerWidth - EDGE) left = anchor.right + GAP;
    else if (anchor.left - GAP - width >= EDGE) left = anchor.left - GAP - width;
    else top = anchor.bottom + GAP + Math.min(height, win.innerHeight - 2 * EDGE) <= win.innerHeight
      ? anchor.bottom + GAP : Math.max(EDGE, anchor.top - GAP - height);
  }
  layout();
  win.addEventListener("resize", layout);
  // The model menu is a popover inside the title bar: pressing its headings
  // must not drag the panel.
  pointerGesture(header, event => !event.target.closest("button, .scholar-quick-ask-model-menu"), () => panel.getBoundingClientRect(), (origin, dx, dy) => {
    left = clamp(origin.left + dx, EDGE, win.innerWidth - origin.width - EDGE);
    top = clamp(origin.top + dy, EDGE, win.innerHeight - origin.height - EDGE);
    layout();
    changed();
  });
  pointerGesture(resize, () => true, () => panel.getBoundingClientRect(), (origin, dx, dy) => {
    left = origin.left;
    top = origin.top;
    width = clamp(origin.width + dx, Math.min(280, win.innerWidth - 2 * EDGE), win.innerWidth - 2 * EDGE);
    height = clamp(origin.height + dy, Math.min(220, win.innerHeight - 2 * EDGE), win.innerHeight - 2 * EDGE);
    layout();
    changed();
  });

  function repaint(turn) {
    if (closed || current?.turn !== turn || frame !== null) return;
    frame = win.requestAnimationFrame(() => {
      frame = null;
      current?.paint();
    });
  }

  // Branch lists in the open view show each follow-up's state.
  function branchChanged(turn) {
    if (!closed && current && current.turn !== turn) current.paintBranches();
  }

  function paintTree() {
    if (treeOpen && !closed) tree.render(history, history.active.id, describeTurn);
  }

  function setTree(open, { focus = false } = {}) {
    if (treeOpen !== open) {
      // Draw before covering the answer, so a tree that cannot be drawn
      // leaves the answer in place and usable.
      if (open) tree.render(history, history.active.id, describeTurn);
      treeOpen = open;
      treeButton.setAttribute("aria-pressed", String(open));
      treeButton.classList.toggle("is-active", open);
      tree.root.hidden = !open;
      content.inert = sourcePage.root.inert = open;
      if (open) tree.reveal(history.active.id);
      describeExport();
      changed();
    }
    if (!focus) return;
    if (open) tree.reveal(history.active.id, { focus: true });
    else treeButton.focus({ preventScroll: true });
  }

  // The original is a note, or a sidebar conversation. Either may be gone;
  // the text saved when the question was asked stays readable.
  function describeSource() {
    const exists = original.exists();
    const kind = sidebar ? "Session" : "Note";
    const name = !sidebar ? explorationTitle({ path }) : exists ? sessionTitle() : runtime.snapshot().sessionTitle;
    return { name, missing: !exists, link: translate(exists ? "explore.source" : `explore.source.gone${kind}`, { name }),
      text: translate(exists ? "explore.source.saved" : `explore.source.missing${kind}`),
      action: translate(`explore.source.open${kind}`), run: event => original.open(event) };
  }

  function openSource() {
    const { noteText, rootPosition, sidebar: material } = runtime.snapshot();
    paintedSource = null;
    content.classList.remove("is-returning");
    sourcePage.open({ markdown: noteText, path: path ?? "", rootPosition, passage: rootText, sidebar: material });
    content.classList.add("is-covered");
    describeExport();
    paintSource();
  }

  function closeSource({ focus = false } = {}) {
    if (!sourcePage.shown) return;
    sourcePage.close();
    content.classList.remove("is-covered");
    content.classList.add("is-returning");
    describeExport();
    renderPath(current.turn);
    if (focus) current.focusSource();
  }

  // The source's name and whether it still exists can change while shown.
  function paintSource() {
    current.paintSource();
    if (!sourcePage.shown) return;
    const source = describeSource();
    if (paintedSource?.name === source.name && paintedSource.missing === source.missing) return;
    paintedSource = source;
    sourcePage.describe(source);
    ui.clear(crumbs);
    nav.hidden = false;
    create(crumbs, "span", "scholar-quick-ask-exploration-current scholar-quick-ask-exploration-crumb-source", source.name,
      { "aria-current": "location", title: source.name });
    create(crumbs, "span", "scholar-quick-ask-exploration-separator", "›", { "aria-hidden": "true" });
    button(crumbs, shorten(rootText), () => closeSource({ focus: true }), { title: rootText });
  }

  function explorationUsage() {
    return history.view().turns.reduce((total, turn) => total + (usageTotals(turn.usageSamples).total ?? 0), 0);
  }

  function writable() {
    if (readOnly) ui.notice(translate("explore.readOnly"));
    return !readOnly;
  }

  // Clear a submitted draft before saving the new turn.
  function followUp(kind, text, quote, onAccepted) {
    if (closed || !writable()) return null;
    const turn = history.followUp(history.active.id, kind, text, quote);
    if (!turn) return null;
    onAccepted?.();
    show(turn.id, { focus: true });
    void send(turn);
    return turn;
  }

  // A suggestion asked before opens its existing answer; nothing is sent.
  function askSuggestion(question) {
    const asked = history.askedFollowUp(history.active.id, "question", question);
    if (asked) show(asked.id, { focus: true });
    else followUp("question", question);
  }

  function shorten(value) {
    const source = value.trim().replace(/\s+/g, " ");
    return source.length > 70 ? `${source.slice(0, 69)}…` : source;
  }

  // A follow-up that explains a passage of its parent is titled by the action;
  // its passage is already shown as the source. Exports use the same rule.
  function turnTitle(turn) {
    return exportTurnTitle(turn, translate);
  }

  function renderPath(turn) {
    const path = history.ancestors(turn.id);
    ui.clear(crumbs);
    // The row appears once there is a tree to look at, even from the root.
    nav.hidden = history.size() < 2;
    // A deep path stays a handful of crumbs; the tree shows the rest.
    const indices = path.length > PATH_LIMIT
      ? [0, null, ...path.slice(-PATH_TAIL).map((_, offset) => path.length - PATH_TAIL + offset)]
      : path.map((_, index) => index);
    for (const [position, index] of indices.entries()) {
      if (position) create(crumbs, "span", "scholar-quick-ask-exploration-separator", "›", { "aria-hidden": "true" });
      if (index === null) {
        const more = button(crumbs, "…", () => setTree(true, { focus: true }), {}, "scholar-quick-ask-exploration-crumb-more");
        labelWithHiddenText(ui, more, translate("explore.tree.toggle"));
        continue;
      }
      const crumb = path[index];
      const caption = crumb.parentId === null ? shorten(crumb.text) : shorten(turnTitle(crumb));
      if (crumb === turn) create(crumbs, "span", "scholar-quick-ask-exploration-current", caption, { "aria-current": "location" });
      else button(crumbs, caption, () => show(crumb.id, { focus: true, passage: path[index + 1].quote }), { title: crumb.text });
    }
    crumbs.scrollLeft = crumbs.scrollWidth;
  }

  function turnState(turn) {
    return turn.status === "running" || turn.status === "new" ? "running"
      : turn.status === "stopped" ? "stopped" : turn.status === "failed" ? "failed" : null;
  }

  function stateBadge(parent, turn) {
    const state = turnState(turn);
    if (state) create(parent, "span", `scholar-quick-ask-exploration-state is-${state}`, translate(`explore.state.${state}`));
  }

  // A tree node names what was explored: the passage for an explanation, the
  // question for a follow-up, with the passage that question quoted under it.
  // The text stays whole; the node clamps it, and its tooltip shows all of it.
  function describeTurn(turn) {
    const state = turnState(turn);
    if (turn.kind === "selection") return { title: `“${turn.text}”`, detail: null, state };
    return { title: turn.text, detail: turn.quote ? `“${turn.quote.text}”` : null, state };
  }

  // Each group lists the follow-ups that quote one passage. Its source can
  // point back into the answer shown above it.
  function renderGroups(parent, groups, locate) {
    for (const group of groups) {
      const row = create(parent, "div", "scholar-quick-ask-exploration-branch");
      if (!group.quote) create(row, "small", "scholar-quick-ask-exploration-branch-source", translate("explore.wholeAnswer"));
      else if (locate) {
        const source = button(row, group.quote.text, () => locate(group.quote), {}, "scholar-quick-ask-exploration-branch-source");
        hiddenHint(ui, source, translate("explore.locatePassage"));
      } else create(row, "small", "scholar-quick-ask-exploration-branch-source", group.quote.text, { title: group.quote.text });
      const titles = group.turns.map(turn => shorten(turnTitle(turn)));
      const counts = new Map();
      for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1);
      for (const [index, turn] of group.turns.entries()) {
        const title = titles[index];
        const caption = counts.get(title) > 1 ? translate("explore.repeatedBranch", { title, index: index + 1 }) : title;
        const item = button(row, null, () => show(turn.id, { focus: true }), { title: turn.text },
          "scholar-quick-ask-exploration-branch-item");
        create(item, "span", "scholar-quick-ask-exploration-branch-title", caption);
        stateBadge(item, turn);
      }
    }
  }

  function leave() {
    if (!current) return;
    current.turn.scroll = current.scroll();
    current.dispose();
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    current = null;
  }

  function show(id, { focus = false, passage = null } = {}) {
    if (current) onActivate();
    setTree(false);
    closeSource();
    leave();
    const turn = history.select(id);
    changed();
    const parent = history.get(turn.parentId);
    renderPath(turn);
    ui.clear(content);

    const context = create(content, "div", "scholar-quick-ask-exploration-context");
    if (parent && turn.quote) {
      const source = button(context, null, () => show(parent.id, { focus: true, passage: turn.quote }),
        {}, "scholar-quick-ask-exploration-source");
      ui.setIcon(create(source, "span", "scholar-quick-ask-exploration-source-icon", null, { "aria-hidden": "true" }), "corner-left-up");
      create(source, "span", "scholar-quick-ask-exploration-source-text", turn.quote.text);
      hiddenHint(ui, source, translate("explore.sourceInAnswer"));
    }
    // The first page leads back to the text it was asked about.
    const sourceLink = parent ? null : button(context, null, openSource, {}, "scholar-quick-ask-exploration-source");
    if (sourceLink) {
      ui.setIcon(create(sourceLink, "span", "scholar-quick-ask-exploration-source-icon", null, { "aria-hidden": "true" }), "corner-left-up");
      create(sourceLink, "span", "scholar-quick-ask-exploration-source-name");
      sourceLink.hidden = true;
    }
    const heading = create(context, "div", "scholar-quick-ask-exploration-heading");
    const title = create(heading, "h3", "scholar-quick-ask-exploration-question", turnTitle(turn), { tabindex: "-1" });
    const siblingSlot = create(context, "div", "scholar-quick-ask-exploration-siblings");
    const pagerSlot = create(heading, "div", "scholar-quick-ask-exploration-pager", null, { role: "group" });
    // The pager is cleared on every repaint, so its name lives beside it.
    labelWithHiddenText(ui, pagerSlot, translate("explore.sameSource"), heading);

    const follow = createScrollFollow();
    const process = createProcessView(content, { ui, translate, onToggle: () => follow.pause(),
      reasoningScroll: panelState?.reasoning ? panelState.processTop : null });
    const status = create(content, "div", "scholar-quick-ask-exploration-status", "", { role: "status" });
    const statusText = create(status, "span");
    const statusDetail = create(status, "small", "scholar-quick-ask-exploration-detail");
    const answer = create(content, "div", "scholar-quick-ask-exploration-answer");
    const actions = create(content, "div", "scholar-quick-ask-exploration-actions");
    const copy = iconButton(actions, "copy", translate("explore.copy"), () => {
      void ui.writeClipboard(rendered, copy).then(() => ui.notice(translate("composer.copied")))
        .catch(() => ui.notice(translate("composer.copyFailed")));
    });
    const retry = iconButton(actions, "rotate-ccw", translate("common.retry"), () => {
      if (!writable()) return;
      onActivate();
      follow.submit();
      void send(turn);
    });
    // The same usage pill as under a sidebar answer; its panel opens below
    // the actions and ends with the whole exploration's total.
    const { pill: usageButton, setTotal: setUsageTotal } = createUsagePill(ui, actions, translate);
    usageButton.setAttribute("aria-expanded", "false");
    const usagePanel = create(content, "div", "scholar-quick-ask-token-panel scholar-quick-ask-exploration-usage");
    usagePanel.hidden = true;
    const paintUsage = () => {
      if (usagePanel.hidden) return;
      ui.clear(usagePanel);
      buildUsageDetail(ui, usagePanel, translate, usageTotals(turn.usageSamples), turn.usageModel,
        [["token.explorationUsage", explorationUsage()]]);
    };
    const showUsagePanel = open => {
      usagePanel.hidden = !open;
      usageButton.setAttribute("aria-expanded", String(open));
      if (open) paintUsage();
    };
    usageButton.addEventListener("click", () => showUsagePanel(usagePanel.hidden));
    const childSlot = create(content, "section", "scholar-quick-ask-exploration-children");
    const suggestions = create(content, "div", "scholar-quick-ask-exploration-suggestions");
    const draftQuote = create(content, "div", "scholar-quick-ask-exploration-draft-quote");
    const form = create(content, "form", "scholar-quick-ask-exploration-form");
    // Start hidden so the first paint that reveals the form also sizes it.
    form.hidden = true;
    const input = create(form, "textarea", null, null, { rows: "1", placeholder: translate("explore.followup") });
    labelWithHiddenText(ui, input, translate("explore.followup"), form);
    const submit = create(form, "button", "mod-cta", translate("explore.send"), { type: "submit" });
    const fitInput = () => {
      if (form.hidden) return;
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight, INPUT_MAX_HEIGHT)}px`;
    };
    const syncInput = () => { submit.disabled = !input.value.trim(); fitInput(); };
    input.value = turn.draft;
    input.addEventListener("input", () => { turn.draft = input.value; syncInput(); changed(); });
    // Enter sends; Shift+Enter adds a line. Never submit while an IME is composing.
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      form.requestSubmit();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const question = input.value.trim();
      if (!question || turn.status !== "completed") return;
      // Clear the draft only once the follow-up is accepted, so a rejected
      // send keeps the question and its quote.
      followUp("question", question, turn.draftQuote, () => {
        turn.draft = "";
        turn.draftQuote = null;
      });
    });

    let readerMoved = false;
    const moved = () => { readerMoved = true; follow.pause(); };
    const observeScroll = () => {
      follow.scroll({ top: content.scrollTop, height: content.scrollHeight, viewport: content.clientHeight });
      if (turn.status !== "running") changed();
    };
    const wheel = event => { if (event.deltaY < 0) moved(); else readerMoved = true; };
    content.addEventListener("scroll", observeScroll, { passive: true });
    content.addEventListener("wheel", wheel, { passive: true });
    content.addEventListener("pointerdown", moved, { once: true });
    content.addEventListener("keydown", moved, { once: true });

    let disposed = false;
    let rendered = null;
    let renderedRoot = null;
    let bodyReady = false;
    let renderedSuggestions = null;
    let renderingSuggestions = null;
    let flashTimer = null;
    const streamText = doc.createTextNode("");

    function clearFlash() {
      if (flashTimer !== null) win.clearTimeout(flashTimer);
      flashTimer = null;
      markFocus([]);
    }

    // Bring a quoted passage into view and mark it briefly.
    function locate(quote, { flash = true } = {}) {
      const range = bodyReady && passageRange(renderedRoot, quote);
      if (!range) return false;
      const rect = range.getBoundingClientRect();
      const box = content.getBoundingClientRect();
      content.scrollTop += rect.top - box.top - Math.min(box.height / 4, 48);
      if (flash) {
        clearFlash();
        markFocus([range]);
        flashTimer = win.setTimeout(clearFlash, FLASH_MS);
      }
      return true;
    }

    function markBranches() {
      if (!bodyReady) return;
      const ranges = history.groups(turn.id).map(group => passageRange(renderedRoot, group.quote)).filter(Boolean);
      markBranchRanges(ranges);
    }

    function paintBranches() {
      ui.clear(pagerSlot);
      pagerSlot.hidden = true;
      const siblingsOpen = siblingSlot.querySelector("details")?.open ?? false;
      ui.clear(siblingSlot);
      if (parent) {
        const groups = history.groups(parent.id);
        const group = groups.find(item => item.turns.includes(turn));
        if (group.turns.length > 1) {
          const index = group.turns.indexOf(turn);
          pagerSlot.hidden = false;
          iconButton(pagerSlot, "chevron-left", translate("explore.previousBranch"),
            () => show(group.turns[index - 1].id, { focus: true })).disabled = index === 0;
          create(pagerSlot, "span", null, `${index + 1} / ${group.turns.length}`);
          iconButton(pagerSlot, "chevron-right", translate("explore.nextBranch"),
            () => show(group.turns[index + 1].id, { focus: true })).disabled = index === group.turns.length - 1;
        }
        const others = groups.filter(item => item !== group);
        if (others.length) {
          const list = create(siblingSlot, "details", "scholar-quick-ask-exploration-branches");
          list.open = siblingsOpen;
          create(list, "summary", null, translate("explore.siblings",
            { count: others.reduce((total, item) => total + item.turns.length, 0) }));
          renderGroups(list, others, null);
        }
      }
      ui.clear(childSlot);
      const children = history.groups(turn.id);
      if (children.length) {
        create(childSlot, "h4", null, translate("explore.children",
          { count: children.reduce((total, item) => total + item.turns.length, 0) }));
        renderGroups(childSlot, children, quote => locate(quote));
      }
      markBranches();
    }

    function paintQuote() {
      ui.clear(draftQuote);
      draftQuote.hidden = !turn.draftQuote || turn.status !== "completed";
      if (!turn.draftQuote) return;
      ui.setIcon(create(draftQuote, "span", "scholar-quick-ask-exploration-draft-icon", null, { "aria-hidden": "true" }), "quote");
      create(draftQuote, "span", "scholar-quick-ask-exploration-draft-text", turn.draftQuote.text, { title: turn.draftQuote.text });
      iconButton(draftQuote, "x", translate("explore.removeQuote"), () => {
        turn.draftQuote = null;
        changed();
        paintQuote();
        input.focus();
      });
    }

    // Hidden until the source has been read, or while it could not be.
    function paintSource() {
      if (!sourceLink || runtime.snapshot().noteText === null) return;
      const { name, link } = describeSource();
      sourceLink.hidden = false;
      sourceLink.lastChild.textContent = link;
      sourceLink.setAttribute("title", name);
    }

    function paint() {
      if (sourceLink?.hidden) paintSource();
      const running = turn.status === "running" || turn.status === "new";
      const completed = turn.status === "completed";
      const stopped = turn.status === "stopped";
      const showReasoning = settings().quickAsk?.display?.showReasoning !== false;
      const processStatus = completed ? "complete" : running ? "running" : turn.status;
      const reasoning = showReasoning ? turn.reasoning : "";
      process.update({ status: processStatus, steps: reasoning ? [{ id: "reasoning", kind: "reasoning", text: reasoning }] : [],
        activeStepId: running && !turn.answer ? "reasoning" : null });
      status.hidden = (running && Boolean(turn.answer || reasoning)) || completed;
      status.classList.toggle("is-error", turn.status === "failed");
      const label = running ? "explore.waiting" : stopped ? "explore.stopped" : `explore.failure.${turn.error ?? "request"}`;
      const message = status.hidden ? "" : translate(label);
      if (statusText.textContent !== message) statusText.textContent = message;
      const detail = turn.status === "failed" ? turn.detail ?? "" : "";
      if (statusDetail.textContent !== detail) statusDetail.textContent = detail;
      statusDetail.hidden = !detail;
      const shown = withRefusalExplanation(turn.answer, turn.refusalExplanation);
      copy.hidden = running || !shown;
      retry.hidden = running || completed;
      const usage = usageTotals(turn.usageSamples);
      usageButton.hidden = running || !usage.total || settings().quickAsk?.display?.showUsage === false;
      if (usageButton.hidden) showUsagePanel(false);
      else {
        setUsageTotal(usage.total);
        paintUsage();
      }
      actions.hidden = copy.hidden && retry.hidden && usageButton.hidden;
      const stoppable = running && requests.running(turn.id);
      // A hidden button cannot keep focus; leave it on the panel instead.
      if (!stoppable && stopButton.contains(doc.activeElement)) panel.focus({ preventScroll: true });
      stopButton.hidden = !stoppable;
      const wasHidden = form.hidden;
      form.hidden = !completed;
      if (wasHidden && !form.hidden) syncInput();
      if (completed) dockModel(form, submit);
      else if (!retry.hidden) dockModel(actions, usageButton);
      draftQuote.hidden = !completed || !turn.draftQuote;

      answer.classList.toggle("scholar-quick-ask-stream-text", running);
      if (running) {
        if (streamText.parentElement !== answer) {
          ui.clear(answer);
          answer.appendChild(streamText);
          rendered = renderedRoot = null;
          bodyReady = false;
        }
        updateStreamText(streamText, turn.answer);
        if (follow.following && turn.answer) {
          content.scrollTop = content.scrollHeight;
          follow.positioned(content.scrollTop);
        }
      } else if (rendered !== shown) {
        rendered = shown;
        bodyReady = false;
        ui.clear(answer);
        renderedRoot = null;
        if (rendered) {
          const root = create(answer, "div", "scholar-quick-ask-message-body");
          renderedRoot = root;
          if (turn.refusalExplanation) {
            if (turn.answer) create(answer, "span", null, "\n\n");
            create(answer, "p", "scholar-quick-ask-stream-text", turn.refusalExplanation);
          }
          const markdown = turn.answer;
          void ui.renderMarkdown(root, markdown, path ?? "", { previewImages: true }).catch(() => {
            if (disposed || renderedRoot !== root) return;
            ui.clear(root);
            root.textContent = markdown;
            root.classList.add("scholar-quick-ask-stream-text");
          }).then(() => {
            if (disposed || renderedRoot !== root) return;
            bodyReady = true;
            markBranches();
            if (!readerMoved && !locate(passage)) content.scrollTop = turn.scroll;
            passage = null;
          });
        }
      }

      if (renderedSuggestions === turn.suggestions && renderingSuggestions === turn.suggesting) return;
      renderedSuggestions = turn.suggestions;
      renderingSuggestions = turn.suggesting;
      ui.clear(suggestions);
      if (!completed) return;
      if (turn.suggesting) create(suggestions, "small", null, translate("explore.suggesting"), { role: "status" });
      else if (!turn.suggestions.length) button(suggestions, translate("explore.retrySuggestions"), () => { if (writable()) void suggest(turn); },
        {}, "scholar-quick-ask-exploration-suggestion-retry");
      else for (const question of turn.suggestions) {
        const asked = history.askedFollowUp(turn.id, "question", question) !== null;
        const item = button(suggestions, null, () => askSuggestion(question), {}, asked ? "is-asked" : undefined);
        ui.setIcon(create(item, "span", "scholar-quick-ask-exploration-suggestion-icon", null, { "aria-hidden": "true" }),
          asked ? "check" : "corner-down-right");
        create(item, "span", null, question);
        if (asked) hiddenHint(ui, item, translate("explore.suggestion.asked"));
      }
    }

    current = {
      turn, paint, paintBranches, paintUsage, paintSource,
      panelState: () => ({ usage: !usagePanel.hidden, siblings: siblingSlot.querySelector("details")?.open,
        process: process.element.open, processTop: process.scrollTop,
        reasoning: process.element.querySelector("details")?.open, inputTop: input.scrollTop }),
      // Markdown may still be laying out when a save or branch switch
      // happens. Keep the intended offset until the body can scroll.
      scroll: () => renderedRoot && !bodyReady && !readerMoved ? turn.scroll : content.scrollTop,
      focusTitle() { title.focus({ preventScroll: true }); },
      focusSource() { sourceLink.focus({ preventScroll: true }); },
      quoteAt(range) { return bodyReady && turn.status === "completed" ? passageAt(renderedRoot, range) : null; },
      draftQuote(quote) {
        turn.draftQuote = quote;
        changed();
        paintQuote();
        input.focus();
      },
      dispose() {
        disposed = true;
        clearFlash();
        markBranchRanges([]);
        process.destroy();
        content.removeEventListener("scroll", observeScroll);
        content.removeEventListener("wheel", wheel);
        content.removeEventListener("pointerdown", moved);
        content.removeEventListener("keydown", moved);
      },
    };
    paintQuote();
    paintBranches();
    const siblings = siblingSlot.querySelector("details");
    if (siblings && panelState?.siblings) siblings.open = true;
    if (panelState?.usage) showUsagePanel(true);
    content.scrollTop = turn.scroll;
    if (focus) title.focus({ preventScroll: true });
    paint();
    if (panelState?.process != null) {
      input.scrollTop = panelState.inputTop;
      process.element.open = panelState.process;
      if (panelState.reasoning) {
        paint();
        const reasoning = process.element.querySelector("details");
        if (reasoning) reasoning.open = true;
      }
    }
  }

  show(history.active.id);
  if (saved?.treeOpen) setTree(true);
  if (panelState && treeOpen) {
    tree.root.scrollTop = panelState.top;
    tree.root.scrollLeft = panelState.left;
  }
  panelState = null;
  if (focusOnOpen) panel.focus({ preventScroll: true });
  if (!saved?.history && history.active.status === "new") void send(history.active);

  function close() {
    if (closed) return;
    closed = true;
    closeModelMenu?.();
    exportButton.dispose();
    requests.close();
    leave();
    sourcePage.close();
    tree.dispose();
    win.removeEventListener("resize", layout);
    ui.clear(panel);
    panel.remove();
  }

  function snapshot(historySnapshot) {
    return { explorationId, ...(readOnly && { readOnly }), request: runtime.snapshot(), history: historySnapshot,
      treeOpen, selectedIds: tree.selectedIds(),
      geometry: { left, top, width, height } };
  }

  return {
    root: panel,
    rename(next) {
      path = next;
      runtime.rename(next);
      origin.textContent = translate("explore.pinnedFrom", { name: explorationTitle({ path }) });
      persistence?.rename(next);
      paintSource();
    },
    sourceChanged: paintSource,
    quoteAt(range) { return sourcePage.shown ? null : current?.quoteAt(range) ?? null; },
    followUp(quote) { followUp("selection", quote.text, quote); },
    draftQuote(quote) { current?.draftQuote(quote); },
    refresh() {
      applyAppearance();
      repaint(history.active);
      paintTree();
    },
    // Minimizing only hides the panel. Requests, streaming and layout carry
    // on, so restoring shows the answer as far as it has come. The source
    // page is not kept.
    minimize() {
      closeSource();
      persistence?.saveView();
      // A hidden panel would leave its open menu invisible but still open.
      closeModelMenu?.();
      panel.classList.add("is-minimized");
      panel.inert = true;
      panel.setAttribute("aria-hidden", "true");
    },
    restore({ focus = true } = {}) {
      paintPin();
      panel.classList.remove("is-minimized");
      panel.inert = false;
      panel.removeAttribute("aria-hidden");
      layout();
      if (focus) panel.focus({ preventScroll: true });
    },
    // Whether the panel's note is off screen while the panel stays up.
    setAway(away) {
      if (origin.hidden === !away) return;
      origin.hidden = !away;
      if (away) origin.classList.toggle("is-truncated", origin.scrollWidth > origin.clientWidth);
    },
    title: rootText,
    running: () => requests.running(),
    busy: () => requests.running() || history.view().turns.some(turn => turn.suggesting),
    panelState: () => ({ ...current.panelState(), nonStreaming: runtime.snapshot().nonStreaming,
      anchor: tree.anchor, top: tree.root.scrollTop, left: tree.root.scrollLeft }),
    bytes: () => meter({ explorationId, request: runtime.snapshot(), history: history.view() }),
    moveBy(dx, dy) {
      left += dx;
      top += dy;
      layout();
      changed();
    },
    snapshot() {
      const { activeId, turns } = history.view();
      return snapshot({ activeId, turns: turns.map(turn => turn.id === activeId ? { ...turn, scroll: current.scroll() } : turn) });
    },
    suspend() {
      requests.suspend();
      history.active.scroll = current.scroll();
      const saved = snapshot(history.suspend());
      close();
      return saved;
    },
    close,
  };
}

module.exports = { createSelectionPopup, placeSelectionButton, passageRange, highlightSlot };
