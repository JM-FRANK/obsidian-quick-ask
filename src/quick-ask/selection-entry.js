const { MarkdownView, Menu, editorLivePreviewField } = require("obsidian");
const { captureFromState } = require("./drag-source");
const { createSelectionPopup, placeSelectionButton } = require("./selection-popup");
const { t } = require("./i18n");
const { createSelectionStore } = require("./selection-state");
const { createExplorationTray } = require("./selection-tray");
const { createExplorationDrawer } = require("./selection-drawer");
const { explorationTitle } = require("./selection-transfer");
const { labelWithHiddenText } = require("./hidden-label");

const CASCADE = 28;
// Rendered characters kept on each side of a sidebar selection, so the model
// can tell repeated words apart.
const SIDEBAR_CONTEXT = 80;

function asElement(node) {
  return node?.nodeType === 1 ? node : node?.parentElement;
}

function documentSelection(doc) {
  const selection = doc.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const range = selection.getRangeAt(0);
  const rects = range.getClientRects();
  const rect = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
    ? rects[0] : rects[rects.length - 1];
  return rect ? { range, rect, text } : null;
}

function registerSelectionExploration(owner, {
  environment, settings, EditorView, editorInfoField, observeWindowDocuments, isEnabled, transferExploration, explorationDrag,
  inspect, sidebar = null,
}) {
  const workspace = owner.app.workspace;
  const documents = new Map();
  const editors = new WeakMap();
  const store = createSelectionStore();
  let nextExplorationId = 1;
  const allocateId = () => nextExplorationId++;
  let budgetWarned = false;
  const translate = (key, values) => t(settings(), key, values);
  const showNoteButton = () => settings().quickAsk?.selectionAskButton === true;

  function noteSource(view, origin, cm) {
    const path = view.file?.path;
    if (!path) return null;
    const scroller = cm?.scrollDOM ?? origin;
    return { path, view, origin, scroller, mode: view.getMode(),
      read: () => cm && view.file?.path === path ? cm.state.doc.toString() : environment.vault.readText(path) };
  }

  function sourceForView(view) {
    if (!(view instanceof MarkdownView) || !view.contentEl.isConnected) return null;
    const cm = editors.get(view.editor);
    const preview = view.contentEl.querySelector(".markdown-preview-view");
    if (view.getMode() === "preview") return noteSource(view, preview ?? view.contentEl);
    if (cm?.state.field(editorLivePreviewField, false) !== true) return null;
    return noteSource(view, cm.dom, cm);
  }

  function readingNote(selection) {
    const { range } = selection;
    const preview = asElement(range.startContainer)?.closest(".markdown-preview-view");
    if (!preview?.contains(range.endContainer)) return null;
    const view = workspace.getLeavesOfType("markdown").map(leaf => leaf.view).find(view =>
      view instanceof MarkdownView && view.getMode() === "preview" && view.contentEl.contains(preview));
    const source = view && noteSource(view, preview);
    return source ? { ...selection, ...source } : null;
  }

  function liveNote(cm) {
    if (!cm?.dom.isConnected || cm.state.field(editorLivePreviewField, false) !== true) return null;
    const info = cm.state.field(editorInfoField, false);
    const capture = captureFromState({ state: cm.state, info });
    if (!capture?.text.trim()) return null;
    const view = workspace.getLeavesOfType("markdown").map(leaf => leaf.view).find(view =>
      view instanceof MarkdownView && view.editor === info.editor && view.file?.path === capture.path && view.contentEl.contains(cm.dom));
    const source = view && noteSource(view, cm.dom, cm);
    if (!source) return null;
    const { main } = cm.state.selection;
    const rect = cm.coordsAtPos(main.head, main.head > main.anchor ? -1 : 1)
      ?? cm.coordsAtPos(main.anchor) ?? cm.dom.getBoundingClientRect();
    const { text, from, to, startLine, startColumn } = capture;
    return { ...source, text, rect, capture: { from, to, startLine, startColumn } };
  }

  // Quick Ask views in one window. A view shows one session at a time.
  function sidebarViews(doc) {
    if (!sidebar) return [];
    return workspace.getLeavesOfType(sidebar.viewType).map(leaf => leaf.view)
      .filter(view => view?.containerEl?.ownerDocument === doc && view.containerEl.isConnected);
  }

  // The Obsidian view is a host; its controller owns the shown session.
  const sessionOf = view => view?.controller?.activeSessionId ?? null;

  function shownSession(view) {
    const bounds = view.containerEl.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0 ? sessionOf(view) : null;
  }

  // A sidebar source. Only its session and message identify it; the view is
  // whichever Quick Ask view shows that session now.
  function sidebarSource(view, { sessionId, messageKey, text, before = "", after = "", origin, rect = null, range = null }) {
    return { kind: "sidebar", sessionId, messageKey, text, before, after, view, origin, rect, range };
  }

  // The rendered text around a selection, read only when an exploration
  // starts, so finding the button or menu never copies a long message.
  function surroundingText(body, range) {
    try {
      const doc = body.ownerDocument;
      const before = doc.createRange();
      before.selectNodeContents(body);
      before.setEnd(range.startContainer, range.startOffset);
      const after = doc.createRange();
      after.selectNodeContents(body);
      after.setStart(range.endContainer, range.endOffset);
      return { before: before.toString().slice(-SIDEBAR_CONTEXT), after: after.toString().slice(0, SIDEBAR_CONTEXT) };
    } catch {
      return { before: "", after: "" };
    }
  }

  // A selection inside one settled message body of a Quick Ask view.
  // Reasoning, tools, chips and streaming answers sit outside such a body.
  function sidebarMessage(doc, selection) {
    if (!sidebar) return null;
    const { range } = selection;
    const message = asElement(range.startContainer)?.closest(".scholar-quick-ask-message-body");
    const body = message?.querySelector(":scope > .scholar-quick-ask-answer-text") ?? message;
    if (!body?.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
    const messageKey = body.closest("[data-quick-ask-message-key]")?.getAttribute("data-quick-ask-message-key");
    const view = messageKey && sidebarViews(doc).find(candidate => candidate.containerEl.contains(body));
    const sessionId = view && shownSession(view);
    if (!sessionId) return null;
    return sidebarSource(view, { sessionId, messageKey, text: selection.text, origin: body, rect: selection.rect, range });
  }

  function refreshTrays() {
    for (const state of documents.values()) state.refreshTray();
  }

  // Remind once when all explorations together reach the total limit. New
  // answers stay blocked until the reader closes some explorations.
  function budgetChanged() {
    const full = store.full();
    if (full && !budgetWarned) environment.ui.notice(t(settings(), "explore.full.total"));
    budgetWarned = full;
  }

  function attach(doc) {
    const win = doc.defaultView;
    if (!win) return () => {};
    const { ui } = environment;
    // Every live exploration in this window. A hidden one (minimized, or its
    // note is not on screen) keeps its panel and requests, so answers stream on.
    const entries = new Map();
    let layer = null;
    let stack = 0;
    let lastMarkdownView = null;
    const tray = createExplorationTray({ doc, ui, translate, noteElement: () => lastMarkdownView?.contentEl });
    // Sidebar explorations minimize to a drawer behind a handle in the shown
    // session's header.
    const sessionView = () => sidebarViews(doc).find(view => shownSession(view)) ?? null;
    const sidebarTray = sidebar ? createExplorationDrawer({ doc, ui, translate }) : null;
    const inTray = node => tray.contains(node) || sidebarTray?.contains(node) === true;
    let toolbar = null;
    let toolbarAction = null;
    let quoteAction = null;
    let frame = null;
    let liveEditor = null;
    let selecting = false;
    let readingMenu = null;

    function clearButton() {
      toolbar?.remove();
      toolbar = toolbarAction = quoteAction = null;
    }

    // One stacking context holds every panel, so raising a panel never lifts
    // it above Obsidian's menus and modals.
    function panelLayer() {
      if (!layer?.isConnected) layer = ui.createEl(doc.body, "div", { cls: "scholar-quick-ask-exploration-layer" });
      return layer;
    }

    const shown = () => [...entries.values()].filter(entry => entry.shown);
    const frontmost = () => shown().reduce((top, entry) => (!top || entry.z > top.z ? entry : top), null);

    function raise(entry) {
      if (entry.z === stack && stack) return;
      entry.z = ++stack;
      entry.popup.root.style.zIndex = String(entry.z);
    }

    // A pinned panel stays up while its note is off screen.
    function display(entry, { focus = false } = {}) {
      const visible = !entry.minimized && (!entry.away || entry.pinned);
      entry.popup.setAway(visible && entry.away);
      if (entry.shown === visible) {
        if (visible && focus) entry.popup.restore({ focus });
        return;
      }
      entry.shown = visible;
      if (visible) entry.popup.restore({ focus });
      else entry.popup.minimize();
    }

    // A note is on screen when a Markdown view in this window shows it in a
    // visible tab. Panels follow their note: they hide while it is off screen
    // and come back, in the state they had, when it returns. Pinned panels
    // stay up, and their tray chips appear with every note.
    function visibleView(path) {
      const views = workspace.getLeavesOfType("markdown").map(leaf => leaf.view).filter(view =>
        view instanceof MarkdownView && view.containerEl.ownerDocument === doc && view.file?.path === path);
      views.sort((a, b) => (b === lastMarkdownView) - (a === lastMarkdownView));
      return views.find(view => {
        const bounds = view.contentEl.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0;
      }) ?? null;
    }

    // A sidebar exploration is on screen while a Quick Ask view in this
    // window shows its session.
    function sessionShownIn(sessionId) {
      return sidebarViews(doc).find(view => shownSession(view) === sessionId) ?? null;
    }

    function onScreen(source) {
      return source.kind === "sidebar" ? Boolean(sessionShownIn(source.sessionId)) : Boolean(visibleView(source.path));
    }

    function followNotes() {
      for (const entry of entries.values()) {
        if (entry.source.kind === "sidebar") {
          const view = sessionShownIn(entry.source.sessionId);
          entry.away = !view;
          if (view) entry.source.view = view;
          display(entry);
          continue;
        }
        const view = visibleView(entry.source.path);
        entry.away = !view;
        if (view && view !== entry.source.view) entry.source = sourceForView(view) ?? entry.source;
        display(entry);
      }
    }

    function sourceConnected(source) {
      return source.kind === "sidebar" ? source.view.containerEl.isConnected && sessionOf(source.view) === source.sessionId
        : source.path === source.view.file?.path && source.scroller.isConnected;
    }

    function focusNote(entry) {
      const { source, beforePopup } = entry;
      if (sourceConnected(source)
        && beforePopup?.isConnected && !inTray(beforePopup)) beforePopup.focus({ preventScroll: true });
    }

    function minimize(entry, { restoreFocus = false } = {}) {
      clearButton();
      if (entry.minimized) return;
      // Read focus before the panel turns inert and drops it.
      const shouldRestore = restoreFocus && entry.popup.root.contains(doc.activeElement);
      entry.minimized = true;
      display(entry);
      if (shouldRestore) focusNote(entry);
      refreshTrays();
    }

    function restore(entry) {
      // Activating a tray chip focuses that chip, which is about to be
      // removed. Keep the note focus recorded before minimizing in that case.
      const active = doc.activeElement;
      if (active && active !== doc.body && !inTray(active)) entry.beforePopup = active;
      else if (!entry.source.view.containerEl.contains(entry.beforePopup)) entry.beforePopup = null;
      entry.minimized = false;
      entry.unread = false;
      entry.away = !onScreen(entry.source);
      raise(entry);
      display(entry, { focus: true });
      refreshTrays();
    }

    function closeEntry(entry, { save = false, returnToNote = false, restoreFocus = false } = {}) {
      clearButton();
      if (!entries.delete(entry.id)) return;
      entry.untrack();
      const shouldRestore = restoreFocus && entry.popup.root.contains(doc.activeElement);
      const note = entry.source;
      const owner = note.kind === "sidebar" ? { sessionId: note.sessionId } : note.path;
      if (save) store.save(entry.id, owner, entry.popup.title, { ...entry.popup.suspend(), sourcePosition: entry.sourcePosition });
      else entry.popup.close();
      if (note.kind !== "sidebar" && sourceConnected(note)) {
        if (shouldRestore) focusNote(entry);
        if (returnToNote) restoreSourcePosition(note, entry.sourcePosition);
      }
      refreshTrays();
      budgetChanged();
    }

    // Pixel offsets belong to one mode's scroller, so they are exact only in
    // that mode. After a Reading view / Live Preview switch, fall back to the
    // line-based position of Obsidian's public MarkdownSubView scroll API.
    function restoreSourcePosition(note, position) {
      if (!position) return;
      if (position.mode === note.view.getMode()) {
        note.scroller.scrollTop = position.top;
        note.scroller.scrollLeft = position.left;
      } else if (Number.isFinite(position.line)) note.view.currentMode?.applyScroll?.(position.line);
    }

    // A new panel opens beside its selection; when that spot is already taken
    // by another panel, it steps down and right like cascaded windows.
    function cascade(entry) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const rect = entry.popup.root.getBoundingClientRect();
        const taken = shown().some(other => {
          if (other === entry) return false;
          const box = other.popup.root.getBoundingClientRect();
          return Math.abs(box.left - rect.left) < CASCADE && Math.abs(box.top - rect.top) < CASCADE;
        });
        if (!taken) return;
        const before = rect.left + rect.top;
        entry.popup.moveBy(CASCADE, CASCADE);
        const after = entry.popup.root.getBoundingClientRect();
        if (after.left + after.top === before) return;
      }
    }

    function activity(entry, turn) {
      if (!entries.has(entry.id)) return;
      if (turn && turn.status !== "running" && !entry.shown) entry.unread = true;
      refreshTrays();
      budgetChanged();
    }

    // A note panel opens beside its selection. A sidebar panel opens beside
    // the whole sidebar, on the side facing the main area, level with the
    // selection; it can then be dragged anywhere in the window.
    function sourceAnchor(note) {
      const rect = note.rect ?? note.origin.getBoundingClientRect();
      if (note.kind !== "sidebar") return rect;
      const pane = note.view.containerEl.getBoundingClientRect();
      return { left: pane.left, right: pane.right, top: rect.top, bottom: rect.bottom, width: pane.width, height: rect.height };
    }

    function mount(note, { id = allocateId(), saved = null } = {}) {
      clearButton();
      const active = doc.activeElement;
      const entry = { id, source: note, minimized: false, away: false, pinned: false, unread: false, shown: true, z: 0,
        beforePopup: inTray(active) ? null : active };
      const fromSidebar = note.kind === "sidebar";
      const session = fromSidebar ? sidebar.describe(note.sessionId) : null;
      if (fromSidebar) {
        note.name = session.title;
        entry.sourcePosition = null;
      }
      else {
        entry.sourcePosition = saved?.sourcePosition ?? { mode: note.mode, top: note.scroller.scrollTop,
          left: note.scroller.scrollLeft, line: note.view.currentMode?.getScroll?.() };
        lastMarkdownView = note.view;
      }
      entry.popup = createSelectionPopup({
        ...(fromSidebar ? {
          sidebar: { sessionId: note.sessionId, messageKey: note.messageKey, text: note.text, before: note.before, after: note.after,
            ...session },
          sourceName: note.name,
          sessionTitle: () => sidebar.describe(note.sessionId).title,
          onTransfer: (transfer, sessionId, selection) => transferExploration(transfer, null, sessionId, selection),
        } : { path: note.path, readNote: note.read, capture: note.capture,
          async onTransfer(transfer, sessionId, selection) {
            const text = await Promise.resolve().then(() => entry.source.read()).catch(() => null);
            await transferExploration(transfer, text, sessionId, selection);
          } }),
        text: note.text, saved, anchor: sourceAnchor(note), doc, environment, settings, translate,
        container: panelLayer(),
        explorationDrag,
        admit: () => store.admit(entry.id),
        onChange: turn => activity(entry, turn),
        // The panel focuses itself while it is created, before entry.popup exists.
        onActivate: () => { if (entry.popup) raise(entry); },
        // Window-style controls: minimize keeps the exploration live in the
        // tray; close discards it and, only when the setting is on, returns
        // the note to where the exploration started.
        onPin(pinned) {
          entry.pinned = pinned;
          display(entry);
          // Unpinned away from its note, the panel goes back to that note.
          if (!pinned && entry.away) ui.notice(entry.source.kind === "sidebar"
            ? translate("explore.unpinnedAwaySession", { name: entry.source.name })
            : translate("explore.unpinnedAway", { name: explorationTitle(entry.source) }));
          refreshTrays();
        },
        onMinimize: () => minimize(entry, { restoreFocus: true }),
        onClose: () => closeEntry(entry, {
          returnToNote: settings().quickAsk?.selectionCloseReturnsToNote === true, restoreFocus: true,
        }),
      });
      entry.untrack = store.track(entry.id, () => entry.popup.bytes());
      entries.set(entry.id, entry);
      raise(entry);
      if (!saved?.geometry) cascade(entry);
      refreshTrays();
      budgetChanged();
    }

    function open(intent) {
      if (!isEnabled()) return;
      if (intent.kind === "sidebar") {
        // The message may have been withdrawn or repainted since the menu
        // opened, and a session still loading has no connection of its own.
        if (!intent.origin.isConnected || !sourceConnected(intent)) {
          ui.notice(translate("explore.failure.message-unavailable"));
          return;
        }
        if (!sidebar.describe(intent.sessionId).connection) {
          ui.notice(translate("explore.sessionLoading"));
          return;
        }
        Object.assign(intent, surroundingText(intent.origin, intent.range));
      } else if (!intent.origin.isConnected || intent.view.file?.path !== intent.path) return;
      if (store.admit()) {
        ui.notice(translate("explore.full.total"));
        return;
      }
      mount(intent);
    }

    function resumeSaved(id) {
      const note = sourceForView(lastMarkdownView);
      const taken = note && store.take(id);
      if (taken) mount(note, { id, saved: taken.snapshot });
    }

    function resumeSavedSession(id, sessionId) {
      const view = sessionShownIn(sessionId);
      const peeked = view && store.peek(id);
      const source = peeked?.snapshot.request?.sidebar;
      if (!source || !store.take(id)) return;
      mount(sidebarSource(view, { ...source, sessionId, origin: view.containerEl }), { id, saved: peeked.snapshot });
    }

    // The sidebar tray lists the shown session's minimized explorations and
    // its saved ones.
    function sessionTrayItems(sessionId) {
      return [
        ...[...entries.values()].filter(entry => entry.minimized && entry.source.sessionId === sessionId).map(entry => ({
          key: `live:${entry.id}`, title: entry.popup.title, running: entry.popup.running(), unread: entry.unread,
          restore: () => restore(entry), close: () => closeEntry(entry),
        })),
        ...store.savedForSession(sessionId).map(({ id, title }) => ({
          key: `saved:${id}`, title, running: false, unread: false,
          restore: () => resumeSavedSession(id, sessionId), close: () => { store.delete(id); refreshTrays(); budgetChanged(); },
        })),
      ];
    }

    // The tray lists the current note's minimized explorations and every
    // minimized pinned one, plus ones saved when another window closed. Each
    // chip restores or closes one.
    function trayItems(note) {
      return [
        ...[...entries.values()].filter(entry => entry.minimized && entry.source.kind !== "sidebar"
          && (entry.pinned || entry.source.path === note.path)).map(entry => ({
          key: `live:${entry.id}`, title: entry.popup.title, running: entry.popup.running(), unread: entry.unread,
          restore: () => restore(entry), close: () => closeEntry(entry),
        })),
        ...store.savedFor(note.path).map(({ id, title }) => ({
          key: `saved:${id}`, title, running: false, unread: false,
          restore: () => resumeSaved(id), close: () => { store.delete(id); refreshTrays(); budgetChanged(); },
        })),
      ];
    }

    function refreshTray() {
      const note = isEnabled() ? sourceForView(lastMarkdownView) : null;
      tray.render(note ? trayItems(note) : []);
      const view = isEnabled() ? sessionView() : null;
      const sessionId = view ? shownSession(view) : null;
      sidebarTray?.render(sessionId ? view.controller : null, sessionId, sessionId ? sessionTrayItems(sessionId) : []);
    }

    // A deleted session takes its explorations with it, live or saved.
    function forgetSession(sessionId) {
      for (const entry of [...entries.values()]) if (entry.source.sessionId === sessionId) closeEntry(entry);
    }

    function setActiveLeaf(leaf) {
      if (leaf?.view?.containerEl?.ownerDocument !== doc || !(leaf.view instanceof MarkdownView)) return;
      lastMarkdownView = leaf.view;
      followNotes();
      refreshTray();
    }

    function refresh() {
      frame = null;
      if (!isEnabled() || selecting || readingMenu || toolbar?.contains(doc.activeElement)) return;
      const canAskFromNote = showNoteButton();
      if (!entries.size && !canAskFromNote) return;
      const selected = documentSelection(doc);
      let owner = null;
      let quote = null;
      for (const entry of selected ? shown() : []) {
        quote = entry.popup.quoteAt(selected.range);
        if (quote) { owner = entry; break; }
      }
      const note = canAskFromNote && !quote && (
        (selected && (readingNote(selected) || sidebarMessage(doc, selected))) || (liveEditor?.hasFocus && liveNote(liveEditor))
      );
      const rect = quote ? selected.rect : note?.rect;
      if (!rect || rect.bottom < 0 || rect.top > win.innerHeight || rect.right < 0 || rect.left > win.innerWidth) {
        clearButton();
        return;
      }
      toolbarAction = quote ? () => owner.popup.followUp(quote) : () => {
        if (showNoteButton()) open(note);
      };
      quoteAction = quote ? () => owner.popup.draftQuote(quote) : null;
      if (!toolbar) {
        toolbar = ui.createEl(doc.body, "div", { cls: "scholar-quick-ask-explore-button", attributes: { role: "group" } });
        toolbar.addEventListener("pointerdown", event => event.preventDefault());
        for (const readAction of [() => toolbarAction, () => quoteAction]) {
          const button = ui.createEl(toolbar, "button", { attributes: { type: "button" } });
          button.addEventListener("click", () => {
            const run = readAction();
            clearButton();
            run?.();
          });
        }
        // After the two buttons, which are addressed by index. A group
        // aria-label would show as a tooltip over both buttons.
        labelWithHiddenText(ui, toolbar, translate("explore.title"));
      }
      toolbar.children[0].textContent = translate(quote ? "explore.continue" : "explore.ask");
      toolbar.children[1].hidden = !quote;
      toolbar.children[1].textContent = translate("explore.quote");
      placeSelectionButton(toolbar, rect);
    }

    function schedule() {
      if (frame === null) frame = win.requestAnimationFrame(refresh);
    }

    const onPointerDown = event => {
      if (event.button !== 0 || toolbar?.contains(event.target)) return;
      selecting = true;
      clearButton();
    };
    const onPointerEnd = () => { selecting = false; schedule(); };
    // Esc minimizes the panel that holds focus, or else the frontmost one,
    // like the − button, and never moves the note. Outside the panels, Esc
    // stays with menus, modals and editable fields such as the note editor.
    const onKeyDown = event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = asElement(event.target);
      const owner = shown().find(entry => entry.popup.root.contains(target));
      if (!owner && !toolbar?.contains(target)
        && target?.closest(".modal-container, .menu, input, textarea, select, [contenteditable=\"true\"]")) return;
      const entry = owner ?? frontmost();
      if (!entry) return;
      event.preventDefault();
      minimize(entry, { restoreFocus: true });
    };
    // The selection button is placed against the selection, so only a scroll
    // that moves the selection clears it. Another panel streaming and
    // auto-scrolling its answer must not dismiss a button elsewhere.
    const onScroll = event => {
      if (!toolbar) return;
      const target = event.target;
      const selection = doc.getSelection();
      const node = selection?.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : null;
      if (!node || target === doc || target === doc.documentElement || !target.contains || target.contains(node)) clearButton();
    };

    // Reading View has no editor-menu hook for a text selection. Provide the
    // Obsidian Menu only on the selected text and keep Copy available there.
    function onContextMenu(event) {
      if (!isEnabled() || event.defaultPrevented) return;
      const selected = documentSelection(doc);
      const intent = selected && (readingNote(selected) || sidebarMessage(doc, selected));
      if (!intent?.origin.contains(event.target)) return;
      const fromKeyboard = event.clientX === 0 && event.clientY === 0;
      if (!fromKeyboard && !Array.from(intent.range.getClientRects()).some(rect =>
        event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom)) return;
      event.preventDefault();
      event.stopPropagation();
      clearButton();
      readingMenu?.hide();
      const menu = new Menu().setUseNativeMenu(false);
      readingMenu = menu;
      menu.onHide(() => { if (readingMenu === menu) readingMenu = null; });
      menu.addItem(item => item.setTitle(translate("explore.copySelection")).setIcon("copy").onClick(() => {
        void ui.writeClipboard(intent.text, intent.origin).catch(() => ui.notice(translate("composer.copyFailed")));
      }));
      addAskItem(menu, () => open(intent));
      menu.showAtPosition({ x: fromKeyboard ? intent.rect.left : event.clientX,
        y: fromKeyboard ? intent.rect.bottom : event.clientY }, doc);
    }

    const listeners = [
      ["selectionchange", schedule], ["pointerdown", onPointerDown, true], ["pointerup", onPointerEnd, true],
      ["pointercancel", onPointerEnd, true], ["keydown", onKeyDown], ["scroll", onScroll, true], ["contextmenu", onContextMenu, true],
    ];
    for (const [type, listener, capture] of listeners) doc.addEventListener(type, listener, capture);
    const onBlur = () => { selecting = false; clearButton(); };
    win.addEventListener("blur", onBlur);
    const onResize = () => { clearButton(); refreshTray(); sidebarTray?.position(); };
    win.addEventListener("resize", onResize);
    documents.set(doc, { open, schedule, clearButton, setActiveLeaf, refreshTray, forgetSession,
      positionTray() { tray.position(); sidebarTray?.position(); },
      ...(inspect && { minimizedEntries: () => [...entries.values()].filter(entry => entry.minimized) }),
      layoutChanged() { followNotes(); refreshTray(); },
      refreshPopup() { for (const entry of entries.values()) entry.popup.refresh(); },
      updateEditor(cm) {
        if (liveEditor !== cm) {
          liveEditor = cm;
          refreshTray();
        }
        schedule();
      },
    });
    setActiveLeaf(workspace.activeLeaf);
    return () => {
      documents.delete(doc);
      if (frame !== null) win.cancelAnimationFrame(frame);
      for (const [type, listener, capture] of listeners) doc.removeEventListener(type, listener, capture);
      win.removeEventListener("blur", onBlur);
      win.removeEventListener("resize", onResize);
      readingMenu?.hide();
      // Closing a window keeps its explorations for another window; disabling
      // Quick Ask discards them (the store is cleared on unload).
      for (const entry of [...entries.values()]) closeEntry(entry, { save: isEnabled() });
      tray.remove();
      sidebarTray?.remove();
      layer?.remove();
    };
  }

  function addAskItem(menu, ask) {
    menu.addItem(item => item.setTitle(translate("explore.menu")).setIcon("message-circle-question").onClick(ask));
  }

  owner.registerEvent(workspace.on("editor-menu", (menu, editor) => {
    if (!isEnabled()) return;
    const intent = liveNote(editors.get(editor));
    if (!intent) return;
    const current = documents.get(intent.origin.ownerDocument);
    if (!current) return;
    current.clearButton();
    addAskItem(menu, () => current.open(intent));
  }));

  // Track the real selection transaction, including when CodeMirror draws
  // the selection in a layer and the DOM Selection itself stays collapsed.
  if (EditorView && editorInfoField && editorLivePreviewField) {
    owner.registerEditorExtension(EditorView.updateListener.of(({ view, state, selectionSet, focusChanged, docChanged }) => {
      const info = state.field(editorInfoField, false);
      if (!info?.editor) return;
      editors.set(info.editor, view);
      if (view.hasFocus && (selectionSet || focusChanged || docChanged)) documents.get(view.dom.ownerDocument)?.updateEditor(view);
    }));
  }

  observeWindowDocuments(owner, workspace.containerEl?.ownerDocument ?? globalThis.document, attach);
  function activeLeafChanged(leaf) {
    const doc = leaf?.view?.containerEl?.ownerDocument;
    documents.get(doc)?.setActiveLeaf(leaf);
  }
  owner.registerEvent(workspace.on("active-leaf-change", activeLeafChanged));
  owner.registerEvent(workspace.on("file-open", () => activeLeafChanged(workspace.activeLeaf)));
  // A sidebar collapsing or expanding resizes the workspace, which can hide
  // or reveal the session a sidebar exploration belongs to.
  // Coalesced to one pass per frame while a sidebar is dragged.
  let resizeFrame = null;
  owner.registerEvent(workspace.on("resize", () => {
    for (const state of documents.values()) state.positionTray();
    if (!sidebar || resizeFrame !== null) return;
    const win = workspace.containerEl?.ownerDocument?.defaultView ?? globalThis;
    resizeFrame = win.requestAnimationFrame(() => {
      resizeFrame = null;
      for (const state of documents.values()) state.layoutChanged();
    });
  }));
  owner.register(() => {
    if (resizeFrame !== null) (workspace.containerEl?.ownerDocument?.defaultView ?? globalThis).cancelAnimationFrame(resizeFrame);
  });
  owner.registerEvent(workspace.on("layout-change", () => {
    for (const state of documents.values()) state.layoutChanged();
  }));
  owner.register(() => store.clear());
  const registration = {
    refresh() {
      for (const state of documents.values()) {
        state.clearButton();
        state.schedule();
        state.refreshPopup();
        state.refreshTray();
      }
    },
    // A Quick Ask view switched or reloaded its session.
    sessionsChanged() {
      for (const state of documents.values()) state.layoutChanged();
    },
    forgetSession(sessionId) {
      for (const state of documents.values()) state.forgetSession(sessionId);
      for (const { id, sessionId: owner } of store.listSaved()) if (owner === sessionId) store.delete(id);
      refreshTrays();
      budgetChanged();
    },
  };
  inspect?.({
    store, allocateId, refresh: registration.refresh,
    minimizedEntries: () => [...documents.values()].flatMap(state => state.minimizedEntries()),
  });
  return registration;
}

module.exports = { registerSelectionExploration };
