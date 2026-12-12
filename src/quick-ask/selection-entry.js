const { MarkdownView, Menu, editorLivePreviewField } = require("obsidian");
const { captureFromState } = require("./drag-source");
const { createSelectionPopup, placeSelectionButton } = require("./selection-popup");
const { t } = require("./i18n");
const { createSelectionStore } = require("./selection-state");
const { createExplorationTray } = require("./selection-tray");
const { explorationTitle } = require("./selection-transfer");
const { labelWithHiddenText } = require("./hidden-label");

const CASCADE = 28;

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
  inspect,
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

    function followNotes() {
      for (const entry of entries.values()) {
        const view = visibleView(entry.source.path);
        entry.away = !view;
        if (view && view !== entry.source.view) entry.source = sourceForView(view) ?? entry.source;
        display(entry);
      }
    }

    function focusNote(entry) {
      const { source, beforePopup } = entry;
      if (source.path === source.view.file?.path && source.scroller.isConnected
        && beforePopup?.isConnected && !tray.contains(beforePopup)) beforePopup.focus({ preventScroll: true });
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
      if (active && active !== doc.body && !tray.contains(active)) entry.beforePopup = active;
      else if (!entry.source.view.containerEl.contains(entry.beforePopup)) entry.beforePopup = null;
      entry.minimized = false;
      entry.unread = false;
      entry.away = !visibleView(entry.source.path);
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
      if (save) store.save(entry.id, note.path, entry.popup.title, { ...entry.popup.suspend(), sourcePosition: entry.sourcePosition });
      else entry.popup.close();
      if (note.path === note.view.file?.path && note.scroller.isConnected) {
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

    function mount(note, { id = allocateId(), saved = null } = {}) {
      clearButton();
      const active = doc.activeElement;
      const entry = { id, source: note, minimized: false, away: false, pinned: false, unread: false, shown: true, z: 0,
        beforePopup: tray.contains(active) ? null : active };
      entry.sourcePosition = saved?.sourcePosition ?? { mode: note.mode, top: note.scroller.scrollTop,
        left: note.scroller.scrollLeft, line: note.view.currentMode?.getScroll?.() };
      lastMarkdownView = note.view;
      entry.popup = createSelectionPopup({ path: note.path, readNote: note.read, text: note.text, capture: note.capture, saved,
        anchor: note.rect ?? note.origin.getBoundingClientRect(), doc, environment, settings, translate,
        container: panelLayer(),
        explorationDrag,
        async onTransfer(transfer, sessionId, selection) {
          const text = await Promise.resolve().then(() => entry.source.read()).catch(() => null);
          await transferExploration(transfer, text, sessionId, selection);
        },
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
          if (!pinned && entry.away) ui.notice(translate("explore.unpinnedAway", { name: explorationTitle(entry.source.path) }));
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
      if (!isEnabled() || !intent.origin.isConnected || intent.view.file?.path !== intent.path) return;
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

    // The tray lists the current note's minimized explorations and every
    // minimized pinned one, plus ones saved when another window closed. Each
    // chip restores or closes one.
    function trayItems(note) {
      return [
        ...[...entries.values()].filter(entry => entry.minimized && (entry.pinned || entry.source.path === note.path)).map(entry => ({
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
        (selected && readingNote(selected)) || (liveEditor?.hasFocus && liveNote(liveEditor))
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
      const intent = selected && readingNote(selected);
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
    const onResize = () => { clearButton(); refreshTray(); };
    win.addEventListener("resize", onResize);
    documents.set(doc, { open, schedule, clearButton, setActiveLeaf, refreshTray, positionTray: tray.position,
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
  owner.registerEvent(workspace.on("resize", () => {
    for (const state of documents.values()) state.positionTray();
  }));
  owner.registerEvent(workspace.on("layout-change", () => {
    for (const state of documents.values()) state.layoutChanged();
  }));
  owner.register(() => store.clear());
  const registration = { refresh() {
    for (const state of documents.values()) {
      state.clearButton();
      state.schedule();
      state.refreshPopup();
      state.refreshTray();
    }
  } };
  inspect?.({
    store, allocateId, refresh: registration.refresh,
    minimizedEntries: () => [...documents.values()].flatMap(state => state.minimizedEntries()),
  });
  return registration;
}

module.exports = { registerSelectionExploration };
