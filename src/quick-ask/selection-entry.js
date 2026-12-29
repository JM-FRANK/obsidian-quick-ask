const { MarkdownView, Menu, editorLivePreviewField } = require("obsidian");
const { captureFromState } = require("./drag-source");
const { createSelectionPopup, placeSelectionButton } = require("./selection-popup");
const { t, resolveLanguage } = require("./i18n");
const { createExplorationTray } = require("./selection-tray");
const { createSidebarDrawer } = require("./sidebar-drawer");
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
  inspect, sidebar = null, storage,
}) {
  const workspace = owner.app.workspace;
  const documents = new Map();
  const editors = new WeakMap();
  const { store } = storage;
  const allocateId = () => globalThis.crypto.randomUUID();
  const ready = storage.start(refreshTrays);
  const translate = (key, values) => t(settings(), key, values);
  const showNoteButton = () => settings().quickAsk?.selectionAskButton === true;

  function noteSource(view, origin, cm) {
    const path = view.file?.path;
    if (!path) return null;
    const scroller = cm?.scrollDOM ?? origin;
    return { path, view, origin, scroller, mode: view.getMode(),
      read: (current = path) => cm && view.file?.path === current ? cm.state.doc.toString() : environment.vault.readText(current) };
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

  function isOnScreen(view) {
    const bounds = view.containerEl.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0;
  }

  const shownSession = view => isOnScreen(view) ? sessionOf(view) : null;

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
    storage.notify();
  }

  function attach(doc) {
    const win = doc.defaultView;
    if (!win) return () => {};
    const { ui } = environment;
    const entries = () => store.entries(doc);
    let layer = null;
    let stack = 0;
    let lastMarkdownView = null;
    let shownSessionId = null;
    const tray = createExplorationTray({ doc, ui, translate, noteElement: () => lastMarkdownView?.contentEl });
    const inTray = node => tray.contains(node) || sidebarDrawer?.contains(node) === true;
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

    const shown = () => entries().filter(entry => entry.shown);
    const frontmost = () => shown().reduce((top, entry) => (!top || entry.card.z > top.card.z ? entry : top), null);

    function raise(card) {
      store.touch(card);
      if (card.z === stack && stack) return;
      card.z = ++stack;
      card.body.entry.popup.root.style.zIndex = String(card.z);
    }

    // A pinned panel stays up while its note is off screen.
    function display(card, { focus = false } = {}) {
      const entry = card.body?.entry;
      const visible = !card.minimized && (!card.away || card.pinned);
      if (!entry) {
        if (visible && !card.body) void resume(card.id, "automatic");
        return;
      }
      entry.popup.setAway(visible && card.away);
      if (entry.shown === visible) {
        if (visible && focus) entry.popup.restore({ focus });
        return;
      }
      entry.shown = visible;
      storage.notify();
      if (visible) {
        store.touch(card);
        entry.popup.restore({ focus });
      } else {
        clearButton();
        entry.popup.minimize();
        store.trim();
      }
    }

    // A note is on screen when a Markdown view in this window shows it in a
    // visible tab. Panels follow their note: they hide while it is off screen
    // and come back, in the state they had, when it returns. Pinned panels
    // stay up, and their tray chips appear with every note.
    function visibleView(path) {
      if (!environment.vault.exists(path)) return null;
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

    function sourceView(card) {
      return card.sessionId ? sessionShownIn(card.sessionId) : visibleView(card.path);
    }

    function prepareRestore(card, view, fromDrawer) {
      card.away = !view;
      if (fromDrawer && card.away && !card.pinned) {
        card.pinned = true;
        card.autoPinned = true;
      }
    }

    function followNotes() {
      for (const card of store.windowCards(doc)) {
        const entry = card.body?.entry;
        const view = sourceView(card);
        card.away = !view;
        if (entry && card.sessionId) entry.source.view = view;
        else if (entry && view && view !== entry.source.view) entry.source = sourceForView(view) ?? entry.source;
        entry?.popup.sourceChanged();
        display(card);
      }
    }

    function sourceConnected(source) {
      return source.kind === "sidebar" ? source.view?.containerEl.isConnected && sessionOf(source.view) === source.sessionId
        : source.path === source.view?.file?.path && source.scroller.isConnected;
    }

    function focusNote(entry, beforePopup = entry.card.beforePopup?.deref()) {
      if (sourceConnected(entry.source)
        && beforePopup?.isConnected && !inTray(beforePopup)) beforePopup.focus({ preventScroll: true });
    }

    function minimize(entry, { restoreFocus = false } = {}) {
      clearButton();
      if (entry.card.minimized) return;
      // Read focus before the panel turns inert and drops it.
      const shouldRestore = restoreFocus && entry.popup.root.contains(doc.activeElement);
      entry.card.minimized = true;
      if (entry.card.autoPinned) {
        entry.card.pinned = false;
        entry.card.autoPinned = false;
      }
      store.toFront(entry.card);
      display(entry.card);
      if (shouldRestore) focusNote(entry);
      refreshTrays();
      // It went to its note's tray, or else into the drawer.
      if (entry.card.sessionId || (entry.card.away && !entry.card.pinned)) sidebarDrawer?.nudge();
    }

    function rememberFocus(card, note) {
      // Activating a tray chip focuses that chip, which is about to be
      // removed. Keep the note focus recorded before minimizing in that case.
      const active = doc.activeElement;
      if (active && active !== doc.body && !inTray(active)) card.beforePopup = new WeakRef(active);
      else if (!note.view?.containerEl.contains(card.beforePopup?.deref())) card.beforePopup = null;
    }

    function restore(entry, fromDrawer = false) {
      rememberFocus(entry.card, entry.source);
      entry.card.minimized = false;
      entry.card.unread = false;
      prepareRestore(entry.card, sourceView(entry.card), fromDrawer);
      raise(entry.card);
      display(entry.card, { focus: true });
      refreshTrays();
    }

    function closeEntry(entry, { returnToNote = false, restoreFocus = false } = {}) {
      clearButton();
      const card = store.get(entry.id);
      if (card?.body?.entry !== entry) return;
      const shouldRestore = restoreFocus && entry.popup.root.contains(doc.activeElement);
      const note = entry.source;
      const beforePopup = card.beforePopup?.deref();
      void storage.discard([card]);
      if (note.kind !== "sidebar" && sourceConnected(note)) {
        if (shouldRestore) focusNote(entry, beforePopup);
        if (returnToNote) restoreSourcePosition(note, entry.sourcePosition);
      }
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
      if (store.get(entry.id)?.body?.entry !== entry) return;
      if (turn && turn.status !== "running" && !entry.shown) entry.card.unread = true;
      refreshTrays();
      store.trim();
    }

    // A note panel opens beside its selection. A sidebar panel opens beside
    // the whole sidebar, on the side facing the main area, level with the
    // selection; it can then be dragged anywhere in the window.
    function sourceAnchor(note) {
      const rect = note.rect ?? note.origin.getBoundingClientRect();
      if (note.kind !== "sidebar" || !note.view) return rect;
      const pane = note.view.containerEl.getBoundingClientRect();
      return { left: pane.left, right: pane.right, top: rect.top, bottom: rect.bottom, width: pane.width, height: rect.height };
    }

    function mount(note, card = null, saved = null, mode = "selection") {
      const automatic = mode === "automatic";
      card ??= store.add({ id: allocateId(), title: note.text, path: note.path ?? null, lastUsed: environment.scheduler.now(),
        ...(note.sessionId && { sessionId: note.sessionId }) });
      const { id } = card;
      if (!automatic) {
        clearButton();
        rememberFocus(card, note);
        card.unread = false;
      }
      const entry = { id, card, source: note, shown: true };
      const fromSidebar = note.kind === "sidebar";
      const session = fromSidebar ? sidebar.describe(note.sessionId) : null;
      if (fromSidebar) {
        note.name = session.title;
        entry.sourcePosition = null;
      }
      else {
        entry.sourcePosition = saved?.sourcePosition ?? (note.scroller && { mode: note.mode, top: note.scroller.scrollTop,
          left: note.scroller.scrollLeft, line: note.view.currentMode?.getScroll?.() });
        if (!automatic && mode !== "drawer" && note.view) lastMarkdownView = note.view;
      }
      entry.persistence = storage.connect(card, saved, () => ({ ...entry.popup.snapshot(), sourcePosition: entry.sourcePosition }));
      entry.popup = createSelectionPopup({
        explorationId: id, isPinned: () => card.pinned, focusOnOpen: !automatic, panelState: card.panel,
        persistence: entry.persistence,
        ...(fromSidebar ? {
          sidebar: { sessionId: note.sessionId, messageKey: note.messageKey, text: note.text, before: note.before, after: note.after,
            ...session },
          sourceName: note.name,
          sessionTitle: () => sidebar.describe(note.sessionId).title,
          original: { exists: () => sidebar.exists(note.sessionId), open: () => void sidebar.open(note.sessionId) },
          onTransfer: (transfer, sessionId, selection) => transferExploration(transfer, null, sessionId, selection),
        } : { path: note.path, readNote: () => entry.source.read(entry.source.path), capture: note.capture,
          original: { exists: () => environment.vault.exists(entry.source.path),
            open: event => void environment.workspace.openNote(entry.source.path, event) },
          async onTransfer(transfer, sessionId, selection) {
            const text = await Promise.resolve().then(() => entry.source.read(entry.source.path)).catch(() => null);
            await transferExploration(transfer, text, sessionId, selection);
          } }),
        text: note.text, saved, anchor: sourceAnchor(note), doc, environment, settings, translate,
        container: panelLayer(),
        explorationDrag,
        onChange: turn => activity(entry, turn),
        // The panel focuses itself while it is created, before entry.popup exists.
        onActivate: () => { if (card.body?.entry === entry) raise(card); },
        // Window-style controls: minimize keeps the exploration live in the
        // tray; close discards it and, only when the setting is on, returns
        // the note to where the exploration started.
        onPin(pinned) {
          const automaticPin = card.autoPinned;
          card.autoPinned = false;
          card.pinned = pinned;
          if (!pinned && card.away) {
            minimize(entry);
            if (automaticPin) return;
            if (card.sessionId) ui.notice(translate("explore.unpinnedAwaySession", { name: entry.source.name }));
            else if (environment.vault.exists(card.path)) ui.notice(translate("explore.unpinnedAway", { name: explorationTitle(entry.source) }));
            return;
          }
          display(card);
          refreshTrays();
        },
        onMinimize: () => minimize(entry, { restoreFocus: true }),
        onClose: () => closeEntry(entry, {
          returnToNote: settings().quickAsk?.selectionCloseReturnsToNote === true, restoreFocus: true,
        }),
      });
      store.mount(card, doc, entry);
      card.panel = null;
      if (automatic) entry.popup.root.style.zIndex = String(card.z);
      else raise(card);
      entry.popup.setAway(card.away);
      if (!saved?.geometry) cascade(entry);
      refreshTrays();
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
      mount(intent);
    }

    function resume(id, mode = "tray") {
      const fromDrawer = mode === "drawer";
      const loading = store.restore(id, doc, (card, saved) => {
        if (!isEnabled() || !documents.has(doc)) return;
        const view = sourceView(card);
        let note;
        if (card.sessionId) {
          const source = saved.request?.sidebar;
          if (source?.sessionId !== card.sessionId || (!fromDrawer && !view)) return;
          note = sidebarSource(view, { ...source, origin: view?.containerEl ?? doc.body });
        } else {
          if (!fromDrawer && !card.pinned && (!view || (mode === "tray" && view !== lastMarkdownView))) return;
          note = sourceForView(view) ?? { path: card.path, origin: doc.body, read: path => environment.vault.readText(path) };
        }
        prepareRestore(card, view, fromDrawer);
        mount(note, card, saved, mode);
      });
      refreshTrays();
      return loading.finally(refreshTrays);
    }

    function drawerCard(id) {
      const card = store.get(id);
      return card && store.availableIn(card, doc) && documents.has(doc) ? card : null;
    }

    // Every exploration this window can open, whatever its source.
    const explorations = {
      list() {
        const sessions = new Map(sidebar.sessions().map(session => [session.id, session.title]));
        const items = [];
        for (const card of store.all()) {
          if (!store.availableIn(card, doc)) continue;
          const { id, title, path, sessionId, lastUsed, unread } = card;
          const entry = card.body?.entry;
          items.push({
            id, title, path, sessionId, sourceKind: sessionId ? "sidebar" : "note",
            sourceName: sessionId ? sessions.get(sessionId) || translate("sidebar.untitled") : explorationTitle(card),
            missing: sessionId ? !sessions.has(sessionId) : !environment.vault.exists(path),
            currentSession: sessionId === shownSessionId && shownSessionId !== null,
            lastUsed, unread, running: entry?.popup.running() ?? false, open: entry?.shown ?? false,
          });
        }
        return items.sort((a, b) => b.lastUsed - a.lastUsed);
      },
      subscribe: listener => storage.subscribe(doc, listener),
      async open(id) {
        const card = drawerCard(id);
        if (!card) return;
        if (card.body?.entry) restore(card.body.entry, true);
        else await resume(id, "drawer");
      },
      async delete(id) {
        const card = drawerCard(id);
        if (card) await storage.discard([card]);
      },
    };
    // The sidebar's drawer holds the sessions and all explorations. Those
    // started from a session have no other place to minimize to.
    const sidebarDrawer = sidebar ? createSidebarDrawer({ doc, ui, translate, explorations,
      language: () => resolveLanguage(settings()), now: environment.scheduler.now }) : null;

    function handleState(sessionId) {
      const state = { count: 0, unread: false, running: false };
      for (const card of store.all()) {
        if (!store.availableIn(card, doc)) continue;
        state.count += 1;
        if (!sessionId || card.sessionId !== sessionId) continue;
        state.unread ||= card.unread;
        state.running ||= card.body?.entry?.popup.running() ?? false;
      }
      return state;
    }

    function trayItems(source) {
      return store.trayCards(source, doc).filter(card => environment.vault.exists(card.path))
        .map(card => ({
          key: card.id, title: card.title, running: card.body?.entry?.popup.running() ?? false, unread: card.unread,
          restore: () => card.body?.entry ? restore(card.body.entry) : resume(card.id),
          close() {
            if (card.body?.entry) return closeEntry(card.body.entry);
            if (store.get(card.id) === card) void storage.discard([card]);
          },
        }));
    }

    function refreshTray() {
      const note = isEnabled() ? sourceForView(lastMarkdownView) : null;
      tray.render(note && environment.vault.exists(note.path) ? trayItems(note) : []);
      const view = (isEnabled() && sidebarViews(doc).find(isOnScreen)) || null;
      const sessionId = view && sessionOf(view);
      if (shownSessionId !== sessionId) {
        shownSessionId = sessionId;
        storage.notify();
      }
      sidebarDrawer?.render(view?.controller ?? null, handleState(sessionId));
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
      if (!entries().length && !canAskFromNote) return;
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
    const onResize = () => { clearButton(); refreshTray(); sidebarDrawer?.position(); };
    win.addEventListener("resize", onResize);
    documents.set(doc, { open, schedule, clearButton, setActiveLeaf, refreshTray,
      positionTray() { tray.position(); sidebarDrawer?.position(); },
      ...(inspect && { explorations, minimizedEntries: () => entries().filter(entry => entry.card.minimized) }),
      layoutChanged() { followNotes(); refreshTray(); },
      refreshPopup() { for (const entry of entries()) entry.popup.refresh(); },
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
      for (const card of store.windowCards(doc)) {
        if (!card.minimized) store.toFront(card);
        const entry = card.body?.entry;
        if (entry) store.save(card, { ...entry.popup.suspend(), sourcePosition: entry.sourcePosition });
      }
      storage.release(doc);
      refreshTrays();
      tray.remove();
      sidebarDrawer?.remove();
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
  function layoutChanged() {
    for (const state of documents.values()) state.layoutChanged();
  }
  owner.registerEvent(workspace.on("layout-change", layoutChanged));
  // Desktop Obsidian emits a separate rename for each descendant of
  // a moved folder. Match only exact paths, including unopened cards.
  const vault = owner.app.vault;
  owner.registerEvent(vault.on("rename", (file, oldPath) => {
    const path = file.path;
    void ready.then(() => {
      if (isEnabled() && storage.rename(oldPath, path)) {
        layoutChanged();
        storage.notify();
      }
    });
  }));
  for (const name of ["create", "delete"]) owner.registerEvent(vault.on(name, file => {
    if (store.hasSource({ path: file.path })) {
      layoutChanged();
      storage.notify();
    }
  }));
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
    sessionsChanged: layoutChanged,
  };
  inspect?.({
    store, allocateId, refresh: registration.refresh,
    explorations: doc => documents.get(doc)?.explorations,
    minimizedEntries: () => [...documents.values()].flatMap(state => state.minimizedEntries()),
  });
  return registration;
}

module.exports = { registerSelectionExploration };
