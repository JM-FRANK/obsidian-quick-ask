const { modelChoices, changedConnection, selectionLabel, recoverableDraft, inheritSessionRole, hasPendingDraft, hasQuestionHistory } = require("./session-editing");
const { imageMime, imagePaths, imageError, IMAGE_MAX_COUNT } = require("./images");
const { appendImageDraft, imageDraftPaths } = require("./image-drafts");
const { renderImages } = require("./image-ui");
const { activeProfile, profileName, normalizeProfiles } = require("./profiles");
const { RENDERER_VERSION } = require("./prompt-renderer");
const { REASONING_LEVELS } = require("./reasoning");
const { sessionNavigation, createSessionActionQueue, adoptUnassignedDraft, moveUnsentDraft } = require("./session-navigation");
const { prepareSubmission, recoverSubmittedDraft } = require("./submission-state");
const { commandFromDraft } = require("./composer-commands");
const { createScrollFollow, jumpVisible } = require("./stream-presentation");
const { processParts } = require("./turn-process");
const { normalizeDisplaySettings, conversationStyles, sessionContextWindow, sessionSupportsImages } = require("./settings");
const { resolveLanguage } = require("./i18n");
const { createConversationRenderer } = require("./conversation-renderer");
const { conversationFromRecords, incompleteNotice, needsIncompleteNotice, imageSlots, omitImages, questionFromInput, questionAccepted, messageKey } = require("./conversation-messages");
const { switchEntries } = require("./session-switch");
const { replayRecords, compareSessions } = require("./sessions");
const { historyPageStart } = require("./history-window");
const { createSessionSearchBar } = require("./session-search-view");
const { selectionSnapshots } = require("./history-selections");
const { explorationTitle, explorationTurnCount } = require("./selection-transfer");
const { MIN_INPUT_HEIGHT, inputHeight, draggedInputHeight, availableInputHeight } = require("./composer-layout");
const {
  createPendingContext, addFile, addSelection, removeFile, removeSelection, removeExplorations,
  derivePendingView,
} = require("./pending-context");
const { supportedReferences, canReferencePath } = require("./file-input");
const { validateDrop, isAcceptedDropTarget } = require("./drag-source");
const { createPdfAttachments, pdfRows, syncPdfChips, renamePdfDraft, pageChoice, restorePdfDraft, settlePdfDraft, setPdfPages, removePdfDraft } = require("./pdf-attachments");
const { createPdfRows } = require("./pdf-rows");
const { selectionPages } = require("./pdf-pages");
const { renamePdfSelections } = require("./pdf-input");
const { pdfSources, toolReadPages, removedPageImages } = require("./pdf-sources");

// How far below the top a found passage rests, so what leads up to it shows too.
const LEAD_IN = 130;

// The Quick Ask sidebar: a real Obsidian ItemView built through the host
// capability slices. It owns the session header, the scrollable conversation
// area, the two pending-context stacks above the composer, and the composer
// itself. Presentation state here is deliberately separate from internal
// Context tracking; a visible File Row is not the tracked-file model.

const { QUICK_ASK_VIEW_TYPE } = require("./view-type");
const { formatTokens, formatPercent, occupancyColor } = require("./tokens");

// Open sidebars, so a streaming turn that belongs to a background session can
// still update the view that is showing it. The plugin may open more than one
// Quick Ask leaf in a pop-out window.
const openViews = new Set();

class QuickAskView {
  constructor(leaf, {
    environment, sessionStore, getSettings, t: translate, createComposer = null, viewType = QUICK_ASK_VIEW_TYPE,
    conversation = null, trackerFor = null, getConfig = () => ({}), deleteSessionData = null, countExplorations = null,
    captureHolder = null, explorationDrag = null, retrieveResponse = null, onSessionShown = null,
    drafts = new Map(), sessionActions = createSessionActionQueue(),
  }) {
    this.leaf = leaf;
    this.environment = environment;
    this.viewType = viewType;
    this.sessionStore = sessionStore;
    this.getSettings = getSettings;
    this.t = translate;
    this.ui = environment.ui;
    this.pending = createPendingContext();
    this.expanded = false;
    this.sessions = [];
    this.activeSessionId = null;
    // The session whose turn this view is watching; switching sessions only
    // changes what is displayed, never what keeps running.
    this.trackedSessionId = null;
    this.imageChanges = [];
    this.messages = [];
    this.conversationRenderer = createConversationRenderer({
      environment,
      translate: (key, values) => this.t(this.getSettings(), key, values),
      language: () => resolveLanguage(this.getSettings()),
      onLayout: () => this.historyLayoutChanged(),
      onToggle: () => {
        this.scrollFollow.pause();
        this.captureHistoryAnchor();
      },
      onRetry: submission => this.send(submission),
      onRetryFailed: () => this.retryFailedSubmission(),
    });
    this.createComposer = createComposer;
    this.pdfAttachments = createPdfAttachments({
      prepare: (path, options) => environment.pdfs.prepare(path, options),
      exists: path => {
        const file = environment.vault.resolveReference(path);
        return file.status !== "missing" && file.path === path;
      },
      onChange: () => { if (this.mounted) this.renderPending(); },
    });
    this.pdfRowViews = createPdfRows({
      ui: environment.ui,
      translate: (key, values) => this.t(this.getSettings(), key, values),
      onPages: (row, pages) => { this.pending = setPdfPages(this.pending, row.path, pages, row.chip); this.saveDraft(); },
      onRemove: path => this.removePdf(path),
      onSubmit: () => { void this.send(); },
    });
    // PDF page images removed while each session's last question was prepared.
    this.removedPdfPages = new Map();
    this.runtime = conversation;
    this.trackerFor = trackerFor;
    this.getConfig = getConfig;
    this.deleteSessionData = deleteSessionData;
    this.countExplorations = countExplorations;
    this.drawer = null;
    // Selection explorations from this view's messages follow the shown session.
    this.onSessionShown = onSessionShown;
    this.captureHolder = captureHolder;
    this.explorationDrag = explorationDrag;
    this.retrieveResponse = retrieveResponse;
    this.drafts = drafts;
    this.sessionActions = sessionActions;
    this.loadingSessions = true;
    this.activationGeneration = 0;
    this.roots = {};
    this.mounted = false;
    this.streaming = null;
    this.sendReservations = new Map();
    this.imageImports = 0;
    this.scrollFollow = createScrollFollow();
    this.paintFrame = null;
    this.followFrame = null;
    this.historyFrame = null;
    this.historyStart = 0;
    this.historyLoading = false;
    this.historyAnchor = null;
    this.finishHistoryPaint = null;
  }

  get sending() {
    return this.sendReservations?.has(this.activeSessionId) ?? false;
  }

  getViewType() {
    return this.viewType;
  }

  getDisplayText() {
    return this.t(this.getSettings(), "view.displayName");
  }

  getIcon() {
    return "message-circle-question";
  }

  // Called once Obsidian opens the view, with the leaf's content element.
  async onOpen() {
    if (!this.contentEl) return;
    await this.render(this.contentEl);
  }

  async onClose() {
    this.saveDraft();
    // PDF readings end with the sidebar. A send still waiting for one stops,
    // which puts its question back in the draft.
    for (const [id, reservation] of this.sendReservations) if (this.pdfAttachments.sending(id)) reservation?.controller.abort();
    this.pdfAttachments.clear();
    this.activationGeneration += 1;
    this.resetHistoryWindow();
    this.conversationRenderer.resetLive(this.roots.live);
    this.cancelConversationPaint();
    if (this.followFrame !== null) this.followWindow.cancelAnimationFrame(this.followFrame);
    this.followFrame = null;
    this.scrollObserver?.disconnect();
    this.stopStatusBarInset?.();
    this.stopResizing?.();
    this.resizeObserver?.disconnect();
    if (this.roots.pending) this.ui.clear(this.roots.pending);
    if (this.roots.history) this.ui.clear(this.roots.history);
    if (this.roots.conversation) this.ui.clear(this.roots.conversation);
    this.closeChoiceMenu?.();
    this.closeChoiceMenu = null;
    this.drawer?.close({ animate: false });
    this.closeOccupancyPanel();
    this.search?.close({ focus: false });
    this.composer?.destroy?.();
    this.mounted = false;
    openViews.delete(this);
    this.sessionStore.showSession(null);
  }

  // Builds the sidebar into the given element; the host passes the leaf's
  // content element.
  async render(container) {
    const ui = this.ui;
    this.stopStatusBarInset?.();
    this.mounted = true;
    this.renderedMessages = null;
    openViews.add(this);
    if (this.roots.history) ui.clear(this.roots.history);
    ui.clear(container);
    this.roots = {
      container,
      header: ui.createEl(container, "div", { cls: "scholar-quick-ask-header" }),
      conversation: ui.createEl(container, "div", { cls: "scholar-quick-ask-conversation" }),
      jumpAnchor: ui.createEl(container, "div", { cls: "scholar-quick-ask-jump-anchor" }),
      pending: ui.createEl(container, "div", { cls: "scholar-quick-ask-pending" }),
      composer: ui.createEl(container, "div", { cls: "scholar-quick-ask-composer" }),
    };
    this.roots.history = ui.createEl(this.roots.conversation, "div", { cls: "scholar-quick-ask-history" });
    this.roots.history.addEventListener('quick-ask-render-layout', () => this.historyLayoutChanged());
    this.roots.live = ui.createEl(this.roots.conversation, "div", { cls: "scholar-quick-ask-live" });
    this.search?.close({ focus: false });
    this.search = null;
    this.mountJumpButton();
    this.mountScrollFollow();
    this.mountHeader();
    this.renderHeader();
    this.renderPending();
    this.mountComposer();
    this.stopStatusBarInset = ui.observeStatusBarInset(container);
    this.applyAppearance();
    try {
      const { reset } = await this.sessionStore.init();
      if (reset) this.environment.ui.notice(this.t(this.getSettings(), "sidebar.indexRebuilt"));
      await this.reloadSessions();
    } catch {
      this.sessionUnavailable = true;
      this.environment.ui.notice(this.t(this.getSettings(), "sidebar.actionFailed"));
    } finally {
      this.loadingSessions = false;
      this.renderHeader();
      this.renderPending();
      this.renderConversation();
      this.renderSendButton();
    }
  }

  // The window's sidebar drawer, or null. Its handle stands left of the role,
  // and the session title opens its first compartment.
  setDrawer(drawer) {
    this.drawer?.handle.remove();
    this.drawer = drawer;
    if (drawer && this.roots.title) this.roots.header.insertBefore(drawer.handle, this.roots.role);
  }

  // The header's elements stay for as long as the view is open, because the
  // drawer hangs from them. renderHeader() only writes their current state.
  mountHeader() {
    const ui = this.ui;
    const header = this.roots.header;
    const title = this.roots.title = ui.createEl(header, "button", {
      cls: "scholar-quick-ask-session-select",
      attributes: { "aria-haspopup": "dialog", "aria-expanded": "false", type: "button" },
    });
    this.roots.titleText = ui.createEl(title, "span");
    ui.setIcon(ui.createEl(title, "span"), "chevron-down");
    title.addEventListener("click", () => { if (this.navigation().canSelect) this.drawer?.toggle("sessions"); });
    if (this.drawer) header.appendChild(this.drawer.handle);
    const profile = this.roots.role = ui.createEl(header, 'span', {
      cls: 'scholar-quick-ask-profile',
      attributes: { role: 'button', tabindex: '0' },
    });
    const chooseRole = () => this.openRoleMenu(profile);
    profile.addEventListener('click', chooseRole);
    profile.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooseRole(); } });
    const create = this.roots.newSessionButton = ui.createEl(header, "button", { cls: "scholar-quick-ask-new-session", attributes: { type: "button" } });
    ui.setIcon(create, "plus");
    create.addEventListener("click", () => {
      void this.newSession();
    });
  }

  renderHeader() {
    this.closeChoiceMenu?.();
    this.closeChoiceMenu = null;
    const ui = this.ui;
    const { title, titleText, role, newSessionButton } = this.roots;
    const label = key => this.t(this.getSettings(), key);
    const navigation = this.navigation();
    title.setAttribute("aria-label", label("sidebar.sessionSelector"));
    title.disabled = !navigation.canSelect;
    ui.setText(titleText, navigation.active?.title || label(navigation.active ? "sidebar.untitled" : "sidebar.noSession"));
    ui.setText(role, this.sessionRoleName());
    ui.setTooltip(role, label("editing.chooseRole"));
    newSessionButton.setAttribute("aria-label", label("sidebar.newSession"));
    ui.setTooltip(newSessionButton, label("sidebar.newSession"));
    this.refreshNewSessionButton();
    this.drawer?.refresh();
  }

  // The sessions for the drawer. The entries are the index's own, so their
  // activity is current even where the list was read some time ago.
  sessionCards() {
    return [...this.sessions].sort(compareSessions)
      .map(session => ({ ...session, title: session.title || this.t(this.getSettings(), "sidebar.untitled") }));
  }

  // A dialog a drawer card asked for is not a reason to close the drawer.
  async askInDialog(dialog) {
    const release = this.drawer?.hold();
    try { return await dialog(); }
    finally { release?.(); }
  }

  renderConversation() {
    this.cancelConversationPaint();
    const ui = this.ui;
    const area = this.roots.history;
    const rendered = this.renderedMessages ?? [];
    const appendOnly = rendered.length <= this.messages.length && rendered.every((entry, index) => entry === this.messages[index]);
    if (!appendOnly || rendered.length === 0) {
      this.resetHistoryWindow();
      ui.clear(area);
      this.historyStart = historyPageStart(this.messages);
    }
    this.conversationRenderer.renderHistoryEntries(area, this.messages.slice(appendOnly && rendered.length ? rendered.length : this.historyStart));
    this.renderedMessages = [...this.messages];
    const stream = this.compacting ? null : this.streaming;
    this.conversationRenderer.renderLive(this.roots.live, {
      stream,
      compacting: this.compacting,
      showReasoning: Boolean(stream) && !this.roots.container.classList.contains("hide-reasoning"),
      hasRetry: Boolean(stream) && this.messages.some(entry => entry.retry && entry.retry === this.lastSubmission),
    });
    if (this.scrollFollow.following) this.scrollToBottom();
    this.roots.jump.classList.toggle("is-running", stream?.status === "running");
    if (!appendOnly || rendered.length !== this.messages.length) this.search?.refresh();
  }

  // The bar is made when it is first wanted.
  openSearch() {
    const { container, conversation } = this.roots;
    this.search ??= createSessionSearchBar({
      parent: container, before: conversation, ui: this.ui,
      translate: (key, values) => this.t(this.getSettings(), key, values),
      messages: () => this.messages,
      bodyOf: entry => this.conversationRenderer.bodyOf(entry),
      reveal: (entry, passage) => { void this.revealMessage(entry, passage); },
      // What was found stays in view, held like any other reading position.
      release: () => { if (this.historyAnchor?.place) this.captureHistoryAnchor(); },
      onClose: ({ focus }) => {
        for (const key of this.searchKeys) this.scope.unregister(key);
        this.searchKeys = [];
        if (focus) this.composer?.focus?.();
      },
    });
    if (!this.search.open) this.takeSearchKeys();
    this.search.show();
  }

  // The keys that step through the matches in a note. The view takes them from
  // the host's own commands, so only while the bar is open.
  takeSearchKeys() {
    const take = (modifiers, key, direction) => this.scope.register(modifiers, key, () => { this.search.step(direction); return false; });
    this.searchKeys = this.scope ? [take([], "F3", 1), take(["Mod"], "G", 1), take(["Shift"], "F3", -1), take(["Mod", "Shift"], "G", -1)] : [];
  }

  // Shows a message the search found, loading the history up to it. The place
  // `passage` finds in its body is held while the content around it settles,
  // until the reader scrolls.
  async revealMessage(entry, passage) {
    const index = this.messages.indexOf(entry);
    if (index < 0 || !this.mounted || this.loadingSessions) return;
    this.scrollFollow.pause();
    let start = this.historyStart;
    while (start > index) start = historyPageStart(this.messages, start);
    if (start < this.historyStart) this.mountEarlierHistory(start);
    const renderer = this.conversationRenderer;
    const bubble = renderer.bubbleOf(entry), body = renderer.bodyOf(entry);
    if (!bubble) return;
    const element = Array.from(this.roots.history.children).find(child => child.contains(bubble));
    let painted = !renderer.paintedOf(entry);
    const anchor = this.historyAnchor = { element, offset: Math.min(this.roots.conversation.clientHeight / 3, LEAD_IN), place: () => {
      const range = painted ? passage(body) : null;
      // A match inside something folded has no box of its own.
      return range?.getClientRects().length ? range : bubble;
    } };
    this.roots.conversation.classList.add("is-history-anchored");
    this.historyLayoutChanged();
    await renderer.paintedOf(entry);
    painted = true;
    if (this.mounted && this.historyAnchor === anchor) this.historyLayoutChanged();
  }

  resetHistoryWindow() {
    this.conversationRenderer.resetHistory();
    this.finishHistoryPaint?.();
    if (this.historyFrame !== null) this.historyWindow.cancelAnimationFrame(this.historyFrame);
    this.historyFrame = null;
    this.historyLoading = false;
    this.historyStart = 0;
    this.historyAnchor = null;
    this.roots.conversation?.classList.remove("is-history-anchored");
  }

  captureHistoryAnchor() {
    const area = this.roots.conversation;
    const top = area.getBoundingClientRect().top;
    const element = Array.from(this.roots.history.children).find(child => child.getBoundingClientRect().bottom > top);
    this.historyAnchor = element ? { element, offset: element.getBoundingClientRect().top - top } : null;
    area.classList.toggle("is-history-anchored", Boolean(this.historyAnchor));
  }

  historyLayoutChanged() {
    const area = this.roots.conversation;
    const anchor = this.historyAnchor;
    if (anchor && !this.scrollFollow.following && this.roots.history.contains(anchor.element)) {
      const offset = (anchor.place?.() ?? anchor.element).getBoundingClientRect().top - area.getBoundingClientRect().top;
      area.scrollTop += offset - anchor.offset;
      this.scrollFollow.positioned(area.scrollTop);
      anchor.heldAt = area.scrollTop;
    }
    this.scheduleFollow();
  }

  scheduleEarlierHistory() {
    if (!this.mounted || this.loadingSessions || this.historyStart === 0 || this.historyLoading || this.historyFrame !== null
      || this.roots.conversation.scrollTop > 160 || this.scrollFollow.following) return;
    this.historyWindow = this.roots.container.ownerDocument.defaultView;
    this.historyFrame = this.historyWindow.requestAnimationFrame(() => {
      this.historyFrame = null;
      void this.loadEarlierHistory();
    });
  }

  async loadEarlierHistory() {
    if (!this.mounted || this.loadingSessions || this.historyLoading || this.historyStart === 0
      || this.scrollFollow.following || this.roots.conversation.scrollTop > 160) return;
    const generation = this.conversationRenderer.historyGeneration;
    this.historyLoading = true;
    this.scrollFollow.pause();
    const paints = this.mountEarlierHistory(historyPageStart(this.messages, this.historyStart));
    await Promise.allSettled(paints);
    if (generation !== this.conversationRenderer.historyGeneration) return;
    this.historyLoading = false;
    this.historyLayoutChanged();
    this.scheduleEarlierHistory();
  }

  // Adds the messages from `start` above the ones on show, which stay in place.
  mountEarlierHistory(start) {
    if (!this.historyAnchor?.place) this.captureHistoryAnchor();
    const area = this.roots.history;
    const first = area.firstChild;
    const previousLast = area.lastChild;
    const paints = this.conversationRenderer.renderHistoryEntries(area, this.messages.slice(start, this.historyStart));
    // The host createEl adapter owns resource lifecycles. Move only the newly
    // created nodes before the existing history; keep every old node intact.
    const added = [];
    for (let node = previousLast ? previousLast.nextSibling : area.firstChild; node; node = node.nextSibling) added.push(node);
    for (const node of added) area.insertBefore(node, first);
    this.historyStart = start;
    this.historyLayoutChanged();
    return paints;
  }

  // A calm line above the locked input: what to update to, not internal
  // feature names, which stay in the tooltip for troubleshooting.
  renderReadOnlyNotice(unknown) {
    const settings = this.getSettings();
    const parts = version => (typeof version === "string" && /^\d+(\.\d+)*$/.test(version) ? version.split(".").map(Number) : null);
    const newer = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); return false; };
    const version = unknown.map(entry => entry.minVersion).filter(parts)
      .reduce((best, next) => (best === null || newer(parts(next), parts(best)) ? next : best), null);
    const notice = this.ui.createEl(this.roots.composer, "div", { cls: "scholar-quick-ask-read-only", attributes: { role: "status" } });
    if (this.roots.shell?.parentNode === this.roots.composer) { notice.remove(); this.roots.composer.insertBefore(notice, this.roots.shell); }
    this.ui.setIcon(this.ui.createEl(notice, "span", { cls: "scholar-quick-ask-read-only-icon" }), "lock");
    this.ui.createEl(notice, "span", { text: version
      ? this.t(settings, "sidebar.readOnly", { version })
      : this.t(settings, "sidebar.readOnlyNoVersion") });
    this.ui.setTooltip(notice, this.t(settings, "sidebar.readOnlyFeatures", { features: [...new Set(unknown.map(entry => entry.name))].join(", ") }), { placement: "top" });
    return notice;
  }

  get composerLocked() {
    return Boolean(this.sessionReadOnly || this.sessionUnavailable || this.editingDraftLocked);
  }

  renderSearchButton(controls) {
    const id = this.activeSessionId;
    const enabled = id ? this.runtime?.searchEnabled?.(id) === true : false;
    const route = id ? this.runtime?.nextSearchRoute?.(id) : null;
    const button = this.ui.createEl(controls, "button", { cls: `scholar-quick-ask-web-search${enabled ? " is-active" : ""}`,
      attributes: { type: "button", "aria-pressed": String(enabled) } });
    this.ui.setIcon(button, "globe");
    this.ui.setTooltip(button, `${this.t(this.getSettings(), enabled ? "search.on" : "search.off")}${enabled ? ` · ${route?.provider ?? ""}` : ""}`, { placement: "top" });
    button.disabled = this.composerLocked || !id || this.loadingSessions || this.sessionActions.busy;
    button.addEventListener("click", () => { void this.setWebSearch(!enabled); });
  }

  async setWebSearch(enabled) {
    if (this.composerLocked || !this.activeSessionId) return;
    try { await this.runtime.setSearchEnabled(this.activeSessionId, enabled); }
    catch { this.ui.notice(this.t(this.getSettings(), "search.saveFailed")); }
    if (this.mounted) this.renderSendButton();
  }

  scheduleConversationPaint() {
    if (!this.mounted || this.paintFrame !== null) return;
    this.paintWindow = this.roots.container.ownerDocument.defaultView;
    this.paintFrame = this.paintWindow.requestAnimationFrame(() => {
      this.paintFrame = null;
      if (this.mounted) this.renderConversation();
    });
  }

  cancelConversationPaint() {
    if (this.paintFrame !== null) this.paintWindow.cancelAnimationFrame(this.paintFrame);
    this.paintFrame = null;
  }

  mountScrollFollow() {
    const area = this.roots.conversation;
    this.scrollFollow.submit();
    area.addEventListener("scroll", () => {
      this.scrollFollow.scroll({ top: area.scrollTop, height: area.scrollHeight, viewport: area.clientHeight });
      // A found passage is held until the reader scrolls away from it.
      const held = this.historyAnchor?.place && this.historyAnchor.heldAt === area.scrollTop;
      if (this.historyAnchor && !held && !this.scrollFollow.following) this.captureHistoryAnchor();
      this.refreshJumpButton();
      this.scheduleEarlierHistory();
    }, { passive: true });
    area.addEventListener("wheel", event => {
      if (event.deltaY < 0) { this.scrollFollow.pause(); this.scheduleEarlierHistory(); }
      else if (event.deltaY > 0 && this.isNearBottom()) { this.scrollFollow.submit(); this.scheduleFollow(); }
    }, { passive: true });
    const owner = area.ownerDocument.defaultView;
    this.scrollObserver = new owner.ResizeObserver(() => {
      this.historyLayoutChanged();
      this.refreshJumpButton();
    });
    this.scrollObserver.observe(area);
    this.scrollObserver.observe(this.roots.history);
    this.scrollObserver.observe(this.roots.live);
  }

  scheduleFollow() {
    if (!this.mounted || !this.scrollFollow.following || this.followFrame !== null) return;
    this.followWindow = this.roots.container.ownerDocument.defaultView;
    this.followFrame = this.followWindow.requestAnimationFrame(() => {
      this.followFrame = null;
      if (this.mounted && this.scrollFollow.following) this.scrollToBottom();
    });
  }

  applyAppearance() {
    const display = normalizeDisplaySettings(this.getSettings()?.quickAsk?.display);
    const root = this.roots.container;
    if (!root) return;
    for (const [property, value] of Object.entries(conversationStyles(display))) root.style.setProperty(property, value);
    for (const [property, field] of [["--scholar-user-bubble-tint", "userBubbleColor"], ["--scholar-assistant-bubble-tint", "assistantBubbleColor"]]) {
      if (display.customBubbleColors) root.style.setProperty(property, display[field]);
      else root.style.removeProperty(property);
    }
    root.classList.toggle("hide-reasoning", !display.showReasoning);
    root.classList.toggle("hide-usage", !display.showUsage);
    // Hiding the pills would otherwise strand an open panel without its toggle.
    if (!display.showUsage) this.conversationRenderer.closeUsagePanels();
    this.renderSendButton();
    this.scheduleConversationPaint();
  }

  registerTokenPanel(panel) {
    this.tokenPanels ??= new Set();
    this.tokenPanels.add(panel);
  }

  closeTokenPanels() {
    for (const panel of this.tokenPanels ?? []) panel.hidden = true;
    this.conversationRenderer.closeUsagePanels();
    this.closeOccupancyPanel();
  }

  // Dismisses like the model menu: pressing or focusing anything outside, or
  // Escape. The action row is rebuilt while the panel is open, so the listeners
  // look up the current panel and ring instead of holding on to old ones.
  openOccupancyPanel() {
    const doc = this.roots.container.ownerDocument;
    const outside = event => {
      const { occupancyPanel, occupancyButton } = this.roots;
      if (!occupancyPanel.contains(event.target) && !occupancyButton.contains(event.target)) this.closeOccupancyPanel();
    };
    const escape = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault(); event.stopPropagation();
      const ring = this.roots.occupancyButton;
      const focused = this.roots.occupancyPanel.contains(doc.activeElement);
      this.closeOccupancyPanel();
      if (focused) ring.focus();
    };
    doc.addEventListener("pointerdown", outside, true);
    doc.addEventListener("focusin", outside);
    doc.addEventListener("keydown", escape, true);
    this.stopOccupancyDismiss = () => {
      doc.removeEventListener("pointerdown", outside, true);
      doc.removeEventListener("focusin", outside);
      doc.removeEventListener("keydown", escape, true);
    };
    this.occupancyPanelOpen = true;
    this.roots.occupancyPanel.hidden = false;
    this.roots.occupancyButton.setAttribute("aria-expanded", "true");
  }

  closeOccupancyPanel() {
    this.stopOccupancyDismiss?.();
    this.stopOccupancyDismiss = null;
    this.occupancyPanelOpen = false;
    if (this.roots.occupancyPanel) this.roots.occupancyPanel.hidden = true;
    this.roots.occupancyButton?.setAttribute("aria-expanded", "false");
  }

  isNearBottom() {
    const area = this.roots.conversation;
    if (!area || typeof area.scrollHeight !== "number") return true;
    return area.scrollHeight - area.scrollTop - area.clientHeight <= 24;
  }

  scrollToBottom() {
    const area = this.roots.conversation;
    if (area && typeof area.scrollHeight === "number") {
      this.historyAnchor = null;
      area.classList.remove("is-history-anchored");
      area.scrollTop = area.scrollHeight;
      this.scrollFollow.positioned(area.scrollTop);
      this.roots.jump.classList.remove("is-visible");
    }
  }

  mountJumpButton() {
    const button = this.ui.createEl(this.roots.jumpAnchor, "button", { cls: "scholar-quick-ask-jump", attributes: { type: "button" } });
    this.ui.setIcon(button, "arrow-down");
    this.ui.setTooltip(button, this.t(this.getSettings(), "sidebar.jumpToLatest"), { placement: "top" });
    // A mouse click leaves the focus, and a half-typed question, where it is.
    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", () => this.jumpToLatest());
    this.roots.jump = button;
  }

  // Reads layout, so call it only where layout is already settled: scroll and
  // resize callbacks, never the per-frame streaming paint.
  refreshJumpButton() {
    const area = this.roots.conversation, button = this.roots.jump;
    button.classList.toggle("is-visible", jumpVisible(button.classList.contains("is-visible"), {
      following: this.scrollFollow.following,
      distance: area.scrollHeight - area.scrollTop - area.clientHeight,
    }));
  }

  // Scrolls a short way smoothly and jumps a long way at once. Following
  // resumes right away, so content that arrives meanwhile is not missed.
  jumpToLatest() {
    const area = this.roots.conversation, button = this.roots.jump;
    const owner = area.ownerDocument.defaultView;
    const distance = area.scrollHeight - area.scrollTop - area.clientHeight;
    this.scrollFollow.submit();
    // The button is about to hide; keyboard focus continues in the input.
    if (area.ownerDocument.activeElement === button) this.composer?.focus?.();
    if (distance > area.clientHeight * 1.5 || owner.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.scrollToBottom();
      return;
    }
    this.historyAnchor = null;
    area.classList.remove("is-history-anchored");
    button.classList.remove("is-visible");
    area.scrollTo({ top: area.scrollHeight, behavior: "smooth" });
  }

  // Streaming projections arrive at most once per animation frame, so the DOM
  // is not rewritten per token.
  applyProjection(projection) {
    if (!projection) return;
    const notice = projection.kind === "turn" && projection.status === "incomplete"
      ? incompleteNotice(projection, projection.answerText) : null;
    if (projection.processVersion === 1) {
      if (projection.group) this.updateProcessTools(projection.group);
      this.updateProcess(projection.turnId, projection.process, projection.kind === 'turn' ? projection.status : 'running', projection.answerText, notice);
      this.streaming = { ...(this.streaming ?? { status: 'running', text: '', reasoning: '', error: null }),
        processVersion: 1, process: projection.process, text: processParts(projection.process).answer };
    }
    if (projection.kind === "text") {
      this.streaming = { ...(this.streaming ?? { status: "running", reasoning: "", text: "", error: null }) , text: projection.processVersion === 1 ? processParts(projection.process).answer : projection.text, status: "running" };
      this.scheduleConversationPaint();
      return;
    }
    if (projection.kind === "reasoning") {
      this.streaming = {
        ...(this.streaming ?? { status: "running", reasoning: "", text: "", error: null }),
        reasoning: projection.text,
      };
      this.scheduleConversationPaint();
      return;
    }
    if (projection.kind === "usage") {
      this.usage = projection.turn;
      this.sessionUsage = projection.session;
      this.renderConversation();
      this.renderSendButton();
      return;
    }
    if (projection.kind === "search-state" || projection.kind === "reasoning-effort") { this.renderSendButton(); return; }
    if (projection.kind === 'search-status') return;
    if (projection.kind === "search-route") {
      if (!this.roots.searchStatus) this.roots.searchStatus = this.ui.createEl(this.roots.composer, "div", { cls: "scholar-quick-ask-search-status", attributes: { role: "status" } });
      const label = projection.route === 'off' ? 'search.off' : 'search.route';
      this.ui.setText(this.roots.searchStatus, `${this.t(this.getSettings(), label)}${projection.provider && projection.provider !== "off" ? ` · ${projection.provider}` : ""}${projection.code ? ` (${projection.code})` : ""}`);
      return;
    }
    if (projection.kind === "compaction-idle") {
      this.compacting = false;
      this.conversationRenderer.resetLive(this.roots.live); this.renderConversation();
      this.refreshTokenFacts(); this.renderSendButton();
      return;
    }
    if (projection.kind === "compaction") {
      if (projection.status === "running") {
        this.conversationRenderer.renderCompacting(this.roots.live);
        // Keep the question field editable but disable this session's send.
        this.compacting = true;
        this.renderSendButton();
        return;
      }
      this.compacting = false;
      this.refreshTokenFacts();
      this.conversationRenderer.resetLive(this.roots.live);
      if (projection.status === "committed") {
        this.messages.push({ kind: "compaction", manual: projection.reason === "manual", items: projection.items ?? 0, before: projection.before, after: projection.after });
      } else if (projection.status === "failed") {
        this.environment.ui.notice(this.t(this.getSettings(), "compaction.failed"));
      }
      this.renderConversation();
      this.renderSendButton();
      return;
    }
    if (projection.kind === 'tool-activity') {
      if (projection.processVersion === 1) {
        this.streaming.text = processParts(projection.process).answer;
        this.scheduleConversationPaint(); return;
      }
      this.updateToolHistory(projection.group);
      return;
    }
    if (projection.kind === 'tool-status') return;
    if (projection.kind === "turn") {
      this.streaming = {
        ...(this.streaming ?? { reasoning: "", text: "" }),
        status: projection.status, notice, refusalExplanation: projection.refusalExplanation,
        error: Object.hasOwn(projection, 'error') ? projection.error : this.streaming?.error ?? null,
      };
      this.renderSendButton();
      this.renderConversation();
    }
  }

  // `change` names either recorded image targets or one changed Vault file.
  refreshImages(change) {
    this.conversationRenderer.refreshImages(change);
  }

  pendingImagePaths() {
    return [...new Set([...(this.pending.images ?? []), ...(this.composer?.paths ?? []).filter(imageMime)])];
  }

  updateProcessTools(group) {
    if (!this.processToolGroups) this.processToolGroups = new Map();
    this.processToolGroups.set(group.id, group);
  }

  updateProcess(turnId, steps = [], status = 'running', answerText = undefined, notice = null) {
    if (!turnId) return;
    const parts = processParts(steps, answerText);
    const displaySteps = parts.steps.map(step => step.kind !== 'tool' ? { ...step } : {
      ...step, call: this.processToolGroups?.get(step.groupId)?.calls.find(call => call.callId === step.callId),
    });
    let entry = this.messages.find(item => item.kind === 'process' && item.id === turnId);
    if (!entry && !displaySteps.length) return;
    if (!entry) {
      entry = { kind: 'process', id: turnId, turnId };
      this.messages.push(entry);
    }
    Object.assign(entry, { steps: displaySteps, status, notice,
      activeStepId: status === 'running' && steps.at(-1)?.kind === 'reasoning' ? steps.at(-1).id : null });
    this.conversationRenderer.updateProcess(entry);
    return entry;
  }

  updateToolHistory(group) {
    const previous = this.messages.find(entry => entry.kind === 'tools' && entry.id === group.id);
    if (previous) {
      previous.calls = group.calls;
      this.conversationRenderer.updateTools(previous);
      this.historyLayoutChanged();
    } else {
      this.messages.push({ ...group });
      this.renderConversation();
    }
  }

  acceptsImages(id = this.activeSessionId) {
    const settings = this.getSettings()?.quickAsk;
    const config = this.getConfig(id);
    return sessionSupportsImages(config?.model ? config : settings, settings);
  }

  checkImageSupport(id = this.activeSessionId) {
    if (this.acceptsImages(id)) return true;
    this.imageError({ code: "IMAGE_UNSUPPORTED" });
    return false;
  }

  // The model or its setting changed: image chips and PDF rows follow it.
  refreshImageSupport() {
    this.composer?.refreshReferences?.();
    if (this.roots.pending) this.renderPending();
  }

  // What a chip's text means now. Images need a model that supports them.
  chipStatus(text) {
    const { path, status } = this.environment.vault.resolveReference(text);
    return status === "supported" && imageMime(path) && !this.acceptsImages() ? "image" : status;
  }

  imageError(error) {
    this.ui.notice(this.t(this.getSettings(), `images.${error.code ?? "IMAGE_MISSING"}`, { path: error.path ?? "" }));
  }

  async importImages(files, id = this.activeSessionId) {
    if (this.composerLocked || !files.length || !this.checkImageSupport(id)) return;
    if (this.activeSessionId === id) this.saveDraft();
    const owner = this.drafts.get(id);
    if (!owner) return;
    this.imageImports++;
    try {
      if (imageDraftPaths(owner).length + files.length > IMAGE_MAX_COUNT) throw imageError("IMAGE_COUNT");
      const paths = imagePaths(await this.environment.images.importFiles(files));
      if (!this.mounted || this.composerLocked || !this.checkImageSupport(id)) return;
      const updated = appendImageDraft(this.drafts, id, paths);
      if (!updated || this.activeSessionId !== id) return;
      this.pending = updated.pending;
      this.saveDraft(); this.renderPending();
    } catch (error) { this.imageError(error); }
    finally { this.imageImports--; }
  }

  pendingPdfRows() {
    const tracker = this.currentTracker(), attached = tracker?.attachedPdfs?.() ?? [];
    const chips = this.composer?.markers;
    if (chips) {
      this.pending = syncPdfChips(this.pending, chips, text => {
        const file = this.environment.vault.resolveReference(text);
        return file.status === "supported" ? file.path : null;
      }, attached);
    }
    return pdfRows({ pending: this.pending, chips: this.composer?.paths ?? [], attached });
  }

  pdfOptions(sessionId = this.activeSessionId) {
    const reservation = this.sendReservations.get(sessionId);
    return { model: this.getConfig(sessionId)?.model ?? this.getSettings()?.quickAsk?.model,
      includeImages: reservation?.supportsImages ?? this.acceptsImages(sessionId) };
  }

  removePdf(path) {
    if (this.composerLocked) return;
    // The tracker recognizes attached PDFs even before a rename reaches the tool allowlist.
    const sent = this.currentTracker()?.removedFile?.(path);
    const chip = this.pending.pdfs?.find(entry => entry.path === path)?.chip;
    this.pending = removePdfDraft(this.pending, path);
    if (!sent) this.pending.selections = this.pending.selections.filter(selection => selection.path !== path);
    this.composer?.removeFile?.(path);
    if (typeof chip === "string") this.composer?.removeFile?.(chip);
    this.pdfAttachments.drop(this.activeSessionId, path);
    this.saveDraft();
    this.renderPending();
  }

  // Two full-width stacks: every File Row, then every Selection Preview Row.
  renderPending() {
    const ui = this.ui;
    const area = this.roots.pending;
    const restoreFocus = this.pdfRowViews.keepFocus();
    ui.clear(area);
    const pdfs = this.pendingPdfRows();
    const view = derivePendingView(this.pending, { expanded: this.expanded });
    this.expanded = view.expanded;
    area.classList.toggle("is-collapsed", !view.expanded);
    const images = this.pendingImagePaths();
    const explorations = this.pending.explorations ?? [];
    this.pdfAttachments.retain(this.activeSessionId, pdfs.map(row => row.path));
    area.hidden = view.fileCount + view.selectionCount + images.length + explorations.length + pdfs.length === 0;
    if (area.hidden) { this.refreshNewSessionButton(); return; }
    const panel = ui.createEl(area, "div", { cls: "scholar-quick-ask-context-panel" });
    renderImages({ parent: panel, paths: images, environment: this.environment, translate: key => this.t(this.getSettings(), key),
      onRemove: path => {
        if (this.composerLocked) return;
        this.pending = { ...this.pending, images: (this.pending.images ?? []).filter(entry => entry !== path) };
        this.composer?.removeFile?.(path);
        this.saveDraft(); this.renderPending();
      } });
    if (view.showBar) {
      const action = this.t(this.getSettings(), view.expanded ? "context.collapse" : "context.expand");
      const button = ui.createEl(panel, "button", {
        cls: "scholar-quick-ask-expand-bar",
        attributes: { type: "button", "aria-expanded": String(view.expanded), "aria-label": action },
      });
      for (const [key, count] of [["context.fileCount", view.fileCount], ["context.selectionCount", view.selectionCount]]) {
        if (count) ui.createEl(button, "span", { text: this.t(this.getSettings(), key, { count }) });
      }
      ui.setIcon(ui.createEl(button, "span", { cls: "scholar-quick-ask-expand-icon" }), view.expanded ? "chevrons-down" : "chevrons-up");
      ui.setTooltip(button, action);
      button.addEventListener("click", () => {
        this.expanded = !this.expanded;
        this.renderPending();
        area.scrollTop = 0;
      });
    }
    const rows = ui.createEl(panel, "div", { cls: "scholar-quick-ask-context-rows" });
    for (const transfer of explorations) {
      const row = ui.createEl(rows, "div", { cls: "scholar-quick-ask-file-row scholar-quick-ask-transfer-pending" });
      ui.setIcon(ui.createEl(row, "span", { cls: "scholar-quick-ask-transfer-icon", attributes: { "aria-hidden": "true" } }), "corner-down-right");
      const title = explorationTitle(transfer);
      const label = ui.createEl(row, "span", { cls: "scholar-quick-ask-transfer-title",
        attributes: { "aria-label": this.t(this.getSettings(), "explore.transfer.title", { name: transfer.path ?? title }) } });
      ui.createEl(label, "span", { cls: "scholar-quick-ask-transfer-name", text: title });
      ui.createEl(label, "span", { cls: "scholar-quick-ask-transfer-meta",
        text: this.t(this.getSettings(), "explore.transfer.meta", { count: explorationTurnCount(transfer.turns) }) });
      ui.setTooltip?.(label, transfer.path ?? title);
      const remove = ui.createEl(row, "button", {
        cls: "scholar-quick-ask-remove",
        attributes: { type: "button", "aria-label": this.t(this.getSettings(), "explore.transfer.remove") },
      });
      ui.setIcon(remove, "x");
      const turn = this.runtime?.stateFor?.(this.activeSessionId)?.turn;
      remove.disabled = this.composerLocked ||
        Boolean(this.sending && this.lastSubmission?.pending.explorations?.includes(transfer)) ||
        Boolean(turn?.status === "running" && turn.explorations?.includes(transfer));
      remove.addEventListener("click", () => {
        this.pending = removeExplorations(this.pending, [transfer]);
        this.saveDraft();
        this.renderPending();
      });
    }
    if (view.files.length) {
      const group = ui.createEl(rows, "div", { cls: "scholar-quick-ask-file-group" });
      for (const row of view.files) this.renderFileRow(group, row);
    }
    if (pdfs.length) {
      const sent = this.sending ? this.lastSubmission?.pdfs : null;
      const options = this.pdfOptions();
      this.pdfRowViews.render(ui.createEl(rows, "div", { cls: "scholar-quick-ask-file-group" }), pdfs.map(row => ({
        row, state: this.pdfAttachments.describe(this.activeSessionId, row, options),
        disabled: this.composerLocked || Boolean(sent?.some(pdf => pdf.path === row.path)),
      })), this.roots.pending);
      restoreFocus();
    }
    if (view.selections.length) {
      const group = ui.createEl(rows, "div", { cls: "scholar-quick-ask-selection-group" });
      for (const row of view.selections) this.renderSelectionRow(group, row);
    }
    this.refreshNewSessionButton();
  }

  renderFileRow(area, row) {
    const ui = this.ui;
    const element = ui.createEl(area, "div", { cls: "scholar-quick-ask-file-row" });
    // An `@folder/file.md` row renders with Obsidian's native internal-link
    // behavior, including ordinary opening and page preview.
    ui.renderInternalLink(element, { path: row.path, label: `@${row.path}`, sourcePath: row.path, previewOwner: this.roots.pending });
    const remove = ui.createEl(element, "button", {
      cls: "scholar-quick-ask-remove",
      attributes: { type: "button", "aria-label": this.t(this.getSettings(), "context.removeFile", { path: row.path }) },
    });
    ui.setIcon(remove, "x");
    remove.addEventListener("click", () => {
      if (this.composerLocked) return;
      const tracker = this.currentTracker();
      const sent = tracker?.allowlist?.().includes(row.path) === true;
      tracker?.removedFile?.(row.path);
      this.pending = removeFile(this.pending, row.path);
      if (!sent) this.pending.selections = this.pending.selections.filter(selection => selection.path !== row.path);
      this.saveDraft();
      this.renderPending();
    });
  }

  renderSelectionRow(area, row) {
    const ui = this.ui;
    const translate = (key, values) => this.t(this.getSettings(), key, values);
    const pages = selectionPages(row, translate);
    const element = ui.createEl(area, "div", { cls: "scholar-quick-ask-selection-row" });
    const preview = ui.createEl(element, "button", {
      cls: `scholar-quick-ask-selection-text${pages ? " has-pages" : ""}`, attributes: { type: "button" },
    });
    ui.createEl(preview, "span", { text: row.text });
    if (pages) ui.createEl(preview, "span", { cls: "scholar-quick-ask-selection-pages", text: pages });
    preview.addEventListener("click", event => {
      if (row.page != null) this.environment.pdfSelections.open(row, event);
      else void this.environment.workspace.openTextRange(row, event);
    });
    // The source file is identified by a native tooltip, not by visible text.
    ui.setTooltip(preview, translate(pages ? "selection.pdfTooltip" : "selection.tooltip", { path: row.path, pages }));
    const remove = ui.createEl(element, "button", {
      cls: "scholar-quick-ask-remove",
      attributes: { type: "button", "aria-label": this.t(this.getSettings(), "context.removeSelection") },
    });
    ui.setIcon(remove, "x");
    remove.addEventListener("click", () => {
      if (this.composerLocked) return;
      this.pending = removeSelection(this.pending, row.index);
      this.saveDraft();
      this.renderPending();
    });
  }

  mountComposer() {
    const settings = this.getSettings();
    // The composer's CodeMirror modules load only when the sidebar actually
    // opens, so nothing touches CodeMirror on a mobile startup or while the
    // feature is off.
    if (typeof this.createComposer !== "function") {
      const { createComposerEditor } = require("./composer-view");
      this.createComposer = (options) => createComposerEditor(options);
    }
    this.roots.shell = this.ui.createEl(this.roots.composer, "div", { cls: "scholar-quick-ask-composer-shell" });
    this.roots.input = this.ui.createEl(this.roots.shell, "div", { cls: "scholar-quick-ask-input" });
    this.mountResizeHandle();
    this.composer = this.createComposer({
      parent: this.roots.input,
      sidebar: this.roots.container,
      paths: () => this.environment.vault.listFiles().map(file => file.path).filter(canReferencePath),
      isSupported: path => this.chipStatus(path) === "supported",
      resolvePath: path => this.environment.vault.resolveReference(path).path,
      unsupportedLabel: path => this.t(settings, { missing: "composer.missingFile", image: "composer.unsupportedImage" }[this.chipStatus(path)] ?? "composer.unsupportedFile"),
      allowReference: path => !imageMime(path) || this.checkImageSupport(),
      createFileSuggester: this.environment.ui.createFileSuggester,
      onSubmit: () => { void this.send(); },
      commandAvailable: command => {
        if (command === "undo") return this.canWithdraw(this.composer?.getDraft?.());
        return command !== "compact" || this.canCompactContext();
      },
      onChange: () => {
        const draft = this.drafts.get(this.activeSessionId);
        if (draft?.failedSubmission) draft.failedSubmission.restored = false;
        this.saveDraft();
        this.renderPending();
        this.refreshNewSessionButton();
      },
      t: this.t,
      placeholderText: this.t(settings, "composer.placeholder"),
    });
    const unassigned = this.drafts.get(null);
    if (!this.activeSessionId && unassigned) {
      this.pending = unassigned.pending;
      this.composer.setDraft(unassigned.composer);
      this.renderPending();
    }
    const dropRegion = this.roots.container;
    dropRegion.addEventListener("dragover", event => {
      if (this.composerLocked) return;
      // A Selection Exploration's export icon: the input takes its Markdown
      // as text, like a note; anywhere else moves the exploration into the
      // open session, or a new one from the blank new-session page.
      const offer = this.explorationDrag?.get?.();
      if (offer) {
        if (this.roots.input.contains(event.target)) return this.showExplorationDrop(null);
        if (offer.blocked) return this.showExplorationDrop("blocked");
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        const blank = !(this.hasSessionHistory || this.messages.length || this.streaming || this.sending);
        return this.showExplorationDrop(this.activeSessionId && !blank ? "current" : "new");
      }
      const types = Array.from(event.dataTransfer?.types ?? []);
      if (!this.captureHolder?.get?.() && !types.includes("text/uri-list") && !types.includes("Files")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      this.roots.composer.classList.add("is-drag-over");
    });
    dropRegion.addEventListener("dragleave", event => {
      if (dropRegion.contains(event.relatedTarget)) return;
      this.roots.composer.classList.remove("is-drag-over");
      this.showExplorationDrop(null);
    });
    // Capture before CodeMirror handles a URI as plain text. Files may land
    // anywhere in this Quick Ask pane; selected prose keeps its narrower target.
    dropRegion.addEventListener("drop", event => { void this.handleDrop(event, event.target); }, true);
    dropRegion.addEventListener("paste", event => {
      const files = this.ui.clipboardImages(event);
      if (!files.length) return;
      event.preventDefault(); event.stopPropagation();
      void this.importImages(files);
    }, true);
    const footer = this.ui.createEl(this.roots.shell, "div", { cls: "scholar-quick-ask-composer-footer" });
    const effort = this.ui.createEl(footer, "span", {
      cls: "scholar-quick-ask-effort", attributes: { role: "button", tabindex: "0", "aria-haspopup": "menu", "aria-expanded": "false" },
    });
    this.roots.effort = effort;
    const choose = () => this.openModelMenu(effort);
    effort.addEventListener("click", choose);
    effort.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(); }
    });
    const controls = this.ui.createEl(footer, "div", { cls: "scholar-quick-ask-composer-controls" });
    this.roots.controls = controls;
    this.renderSendButton();

  }

  mountResizeHandle() {
    const handle = this.ui.createEl(this.roots.shell, "div", {
      cls: "scholar-quick-ask-resize-handle",
      attributes: { role: "separator", tabindex: "0", "aria-orientation": "horizontal", "aria-label": this.t(this.getSettings(), "composer.resize") },
    });
    this.ui.setTooltip(handle, this.t(this.getSettings(), "composer.resize"), { placement: "top" });
    let ownerDocument = handle.ownerDocument;
    let ownerWindow = ownerDocument.defaultView;
    const available = () => {
      const style = ownerWindow.getComputedStyle(this.roots.container);
      return availableInputHeight({
        pane: this.roots.container.clientHeight,
        header: this.roots.header.offsetHeight,
        pending: this.roots.pending.offsetHeight,
        composer: this.roots.composer.offsetHeight,
        input: this.roots.input.offsetHeight,
        padding: (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0),
      });
    };
    let requestedHeight = 112;
    const setHeight = height => {
      requestedHeight = height;
      const next = inputHeight(height, available());
      this.roots.input.style.height = `${next}px`;
      this.composer?.getEditorView?.()?.requestMeasure();
      handle.setAttribute("aria-valuenow", String(next));
      handle.setAttribute("aria-valuemin", String(MIN_INPUT_HEIGHT));
      handle.setAttribute("aria-valuemax", String(available()));
    };
    let drag = null;
    const stop = () => {
      drag = null;
      handle.classList.remove("is-resizing");
      ownerDocument.removeEventListener("pointermove", move, true);
      ownerDocument.removeEventListener("pointerup", stop, true);
      ownerDocument.removeEventListener("pointercancel", stop, true);
      ownerDocument.removeEventListener("mousemove", mouseMove, true);
      ownerDocument.removeEventListener("mouseup", stop, true);
      ownerWindow.removeEventListener("blur", stop);
    };
    const move = event => {
      if (!drag || drag.id !== event.pointerId) return;
      drag.sawPointerMove = true;
      event.preventDefault();
      event.stopPropagation();
      setHeight(draggedInputHeight(drag.height, drag.y, event.clientY, available()));
    };
    const mouseMove = event => {
      if (!drag || drag.pointerType !== "mouse" || drag.sawPointerMove) return;
      event.preventDefault();
      event.stopPropagation();
      setHeight(draggedInputHeight(drag.height, drag.y, event.clientY, available()));
    };
    this.stopResizing = stop;
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.stopPropagation();
      stop();
      ownerDocument = handle.ownerDocument;
      ownerWindow = ownerDocument.defaultView;
      drag = { id: event.pointerId, pointerType: event.pointerType, sawPointerMove: false, y: event.clientY, height: this.roots.input.getBoundingClientRect().height };
      ownerDocument.addEventListener("pointermove", move, true);
      ownerDocument.addEventListener("pointerup", stop, true);
      ownerDocument.addEventListener("pointercancel", stop, true);
      ownerDocument.addEventListener("mousemove", mouseMove, true);
      ownerDocument.addEventListener("mouseup", stop, true);
      ownerWindow.addEventListener("blur", stop);
      // Keep native mouse events available. On the affected desktop the
      // captured pointer delivered down/up but no move events. Document
      // listeners cover the gesture without taking pointer capture; mouse
      // movement is a fallback until a pointer move has actually arrived.
      handle.classList.add("is-resizing");
    });
    handle.addEventListener("mousedown", event => { event.preventDefault(); event.stopPropagation(); });
    handle.addEventListener("keydown", event => {
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const height = this.roots.input.getBoundingClientRect().height;
      setHeight(event.key === "Home" ? MIN_INPUT_HEIGHT : event.key === "End" ? available() : height + (event.key === "ArrowUp" ? 16 : -16));
    });
    this.resizeObserver = new ownerWindow.ResizeObserver(() => {
      const visible = this.syncShownSession();
      if (!drag && visible) setHeight(requestedHeight);
    });
    this.resizeObserver.observe(this.roots.container);
    this.resizeObserver.observe(this.roots.pending);
    this.resizeObserver.observe(this.roots.composer);
  }

  renderSendButton() {
    const ui = this.ui;
    const controls = this.roots.controls;
    if (!controls) return;
    if (this.roots.effort) {
      const level = this.runtime?.reasoningEffort(this.activeSessionId) ?? "high";
      this.roots.effort.textContent = selectionLabel(this.getConfig?.(this.activeSessionId)?.model ?? "", REASONING_LEVELS[level]);
      this.roots.effort.setAttribute("aria-label", `${this.t(this.getSettings(), "reasoning.effort")}: ${REASONING_LEVELS[level]}`);
      // The collapsed entry shows only the effort; the tooltip names the model too, as in the exploration popup.
      const model = this.getConfig?.(this.activeSessionId)?.model;
      const choose = this.t(this.getSettings(), "editing.chooseModelEffort");
      this.ui.setTooltip(this.roots.effort, model ? `${choose}\n${model} · ${REASONING_LEVELS[level]}` : choose, { placement: "top" });
    }
    // One rebuild of the whole action row keeps the ring and the action from
    // accumulating duplicates across repeated renders.
    if (this.roots.occupancyPanel) this.tokenPanels?.delete(this.roots.occupancyPanel);
    ui.clear(controls);
    this.renderOccupancyRing(controls);
    this.renderSearchButton(controls);
    const running = this.streaming?.status === "running" || this.sending;
    const compacting = this.compacting === true;
    const button = ui.createEl(controls, "button", {
      cls: `scholar-quick-ask-send${running ? " is-running" : ""}`,
      attributes: { type: "button" },
    });
    ui.setIcon(button, running ? "square" : "send");
    ui.setTooltip(button, this.t(this.getSettings(), running ? "composer.stop" : "composer.send"), { placement: "top" });
    if (this.composerLocked || compacting || (!running && (this.loadingSessions || this.sessionActions.busy))) button.disabled = true;
    button.addEventListener("click", () => {
      if (compacting) return;
      if (running) void this.stopTurn();
      else void this.send();
    });
  }

  // A 14 px occupancy ring in a 28 px hit target. With a configured capacity it
  // shows `~used / capacity` and fills by percentage; without one it shows only
  // `~used tok` and no percentage.
  renderOccupancyRing(controls) {
    const ui = this.ui;
    this.roots.ring = controls;
    const occupancy = this.occupancy ?? { tokens: 0, estimated: true };
    const capacity = this.sessionReadOnly ? null : this.capacityTokens ?? null;
    const color = occupancyColor(occupancy.tokens, capacity);
    const ring = ui.createEl(controls, "button", {
      cls: `scholar-quick-ask-occupancy is-${color}`,
      attributes: { type: "button", "aria-label": this.t(this.getSettings(), "token.occupancy") },
    });
    const ratio = capacity ? Math.min(1, occupancy.tokens / capacity) : null;
    if (ratio !== null) {
      ring.style.setProperty("--scholar-quick-ask-occupancy", `${Math.round(ratio * 100)}%`);
    }
    const estimated = occupancy.exact ? "" : "~";
    const label = this.sessionReadOnly ? this.t(this.getSettings(), "token.sessionUsage") : capacity
      ? `${estimated}${formatTokens(occupancy.tokens)} / ${formatTokens(capacity)}`
      : `${estimated}${formatTokens(occupancy.tokens)}`;
    ui.setTooltip(ring, label, { placement: "top" });
    const panel = ui.createEl(controls, "div", { cls: "scholar-quick-ask-token-panel scholar-quick-ask-occupancy-panel" });
    panel.hidden = true;
    this.roots.occupancyPanel = panel;
    this.roots.occupancyButton = ring;
    panel.hidden = !this.occupancyPanelOpen;
    ring.setAttribute("aria-expanded", String(!panel.hidden));
    const list = ui.createEl(panel, "dl", { cls: "scholar-quick-ask-token-detail" });
    ui.createEl(list, "dt", { text: this.t(this.getSettings(), "token.currentContext") });
    const contextValue = ui.createEl(list, "dd", { cls: "scholar-quick-ask-context-value" });
    ui.createEl(contextValue, "span", { text: this.sessionReadOnly ? "—" : `${estimated}${formatTokens(occupancy.tokens)}` });
    if (capacity) ui.createEl(contextValue, "span", { text: `/ ${formatTokens(capacity)}` });
    if (!this.sessionReadOnly && !occupancy.exact) ui.createEl(contextValue, "small", { text: this.t(this.getSettings(), "token.estimated") });
    if (capacity) {
      ui.createEl(list, "dt", { text: this.t(this.getSettings(), "token.percent") });
      ui.createEl(list, "dd", { text: formatPercent(ratio) });
    }
    ui.createEl(list, "dt", { text: this.t(this.getSettings(), "token.sessionUsage") });
    ui.createEl(list, "dd", { text: formatTokens(this.sessionUsage ?? 0) });
    const composition = this.composition ?? null;
    if (composition) {
      for (const key of ["instructions", "tools", "messages"]) {
        ui.createEl(list, "dt", { text: this.t(this.getSettings(), `token.${key}`) });
        ui.createEl(list, "dd", { text: `~${formatTokens(composition[key] ?? 0)}` });
      }
    }
    const actions = ui.createEl(panel, "div", { cls: "scholar-quick-ask-context-actions" });
    const compact = ui.createEl(actions, "button", { cls: "scholar-quick-ask-compact-action", attributes: { type: "button" } });
    ui.setIcon(compact, "minimize-2");
    ui.createEl(compact, "span", { text: this.t(this.getSettings(), this.compacting ? "compaction.running" : "compaction.action") });
    const snapshot = this.activeSessionId ? this.runtime?.snapshot?.(this.activeSessionId) : null;
    compact.disabled = this.composerLocked || !snapshot || !snapshot.items?.length || snapshot.status === "running" || this.compacting || this.loadingSessions || this.sessionActions.busy;
    compact.addEventListener("click", () => { void this.compactContext(); });
    ui.createEl(actions, "small", { cls: "scholar-quick-ask-compact-hint", text: this.t(this.getSettings(), "compaction.actionHint") });
    ring.addEventListener("click", () => {
      if (this.occupancyPanelOpen) this.closeOccupancyPanel();
      else this.openOccupancyPanel();
    });
    this.registerTokenPanel(panel);
  }

  canCompactContext() {
    return !this.composerLocked && Boolean(this.activeSessionId) && !this.compacting && !this.sending && !this.loadingSessions &&
      !this.sessionActions.busy && this.runtime?.snapshot?.(this.activeSessionId)?.status !== "running";
  }

  async compactContext() {
    if (!this.canCompactContext()) return null;
    const sessionId = this.activeSessionId;
    try {
      const result = await this.runtime.compactNow(sessionId);
      if (!this.mounted || this.activeSessionId !== sessionId) return result;
      if (result.status === "invalid") this.showValidationError(result.errors);
      else if (result.status === "skipped" || result.status === "rejected") this.ui.notice(this.t(this.getSettings(), "compaction.nothing"));
      else if (result.status === "busy") this.ui.notice(this.t(this.getSettings(), "composer.busy"));
      else if (result.error?.code === "SESSION_RELOAD") this.ui.notice(result.error.message);
      return result;
    } catch { this.ui.notice(this.t(this.getSettings(), "compaction.failed")); }
    finally {
      if (this.mounted && this.activeSessionId === sessionId) {
        this.compacting = false;
        this.refreshTokenFacts(); this.renderSendButton();
      }
    }
  }

  submitComposerCommand(command, draft) {
    if (command === "undo") return this.withdrawLastTurn(draft);
    if (!this.activeSessionId || (command === "compact" && !this.canCompactContext())) return null;
    this.composer.clear();
    return command === "compact" ? this.compactContext() : this.setWebSearch(true);
  }

  // Submitting a question stages the pending context, sends the turn, and keeps
  // the UI a projection of the durable records.
  async send(retrySubmission = null) {
    if (this.composerLocked || !this.runtime || this.sending || this.loadingSessions || this.sessionActions.busy) return null;
    if (!retrySubmission) {
      if (this.composer?.isEditingReference) return null;
      const draft = this.composer?.getDraft?.() ?? this.composer?.text ?? "";
      const command = commandFromDraft(draft);
      if (command) return this.submitComposerCommand(command, draft);
    }
    if (!this.activeSessionId) { await this.newSession(); if (!this.activeSessionId) return null; }
    if (this.runtime.snapshot?.(this.activeSessionId)?.status === "running") return null;
    const sessionId = this.activeSessionId;
    const webSearch = this.runtime.searchEnabled(sessionId);
    const webSearchRevision = this.runtime.searchRevision(sessionId);
    const reasoning = this.runtime.reasoningEffort(sessionId);
    // Listing the rows records the chips in the draft captured next.
    const rows = retrySubmission ? [] : this.pendingPdfRows();
    const captured = this.captureDraft();
    const submission = retrySubmission ?? {
      draft: captured.composer, pending: captured.pending,
      question: this.composer?.text ?? "", references: [...(this.composer?.paths ?? [])],
      images: this.pendingImagePaths(),
    };
    if (!submission.question && !submission.images?.length) return null;
    // Without image support an image chip is not among the draft's images.
    const imageChip = !retrySubmission && this.composer?.markers?.some(text => this.chipStatus(text) === "image");
    if ((submission.images?.length || imageChip) && !this.checkImageSupport(sessionId)) {
      return { status: "failed", accepted: false, error: { code: "IMAGE_UNSUPPORTED" } };
    }
    const explorations = (submission.pending.explorations ?? []).filter(transfer => captured.pending.explorations?.includes(transfer));
    if (!retrySubmission) {
      if (this.pdfAttachments.blocked(sessionId, rows, this.pdfOptions(sessionId))) {
        this.renderPending();
        this.showValidationError({ pdfs: true });
        return { status: "invalid" };
      }
      if (rows.length) submission.pdfs = rows.map(({ path, pages }) => ({ path, pages }));
    }
    submission.rendererVersion = RENDERER_VERSION;
    const validation = this.runtime.validateForSend?.(this.runtime.stateFor(sessionId));
    if (validation && !validation.valid) { this.showValidationError(validation.errors); return { status: "invalid" }; }
    const searchValidation = this.runtime.validateSearchForSend(sessionId, webSearch);
    if (!searchValidation.valid) { this.showValidationError(searchValidation.errors); return { status: "invalid", errors: searchValidation.errors }; }
    this.roots.validation?.remove?.(); this.roots.validation = null;
    // One send per session, reserved before the draft or the tracker changes:
    // another sidebar on this session, or this one after switching away and
    // back, must not stage over a send that is still reading its files.
    const originalDraft = { ...this.drafts.get(sessionId), ...captured };
    const previousMessages = this.messages;
    const previousSubmission = this.lastSubmission;
    const reservation = this.runtime.reserveSend?.(sessionId) ?? null;
    if (!reservation && this.runtime.reserveSend) {
      this.ui.notice(this.t(this.getSettings(), "composer.busy"));
      return { status: "busy" };
    }
    try {
      this.sendReservations.set(sessionId, reservation);
      let entry, cleared, switches = [];
      try {
        const prepared = prepareSubmission(this.messages, originalDraft, submission, Boolean(retrySubmission));
        entry = prepared.entry;
        cleared = prepared.cleared;
        if (reservation) reservation.stagedEntry = entry;
        this.pending = prepared.draft.pending;
        if (prepared.draft.composer !== captured.composer) this.composer.setDraft(prepared.draft.composer);
        this.drafts.set(sessionId, prepared.draft);
        this.saveDraft();
        this.messages = prepared.messages;
        if (!retrySubmission) {
          const snapshot = this.runtime.snapshot?.(sessionId);
          switches = switchEntries(snapshot?.editableTurn?.payload, { config: snapshot?.config, reasoningEffort: reasoning });
          if (switches.length) this.messages.splice(this.messages.indexOf(entry), 0, ...switches);
        }
        this.lastSubmission = submission;
        this.streaming = { status: "running", reasoning: "", text: "", error: null };
        this.conversationRenderer.resetLive(this.roots.live);
        this.scrollFollow.submit();
        this.renderPending();
        this.renderSendButton();
        this.renderConversation();
        this.scheduleFollow();
      } catch {
        // Setup is synchronous: no newer draft can have arrived yet.
        this.messages = previousMessages;
        this.lastSubmission = previousSubmission;
        this.streaming = null;
        this.pending = captured.pending;
        this.drafts.set(sessionId, originalDraft);
        this.composer.setDraft(captured.composer);
        this.environment.ui.notice(this.t(this.getSettings(), "composer.failed"));
        return { status: "failed", accepted: false };
      }
      let result, pdfs = [];
      this.removedPdfPages.delete(sessionId);
      try {
        if (submission.pdfs?.length) {
          const tracker = this.trackerFor?.(sessionId);
          pdfs = await this.pdfAttachments.prepareForSend(sessionId, submission.pdfs, {
            ...this.pdfOptions(sessionId), signal: reservation?.controller.signal,
            attachedAt: path => tracker?.attachedPdfs?.().find(pdf => pdf.path === path) ?? null });
          if (!pdfs) return this.finishSubmission({ status: "failed", accepted: false, error: { code: "PDF_BLOCKED" } },
            { sessionId, reservation, submission, entry, switches, cleared, retry: Boolean(retrySubmission) });
        }
        const additions = submission.additions
          ? this.trackerFor?.(sessionId)?.mutationsForRetry?.(submission.additions) ?? submission.additions
          : await this.stagedMutations(submission.references, submission.pending.selections, sessionId);
        submission.additions = additions;
        // Staging can refresh a selection. Replace the visible snapshot only when
        // its display changed, preserving append-only painting in the common case.
        const selections = selectionSnapshots(additions);
        const index = this.messages.indexOf(entry);
        if (JSON.stringify(entry.selections ?? []) !== JSON.stringify(selections)) {
          entry = { ...entry, selections };
          if (reservation) reservation.stagedEntry = entry;
          if (index >= 0) this.messages[index] = entry;
          if (this.activeSessionId === sessionId && this.mounted) this.renderConversation();
        }
        result = await this.runtime.send(sessionId, submission.question, { reservation, additions, webSearch, webSearchRevision, reasoning, rendererVersion: submission.rendererVersion, images: submission.images ?? [], ...(pdfs.length && { pdfs }), explorations, editDraft: submission.originalDraftUnavailable ? null : { version: 1, composer: submission.draft, pending: submission.pending, images: submission.images ?? [] } });
      } catch {
        if (reservation?.controller.signal.aborted && !reservation.consumed) result = { status: "stopped", accepted: false };
        else {
          result = { status: "failed", accepted: false };
          this.environment.ui.notice(this.t(this.getSettings(), "composer.failed"));
        }
      }
      const picked = pdfs.some(pdf => pdf.content === "pages");
      if (picked && result?.error?.code === "CAPACITY") result = { ...result, error: { code: "PDF_CAPACITY" } };
      return this.finishSubmission(result, { sessionId, reservation, submission, entry, switches, pdfs, cleared, retry: Boolean(retrySubmission) });
    } finally {
      reservation?.release();
      if (this.sendReservations.get(sessionId) === reservation) this.sendReservations.delete(sessionId);
      if (this.activeSessionId === sessionId && this.mounted) {
        this.renderSendButton();
        this.renderPending();
        this.renderConversation();
      }
    }
  }

  finishSubmission(result, { sessionId, reservation, submission, entry, switches, retry, cleared, pdfs = [] }) {
    if (result?.error?.code === "IMAGE_TOTAL" && pdfs.length) this.ui.notice(this.t(this.getSettings(), "pdf.imageTotal"));
    else if (result?.error?.code?.startsWith("IMAGE_")) this.imageError(result.error);
    const accepted = result?.accepted || ["complete", "incomplete"].includes(result?.status);
    const cancelled = result?.status === "stopped" && !accepted;
    const visible = this.activeSessionId === sessionId && this.mounted;
    if (accepted && submission.pdfs) {
      // The session holds them now; their rows come from its tracker.
      for (const { path } of submission.pdfs) this.pdfAttachments.drop(sessionId, path);
      if (visible) this.pending = settlePdfDraft(this.pending);
      else if (this.drafts.has(sessionId)) {
        const draft = this.drafts.get(sessionId);
        this.drafts.set(sessionId, { ...draft, pending: settlePdfDraft(draft.pending) });
      }
    }
    if (result?.turnId && visible) {
      const entry = this.messages.find(entry => entry.submission === submission || entry.retry === submission);
      if (entry) {
        entry.turnId = result.turnId;
        // Only an accepted question is in the log, so only it can be explored.
        if (accepted) {
          entry.messageKey = messageKey(result.turnId, "user");
          this.conversationRenderer.markExplorable?.(entry);
        }
      }
    }
    // Stop takes the question back. Reading PDFs takes long enough to type the
    // next one, so a question with PDFs whose draft cannot be put back stays.
    let discarded = cancelled;
    if (!accepted && (visible || this.drafts.has(sessionId))) {
      const current = visible ? { ...this.drafts.get(sessionId), ...this.captureDraft() }
        : this.drafts.get(sessionId) ?? { composer: "", pending: createPendingContext() };
      const recovered = recoverSubmittedDraft(current, submission, {
        restoreDraft: cancelled || !retry || cleared || result?.error?.code === "SESSION_RELOAD",
      });
      const restored = recovered.failedSubmission.restored;
      discarded = cancelled && (restored || !submission.pdfs?.length);
      if (discarded) recovered.failedSubmission = null;
      this.drafts.set(sessionId, recovered);
      if (visible) {
        this.pending = recovered.pending;
        if (restored) this.composer.setDraft(recovered.composer);
      }
      // Retain a retry of this exact question even if a different draft is
      // already being typed. It must never send or clear that newer draft.
      const index = this.messages.indexOf(entry);
      if (!discarded) {
        entry = { ...entry, retry: submission };
        if (index >= 0) this.messages[index] = entry;
        if (reservation) reservation.stagedEntry = entry;
      }
    }
    if (!visible) return result;
    const removed = this.removedPdfPages.get(sessionId) ?? 0;
    let noted = false;
    if (cancelled) {
      this.streaming = null;
      this.lastSubmission = null;
      if (!result.turnId && discarded) this.messages = this.messages.filter(item => item !== entry && !switches.includes(item));
    } else if (result?.status === "complete" || result?.status === "incomplete" || (result?.status === "stopped" && accepted)) {
      this.conversationRenderer.settleReasoning(result.processVersion !== 1);
      const notice = result.status === "incomplete" ? incompleteNotice(result) : null;
      const process = result.processVersion === 1 && this.updateProcess(result.turnId, result.process, result.status, result.text, notice);
      const sources = pdfSources([...pdfs, ...toolReadPages(this.runtime.snapshot(sessionId)?.toolGroups, result.turnId)]);
      noted = Boolean(result.text || result.refusalExplanation || (result.processVersion !== 1 && result.reasoning));
      if (noted) this.messages.push({
        ...(sources.length && { pdfSources: sources }), ...(removed && { removedPdfPages: removed }),
        role: "assistant", text: result.text ?? "", reasoning: result.processVersion === 1 ? "" : result.reasoning ?? "", settled: true, turnId: result.turnId,
        refusalExplanation: result.refusalExplanation,
        ...(result.turnId ? { messageKey: messageKey(result.turnId, "assistant") } : {}),
        sources: result.sources ?? [], searchSuggestions: result.searchSuggestions ?? [], searchStatuses: result.searchStatuses ?? [], displayText: result.displayText,
        usage: this.usage ?? null, model: (this.getConfig?.(sessionId) ?? {}).model ?? null,
        startedAt: result.startedAt, finishedAt: result.finishedAt,
      });
      if (notice && needsIncompleteNotice(notice, process?.steps)) this.messages.push(notice);
      this.streaming = null;
      this.stagedReferences = new Set(); this.stagedSelections = new Set();
    } else if (result?.status === "invalid" || result?.status === "busy") {
      this.streaming = null;
      if (result.status === "invalid") this.showValidationError(result.errors);
      else this.ui.notice(this.t(this.getSettings(), "composer.busy"));
    } else {
      this.streaming = { ...(this.streaming ?? {}), status: "failed", text: result?.text ?? this.streaming?.text ?? "",
        reasoning: result?.reasoning ?? this.streaming?.reasoning ?? "", error: result?.error ?? null };
    }
    if (removed && !noted && (!cancelled || this.messages.includes(entry))) this.messages.push({ kind: "pdf-removed", turnId: result?.turnId, count: removed });
    this.refreshPendingFiles();
    this.saveDraft();
    this.refreshTokenFacts();
    return result;
  }

  retryFailedSubmission() {
    const failed = this.drafts.get(this.activeSessionId)?.failedSubmission;
    if (failed?.submission || this.lastSubmission) return this.send(failed?.submission ?? this.lastSubmission);
    const turn = this.runtime.stateFor(this.activeSessionId)?.turn;
    const original = recoverableDraft(turn?.editDraft) ? turn.editDraft : null;
    // A question never accepted keeps only what was picked: { path, content, pages }.
    const pdfs = turn?.pdfDetails?.map(pageChoice);
    const pending = original?.pending ?? { files: [], selections: [], images: turn?.imagePaths ?? [] };
    if (turn?.question || turn?.imagePaths?.length) return this.send({ question: turn.question, draft: original?.composer ?? turn.question, references: [],
      images: turn.imagePaths ?? [], pending: pdfs ? { ...pending, pdfs } : pending, ...(pdfs && { pdfs }),
      originalDraftUnavailable: !original, additions: turn.additions ?? [], rendererVersion: turn.rendererVersion });
    return null;
  }

  // The staged input for this question: newly referenced files and dragged
  // selections. The internal tracker learns about every staged item, so it can
  // start tracking exactly when the endpoint accepts the turn. Staging the same
  // item twice is idempotent per question.
  async stagedMutations(references, selections = this.pending.selections, sessionId = this.activeSessionId) {
    references = supportedReferences(references, path => this.environment.vault.resolveRole?.(path) === "markdown");
    const tracker = this.trackerFor?.(sessionId);
    tracker?.replacePending?.({ references, selections });
    if (tracker?.replacePending && tracker?.mutationsForSend) return await tracker.mutationsForSend();
    const mutations = [];
    const seenReferences = new Set(this.stagedReferences ?? (this.stagedReferences = new Set()));
    const seenSelections = new Set(this.stagedSelections ?? (this.stagedSelections = new Set()));
    for (const path of references) {
      if (seenReferences.has(path)) continue;
      seenReferences.add(path);
      tracker?.stageReference?.(path);
      mutations.push({ kind: "reference", path });
    }
    for (const selection of selections) {
      const key = [selection.path, selection.page ?? selection.from ?? "", selection.endPage ?? selection.to ?? "", selection.text].join("\u0000");
      if (seenSelections.has(key)) continue;
      seenSelections.add(key);
      tracker?.stageSelection?.({ ...selection });
      mutations.push({ kind: "selection", ...selection });
    }
    return mutations;
  }

  // Pull the live token facts from the conversation runtime: the occupancy ring
  // and the detail panels are projections of it, never a second source of truth.
  refreshTokenFacts() {
    if (!this.runtime?.snapshot || !this.activeSessionId) return null;
    const snapshot = this.runtime.snapshot(this.activeSessionId);
    if (!snapshot) return null;
    this.occupancy = snapshot.occupancy;
    this.sessionUsage = snapshot.sessionUsage ?? 0;
    this.usage = snapshot.turnUsage ?? null;
    this.capacityTokens = sessionContextWindow(snapshot.config, this.getSettings()?.quickAsk);
    this.composition = snapshot.price?.components
      ? {
        instructions: snapshot.price.components.instructions,
        tools: snapshot.price.components.tools,
        messages: snapshot.price.components.history + snapshot.price.components.additions + snapshot.price.components.question,
      }
      : null;
    return snapshot;
  }

  currentTracker() {
    if (typeof this.trackerFor !== "function" || !this.activeSessionId) return null;
    return this.trackerFor(this.activeSessionId);
  }

  showValidationError(errors) {
    const key = errors?.pdfs ? "pdf.blocked" : errors?.protocol ? "composer.validationProtocol" : errors?.searchServer ? "search.invalidServer" : errors?.searchProvider ? "search.invalidProvider" : errors?.searchSecret ? "search.missingSecret" : errors?.baseUrl ? "composer.validationBaseUrl"
      : errors?.contextWindowTokens ? "composer.validationContextWindow"
        : "composer.validationRequired";
    this.roots.validation?.remove?.();
    this.roots.validation = this.ui.createEl(this.roots.composer, "div", {
      cls: "scholar-quick-ask-error", text: this.t(this.getSettings(), key),
      attributes: { role: "status" },
    });
  }

  async stopTurn() {
    if (!this.runtime || !this.activeSessionId) return false;
    return this.runtime.stop(this.activeSessionId);
  }

  // While a Selection Exploration is dragged over the conversation, outlines
  // it and says where a drop goes: "current", "new", "blocked" or null.
  showExplorationDrop(state) {
    const container = this.roots.container;
    if (!container) return;
    container.classList.toggle("is-exploration-drop", state === "current" || state === "new");
    container.classList.toggle("is-exploration-blocked", state === "blocked");
    if (!state) {
      this.roots.dropHint?.remove();
      this.roots.dropHint = null;
      return;
    }
    this.roots.dropHint ??= this.ui.createEl(container, "div", { cls: "scholar-quick-ask-exploration-drop-hint",
      attributes: { "aria-hidden": "true" } });
    const text = this.t(this.getSettings(), `explore.drop.${state}`);
    if (this.roots.dropHint.textContent !== text) this.roots.dropHint.textContent = text;
  }

  // File explorer URIs stage Composer chips. Editor-selection captures keep
  // their existing exact-text validation and restricted pending/composer targets.
  async handleDrop(event, region) {
    if (this.composerLocked) { event.preventDefault?.(); event.stopPropagation?.(); return; }
    this.roots.composer.classList.remove("is-drag-over");
    const offer = this.explorationDrag?.get?.();
    if (offer) {
      this.showExplorationDrop(null);
      // In the input, the editor inserts the exploration's Markdown.
      if (this.roots.input.contains(event.target)) return;
      event.preventDefault(); event.stopPropagation();
      if (!offer.blocked) offer.transfer(this.activeSessionId ?? null);
      return;
    }
    const files = this.ui.droppedImages(event);
    if (files.length) {
      event.preventDefault(); event.stopPropagation();
      await this.importImages(files);
      return;
    }
    const capture = this.captureHolder?.get?.();
    if (!capture) {
      let paths = this.environment.vault.droppedFilePaths?.(event.dataTransfer) ?? [];
      if (paths.length === 0) {
        // Do not let an unresolvable/foreign URI turn into raw Composer text.
        if (Array.from(event.dataTransfer?.types ?? []).includes("text/uri-list")) {
          event.preventDefault(); event.stopPropagation();
        }
        return;
      }
      event.preventDefault(); event.stopPropagation();
      const coordinates = this.roots.input.contains(event.target) ? { x: event.clientX, y: event.clientY } : null;
      if (paths.some(imageMime) && !this.checkImageSupport()) paths = paths.filter(path => !imageMime(path));
      this.composer.insertFiles(paths, coordinates);
      if (paths.some(path => !canReferencePath(path))) this.ui.notice(this.t(this.getSettings(), "composer.unrepresentablePath"));
      return;
    }
    if (!isAcceptedDropTarget(region, { pendingArea: this.roots.pending, composerArea: this.roots.composer })) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    region.classList?.remove("is-drag-over");
    // Only the issuing host view can authorize the origin. A MIME payload
    // alone never grants access to a file.
    const focusComposer = this.roots.input.contains(region);
    const sessionId = this.activeSessionId;
    const result = await validateDrop({
      capture,
      vault: this.environment.vault,
      normalizePath: (path) => this.environment.vault.normalizePath(path),
    });
    if (this.composerLocked || this.activeSessionId !== sessionId) return;
    if (!result.accepted) {
      if (result.reason === "stale-text") {
        this.environment.ui.notice(this.t(this.getSettings(), "context.staleSelection"));
      } else if (result.reason === "incomplete-pdf") {
        this.ui.notice(this.t(this.getSettings(), "pdf.incompleteSelection"));
      }
      return;
    }
    const { selection } = result;
    if (selection.page == null) this.pending = addFile(this.pending, selection.path);
    else if (!this.pendingPdfRows().some(row => row.path === selection.path)) {
      this.pending = setPdfPages(this.pending, selection.path, "");
    }
    this.pending = addSelection(this.pending, selection);
    this.saveDraft();
    this.renderPending();
    if (focusComposer) this.composer.focus();
  }

  // A collapsed sidebar keeps its view mounted.
  syncShownSession() {
    if (!this.mounted) return false;
    const visible = this.roots.container.clientHeight > 0 && this.roots.container.clientWidth > 0;
    this.sessionStore.showSession(visible ? this.activeSessionId : null);
    return visible;
  }

  async reloadSessions() {
    this.loadingSessions = true;
    const { sessionConfigSnapshot } = require("./settings");
    await this.sessionStore.ensureActiveSession(sessionConfigSnapshot(this.getSettings()?.quickAsk));
    this.sessions = await this.sessionStore.listSessions();
    const index = await this.sessionStore.loadIndex();
    if (!this.activeSessionId && index.activeSessionId) adoptUnassignedDraft(this.drafts, index.activeSessionId, this.captureDraft());
    this.activeSessionId = index.activeSessionId;
    this.trackedSessionId = this.activeSessionId;
    this.syncShownSession();
    // Hide the previous session's explorations before the slower activation.
    this.onSessionShown?.();
    this.restoreDraft();
    await this.activateSession(this.activeSessionId, { recover: true });
    this.loadingSessions = false;
    this.onSessionShown?.();
    this.renderHeader();
    return this.sessions;
  }

  // A send still reading PDFs stops, so nothing is sent from a deleted session.
  async stopReadingPdfs() {
    for (const [id, reservation] of this.sendReservations) {
      if (!this.pdfAttachments.sending(id)) continue;
      reservation?.controller.abort();
      await reservation?.done;
    }
  }

  // Clearing all data moves the sidebar to a new session before the others are
  // removed. It is one step, so what is typed next belongs to the new session.
  continueIn(id) {
    // A sidebar still loading shows the new session once it has loaded.
    if (!this.activeSessionId && !this.hasUnsentDraft()) return;
    if (this.activeSessionId === id) {
      if (!this.hasUnsentDraft()) this.restoreDraft();
      return;
    }
    this.saveDraft();
    this.pdfAttachments.clear();
    moveUnsentDraft(this.drafts, this.activeSessionId, id);
    this.pending = this.drafts.get(id)?.pending ?? createPendingContext();
    this.activeSessionId = this.trackedSessionId = id;
  }

  async sessionsCleared() {
    return this.runSessionAction(async () => {
      if (!this.mounted) return null;
      if (this.activeSessionId) this.saveDraft();
      return this.reloadSessions();
    });
  }

  // Activation is the one place a session body loads. It replays the visible
  // conversation from the canonical records, prepares the runtime state, and
  // reconciles still-tracked files with one cached read each.
  async activateSession(id, { recover = false } = {}) {
    const generation = ++this.activationGeneration;
    // This view's send of this session, which may end while the log is read.
    const sending = this.sendReservations?.get(id);
    this.roots.searchStatus?.remove(); this.roots.searchStatus = null;
    if (id !== this.searchedSessionId) this.search?.close({ focus: false });
    this.searchedSessionId = id;
    this.lastSubmission = null;
    this.conversationRenderer.settleReasoning(false);
    this.cancelConversationPaint();
    this.conversationRenderer.resetLive(this.roots.live);
    this.scrollFollow.submit();
    this.messages = [];
    // Omissions recorded while the log is being read may be missing from it.
    this.imageChanges = [];
    const replay = records => {
      this.messages = conversationFromRecords(records ?? []);
      omitImages(this.messages, this.imageChanges);
    };
    this.hasSessionHistory = false;
    this.sessionUnavailable = false;
    this.sessionReadOnly = false;
    this.streaming = null;
    this.usage = null;
    this.occupancy = null;
    this.sessionUsage = 0;
    this.capacityTokens = null;
    this.compacting = false;
    this.closeTokenPanels();
    this.roots.validation?.remove?.();
    this.roots.validation = null;
    // Paint the new (initially empty) projection before awaiting recovery;
    // an error must never leave the previous session's conversation visible.
    if (this.roots.conversation) this.renderConversation();
    if (this.roots.pending) this.renderPending();
    this.renderSendButton();
    if (!id || !this.runtime?.load) return null;
    let loaded = null;
    try {
      let previewed = false;
      loaded = await this.runtime.load(id, { onParsed: async parsed => {
        if (generation !== this.activationGeneration || !this.mounted) return;
        replay(parsed.records);
        previewed = true;
        this.renderConversation();
        if (this.messages.length) await this.yieldHistoryPaint();
      } });
      if (!previewed && generation === this.activationGeneration)
        replay(loaded?.parsed?.records);
    } catch (error) {
      if (generation !== this.activationGeneration || !this.mounted) return null;
      this.sessionUnavailable = true;
      this.composer?.setReadOnly?.(true);
      this.environment.ui.notice(this.t(settings0(this), error.code === "UNKNOWN_SCHEMA" ? "sidebar.unknownSchema" : "sidebar.sessionUnavailable", { version: error.version }));
      return null;
    }
    if (generation !== this.activationGeneration || !this.mounted) return null;
    const unknown = loaded?.parsed?.unknownFeatures ?? [];
    this.sessionReadOnly = unknown.length > 0;
    this.composer?.setReadOnly?.(this.composerLocked);
    if (this.sessionReadOnly) {
      this.roots.validation = this.renderReadOnlyNotice(unknown);
      this.refreshTokenFacts();
      this.renderSendButton();
      return loaded;
    }
    const recoveredDraft = this.runtime.snapshot?.(id)?.restoredDraft;
    if (recoveredDraft && !this.drafts.get(id)?.restoreHandled && !this.hasUnsentDraft()) {
      this.drafts.set(id, { ...recoveredDraft, restoreHandled: true });
      this.restoreDraft();
    }
    this.hasSessionHistory = hasQuestionHistory(loaded?.parsed?.records);
    const repairingTools = recover && loaded?.state?.toolRepair;
    if (recover && this.runtime.recover) {
      // A pending turn with a recoverable stored Response is retrieved; the
      // runtime marks everything else interrupted and retryable.
      const recovered = await this.runtime.recover(id, { retrieve: this.retrieveResponse ? (responseId, turnId) => this.retrieveResponse(id, responseId, turnId) : null });
      if (recovered?.status === "interrupted") {
        this.environment.ui.notice(this.t(settings0(this), "sidebar.turnInterrupted"));
      }
    }
    if (generation !== this.activationGeneration) return null;
    await this.reconcileTracking(id);
    if (generation !== this.activationGeneration) return null;
    this.composer?.refreshReferences?.();
    this.refreshPendingFiles();
    this.refreshTokenFacts();
    const snapshot = this.runtime.snapshot?.(id);
    // A question still being sent has no accepted input in the log yet, so
    // the log alone would show its answer without it. Show the entry the
    // send is holding until the log has the question.
    const staged = snapshot?.stagedEntry ?? (sending?.stagedEntry?.retry ? sending.stagedEntry : null);
    if (staged && !this.messages.includes(staged) && !questionAccepted(loaded?.parsed?.records, snapshot.stagedTurnId)) {
      this.messages.push(staged);
      // The accepted projection finds this question through its submission,
      // and places a transferred exploration's card before it.
      this.lastSubmission = staged.submission ?? null;
    }
    this.processToolGroups = new Map((snapshot?.toolGroups ?? []).map(group => [group.id, group]));
    if (repairingTools) {
      // The preview predates crash recovery. Keep its step order and any
      // unsegmented steps, but replace stale tool statuses and summaries.
      for (const entry of this.messages) {
        if (entry.kind !== 'process') continue;
        let changed = false;
        for (const step of entry.steps) {
          if (step.kind !== 'tool') continue;
          const call = this.processToolGroups.get(step.groupId)?.calls.find(c => c.callId === step.callId);
          if (call?.status === 'interrupted') {
            step.call = call;
            changed = true;
          }
        }
        if (changed) this.conversationRenderer.updateProcess(entry);
      }
    }
    const modernTurnIds = new Set(this.messages.filter(entry => entry.kind === 'process').map(entry => entry.turnId));
    for (const group of snapshot?.toolGroups ?? []) if (!modernTurnIds.has(group.turnId) && group.turnId !== (snapshot?.processVersion === 1 ? snapshot.turnId : null)) this.updateToolHistory(group);
    if (snapshot?.processVersion === 1 && (snapshot.status === 'running' || !this.messages.some(entry => entry.kind === 'process' && entry.id === snapshot.turnId)))
      this.updateProcess(snapshot.turnId, snapshot.process, snapshot.status);
    this.compacting = snapshot?.compaction?.running === true;
    if (!this.compacting && snapshot && ["running", "failed", "interrupted"].includes(snapshot.status)) {
      const hasAnswer = this.messages.some(entry => entry.role === 'assistant' && entry.turnId === snapshot.turnId);
      this.streaming = { status: snapshot.status,
        text: snapshot.processVersion === 1 ? (hasAnswer ? '' : processParts(snapshot.process).answer) : snapshot.text ?? '',
        reasoning: snapshot.processVersion === 1 ? '' : snapshot.reasoning ?? '', error: snapshot.error,
        processVersion: snapshot.processVersion, process: snapshot.process };
    }
    return loaded;
  }

  async yieldHistoryPaint() {
    this.finishHistoryPaint?.();
    const owner = this.roots.container.ownerDocument.defaultView;
    await new Promise(resolve => {
      let frame = null;
      let task = null;
      const finish = () => {
        owner.clearTimeout(fallback);
        if (task !== null) owner.clearTimeout(task);
        if (frame !== null) owner.cancelAnimationFrame(frame);
        this.finishHistoryPaint = null;
        resolve();
      };
      this.finishHistoryPaint = finish;
      const fallback = owner.setTimeout(finish, 50);
      frame = owner.requestAnimationFrame(() => { task = owner.setTimeout(finish, 0); });
    });
  }

  // Restore reconciliation: one cached read per still-tracked file, compared
  // directly with the last successfully sent content. No hash, no polling.
  async reconcileTracking(sessionId) {
    const tracker = this.trackerFor?.(sessionId);
    if (!tracker?.trackedFiles || !tracker.reconcile) return null;
    const tracked = tracker.trackedFiles().filter((file) => file.status !== "staged");
    if (tracked.length === 0) return null;
    const reads = [];
    for (const file of tracked) {
      const text = await this.environment.vault.readText(file.path);
      if (typeof text === "string") reads.push({ path: file.path, text });
    }
    return tracker.reconcile(reads);
  }

  navigation() {
    const savedRole = this.activeSessionId ? this.runtime?.stateFor?.(this.activeSessionId)?.config?.systemPrompt : undefined;
    return sessionNavigation({
      sessions: this.sessions, activeSessionId: this.activeSessionId,
      busy: this.loadingSessions || this.sessionActions.busy,
      unavailable: this.sessionUnavailable || this.sessionReadOnly,
      roleChanged: savedRole !== undefined && savedRole !== (this.getSettings()?.quickAsk?.systemPrompt ?? ""),
      hasHistory: Boolean(this.hasSessionHistory || this.messages.length || this.streaming || this.sending),
      hasDraft: Boolean((this.composer?.getDraft?.() ?? this.composer?.text ?? "").trim() || this.pending.files.length || this.pending.selections.length || this.pending.images?.length || this.pending.explorations?.length || this.pendingPdfRows().length),
    });
  }

  async runSessionAction(work) {
    const task = this.sessionActions.run(work);
    this.renderHeader();
    try { return await task; }
    catch {
      this.environment.ui.notice(this.t(this.getSettings(), "sidebar.actionFailed"));
      return null;
    } finally {
      this.loadingSessions = false;
      if (this.mounted) {
        this.renderHeader();
        this.renderPending();
        this.renderConversation();
        this.renderSendButton();
      }
    }
  }

  async newSession() {
    if (!this.canCreateSession()) return this.activeSessionId;
    return this.runSessionAction(async () => {
      const { sessionConfigSnapshot } = require("./settings");
      this.saveDraft();
      const config = inheritSessionRole(sessionConfigSnapshot(this.getSettings()?.quickAsk),
        this.runtime?.snapshot?.(this.activeSessionId)?.config);
      const created = await this.sessionStore.createSession({ config });
      await this.reloadSessions();
      this.renderPending();
      this.renderConversation();
      return created.id;
    });
  }

  canCreateSession() { return this.navigation().canCreate; }

  refreshNewSessionButton() {
    if (this.roots.newSessionButton) this.roots.newSessionButton.disabled = !this.canCreateSession();
  }

  async selectSession(id) {
    if (id === this.activeSessionId || this.sessionActions.busy) return id;
    return this.runSessionAction(async () => {
      this.saveDraft();
      const index = await this.sessionStore.setActive(id);
      if (!index) return null;
      this.activeSessionId = id;
      this.trackedSessionId = id;
      this.syncShownSession();
      this.onSessionShown?.();
      this.streaming = null;
      this.restoreDraft();
      await this.activateSession(id, { recover: true });
      // Closing the view while the switch awaited storage already cleared it;
      // painting now would leave rendered answers no cleanup reaches.
      if (!this.mounted) return id;
      this.renderPending();
      this.renderConversation();
      this.renderSendButton();
      this.onSessionShown?.();
      return id;
    });
  }

  // A projection from the owning session's run. Projections for another
  // session are ignored here; that session's own view, if open, receives them.
  applySessionProjection(sessionId, projection) {
    if (projection.kind === "session-edited" && sessionId === this.activeSessionId) {
      if (projection.action === "session/withdrawn" && !this.sessionActions.busy) {
        const draft = this.runtime.snapshot(sessionId)?.restoredDraft;
        if (draft) this.drafts.set(sessionId, { ...draft, restoreHandled: true });
        this.restoreDraft();
        void this.activateSession(sessionId).then(() => { if (this.mounted) { this.renderHeader(); this.renderConversation(); this.renderSendButton(); } });
      } else { this.refreshTokenFacts(); this.renderHeader(); this.renderSendButton(); this.refreshImageSupport(); }
      return;
    }
    const summary = this.sessions.find(session => session.id === sessionId);
    if (summary && projection.kind === "title") {
      summary.title = projection.title;
      if (this.mounted) this.renderHeader();
    }
    if (summary && projection.kind === "turn") {
      summary.running = projection.status === "running";
      if (this.mounted) this.renderHeader();
    }
    if (sessionId !== this.trackedSessionId) return false;
    if (projection.kind === "images") {
      const removed = removedPageImages(projection.changes);
      if (removed) this.removedPdfPages.set(sessionId, (this.removedPdfPages.get(sessionId) ?? 0) + removed);
      this.imageChanges.push(...projection.changes);
      this.refreshImages({ targets: omitImages(this.messages, projection.changes) });
      return true;
    }
    if (projection.kind === "accepted") {
      const { explorations, turnId, retainedImages } = projection;
      if (explorations?.length) {
        this.pending = removeExplorations(this.pending, explorations);
        if (!this.messages.some(entry => entry.kind === "exploration" && entry.turnId === turnId)) {
          const index = this.messages.findLastIndex(entry => entry.role === "user" &&
            (entry.turnId === turnId || (this.lastSubmission && entry.submission === this.lastSubmission)));
          const cards = explorations.map(({ text, ...card }) => ({ kind: "exploration", turnId, ...card }));
          if (index < 0) this.messages.push(...cards, { role: "user", turnId, text: projection.question, images: projection.images });
          else this.messages.splice(index, 0, ...cards);
          this.renderConversation();
        }
      }
      if (retainedImages) {
        // While this session is still loading, only the send holds the question.
        const slots = imageSlots(turnId, retainedImages);
        const staged = this.runtime.stateFor(sessionId).staging?.stagedEntry;
        for (const entry of this.messages) if (entry.role === "user" && entry.turnId === turnId) entry.imageSlots = slots;
        if (staged) staged.imageSlots = slots;
        this.refreshImages({ targets: new Set(slots.map(slot => slot.target)) });
      }
      this.refreshPendingFiles();
    }
    if (projection.kind === "tool-status" && projection.status?.kind === "read") this.refreshPendingFiles();
    this.applyProjection(projection);
    return true;
  }

  async renameSession(id, title) {
    if ((id === this.activeSessionId && this.composerLocked) || this.sessionActions.busy || !this.sessions.some(session => session.id === id)) return null;
    return this.runSessionAction(async () => {
      const current = this.sessions.find(session => session.id === id);
      const value = title === undefined ? await this.askInDialog(() => this.ui.promptTitle(current.title)) : title;
      if (value === null || !String(value).trim()) return false;
      await this.sessionStore.rename(id, value);
      this.sessions = await this.sessionStore.listSessions();
      return true;
    });
  }

  async deleteSession(id) {
    if (this.sessionActions.busy || !this.sessions.some(session => session.id === id)) return false;
    return this.runSessionAction(async () => {
      const target = this.sessions.find(session => session.id === id);
      const label = (key, values) => this.t(this.getSettings(), key, values);
      const explorations = await this.countExplorations?.(id);
      let message = label("sidebar.deleteNamedConfirm", { title: target.title || label("sidebar.untitled") });
      if (explorations === null) message += "\n\n" + label("sidebar.deleteExplorationsUnknown");
      else if (explorations) message += "\n\n" + label("sidebar.deleteExplorations", { count: explorations });
      const confirmed = await this.askInDialog(() => this.ui.confirm(message, { title: label("sidebar.deleteSession") }));
      if (!confirmed) return false;
      this.saveDraft();
      // A send still reading PDFs stops first, then the readings are released.
      const waiting = this.pdfAttachments.sending(id) ? this.sendReservations.get(id) : null;
      waiting?.controller.abort();
      await waiting?.done;
      this.pdfAttachments.forget(id);
      if (typeof this.deleteSessionData === "function") await this.deleteSessionData(id);
      else await this.sessionStore.delete(id);
      this.drafts.delete(id);
      if (this.activeSessionId === id) await this.reloadSessions();
      else this.sessions = await this.sessionStore.listSessions();
      this.renderPending();
      this.renderConversation();
      this.renderSendButton();
      return true;
    });
  }

  sessionRoleName() {
    const snapshot = this.runtime?.snapshot?.(this.activeSessionId);
    const config = snapshot?.config;
    if (!config) return profileName(activeProfile(this.getSettings()?.quickAsk), this.getSettings());
    if (config.systemProfileName) return config.systemProfileName;
    if (config.systemProfileId) return profileName({ id: config.systemProfileId, name: null }, this.getSettings());
    if (snapshot.roleDisplayProfile) return profileName(snapshot.roleDisplayProfile, this.getSettings());
    return this.t(this.getSettings(), "editing.savedRole");
  }

  canConfigure() {
    return !this.composerLocked && !this.loadingSessions && !this.sending && !this.sessionActions.busy && this.runtime?.canEdit?.(this.activeSessionId);
  }

  openRoleMenu(anchor) {
    if (!this.canConfigure()) return;
    const sessionId = this.activeSessionId;
    const config = this.runtime.snapshot(sessionId).config;
    this.closeChoiceMenu?.();
    this.closeChoiceMenu = this.ui.choiceMenu(anchor, [{ entries: normalizeProfiles(this.getSettings()?.quickAsk).systemProfiles.map(profile => ({
      label: profileName(profile, this.getSettings()),
      current: profile.id === config.systemProfileId && profile.prompt === config.systemPrompt,
      choose: () => { if (sessionId === this.activeSessionId) void this.configureSession({
        systemProfileId: profile.id, systemProfileName: profileName(profile, this.getSettings()), systemPrompt: profile.prompt,
      }); },
    })) }]);
  }

  openModelMenu(anchor) {
    if (!this.canConfigure()) return;
    const sessionId = this.activeSessionId, config = this.runtime.snapshot(sessionId).config;
    const settings = this.getSettings();
    const choices = modelChoices(settings?.quickAsk, null, this.t(settings, "providers.default"), settings?.language);
    // Connections can share an endpoint, key and model; mark only one of them.
    const matches = choices.filter(choice => !changedConnection(config, choice.config));
    const selected = matches.find(choice => choice.profileId === config.providerProfileId) ?? matches[0];
    this.closeChoiceMenu?.();
    this.closeChoiceMenu = this.ui.modelMenu(anchor, [
      { label: this.t(this.getSettings(), "providers.chooseModel"), entries: choices.map(choice => ({
        label: choice.label, detail: choice.detail, current: choice === selected,
        choose: () => { if (sessionId === this.activeSessionId) void this.configureSession(choice.config); },
      })) },
      { label: this.t(this.getSettings(), "reasoning.effort"), entries: this.runtime.availableReasoningEfforts(sessionId).map(value => ({
        label: REASONING_LEVELS[value], current: value === this.runtime.reasoningEffort(sessionId),
        choose: () => { if (sessionId === this.activeSessionId && this.canConfigure()) this.runtime.setReasoningEffort(sessionId, value); },
      })) },
    ], this.t(this.getSettings(), "editing.chooseModelEffort"));
  }

  async configureSession(patch) {
    if (!this.canConfigure()) return null;
    return this.runSessionAction(async () => {
      const sessionId = this.activeSessionId;
      const result = await this.runtime.configure(sessionId, patch);
      if (result.status !== "committed") {
        const key = { HISTORY_INCOMPATIBLE: "editing.incompatible", HISTORY_HAS_IMAGES: "editing.hasImages" }[result.error?.code];
        this.ui.notice(key ? await this.refusedSwitchNotice(sessionId, key, result.error.turnId)
          : this.t(this.getSettings(), "sidebar.actionFailed"));
      }
      this.refreshTokenFacts();
      return result;
    });
  }

  // The sidebar shows no turn numbers, so name the refused question by its
  // place among the visible questions and how it begins.
  async refusedSwitchNotice(sessionId, key, turnId) {
    if (!turnId) return this.t(this.getSettings(), key);
    const records = replayRecords(await this.sessionStore.readLog(sessionId));
    const questions = conversationFromRecords(records).filter(entry => entry.role === "user");
    const index = questions.findIndex(entry => entry.messageKey === messageKey(turnId, "user"));
    if (index < 0) return this.t(this.getSettings(), key);
    const text = [...questions[index].text.replace(/\s+/g, " ")];
    const excerpt = text.length > 30 ? `${text.slice(0, 30).join("").trimEnd()}…` : text.join("");
    return this.t(this.getSettings(), `${key}${excerpt ? "Question" : "Untitled"}`,
      { number: index + 1, excerpt });
  }

  hasUnsentDraft(commandDraft = null) {
    const draft = this.captureDraft();
    if (draft.composer === commandDraft) draft.composer = "";
    const tracker = this.currentTracker();
    return hasPendingDraft(draft, tracker?.trackedFiles?.() ?? [], tracker?.attachedPdfs?.() ?? []);
  }

  canWithdraw(commandDraft) {
    const turn = this.runtime?.snapshot?.(this.activeSessionId)?.editableTurn;
    return this.canConfigure() && recoverableDraft(turn?.payload?.editDraft) && !this.hasUnsentDraft(commandDraft) &&
      ![...openViews].some(view => view !== this && view.activeSessionId === this.activeSessionId && view.getSettings === this.getSettings && view.hasUnsentDraft());
  }

  async withdrawLastTurn(commandDraft) {
    if (!this.canWithdraw(commandDraft)) {
      this.ui.notice(this.t(this.getSettings(), "editing.withdrawUnavailable"));
      return null;
    }
    const sessionId = this.activeSessionId;
    const owners = [...openViews].filter(view => view.activeSessionId === sessionId && view.getSettings === this.getSettings);
    for (const view of owners) { view.editingDraftLocked = true; view.composer?.setReadOnly?.(true); }
    let committed = false;
    try { return await this.runSessionAction(async () => {
      const result = await this.runtime.withdraw(sessionId, { hasDraft: this.hasUnsentDraft(commandDraft) });
      if (result.status !== "committed") { this.ui.notice(this.t(this.getSettings(), "sidebar.actionFailed")); return result; }
      committed = true;
      this.drafts.set(sessionId, { ...result.draft, restoreHandled: true });
      this.restoreDraft();
      await this.activateSession(sessionId);
      this.restoreDraft();
      this.composer?.focus?.();
      return result;
    }); } finally {
      for (const view of owners) {
        if (committed && view !== this && view.mounted && view.activeSessionId === sessionId) {
          view.restoreDraft();
          await view.activateSession(sessionId);
          view.renderHeader(); view.renderConversation(); view.renderSendButton();
        }
        view.editingDraftLocked = false;
        if (view.mounted) {
          view.composer?.setReadOnly?.(view.composerLocked);
          // The restored draft rendered while locked; its transfer remove
          // buttons were disabled then.
          view.renderPending();
          view.renderSendButton();
        }
      }
    }
  }

  saveDraft() {
    this.drafts.set(this.activeSessionId, { ...this.drafts.get(this.activeSessionId), ...this.captureDraft() });
  }

  captureDraft() {
    return { composer: this.composer?.getDraft?.() ?? this.composer?.text ?? "", pending: this.pending, images: this.pendingImagePaths() };
  }

  restoreDraft() {
    const draft = this.drafts.get(this.activeSessionId);
    this.pending = restorePdfDraft(draft?.pending ?? createPendingContext());
    this.expanded = false;
    if (this.composer?.setDraft) this.composer.setDraft(draft?.composer ?? "");
    else this.composer?.clear?.();
  }

  syncPendingExplorations() {
    this.pending = { ...this.pending, explorations: this.drafts.get(this.activeSessionId)?.pending?.explorations ?? [] };
    if (this.roots.pending) this.renderPending();
  }

  // An exploration moved into `sessionId` through the shared session queue,
  // which every view saw as busy.
  afterExplorationTransfer(sessionId) {
    if (sessionId === this.activeSessionId) this.syncPendingExplorations();
    if (!this.mounted) return;
    this.renderHeader();
    this.renderSendButton();
  }

  refreshPendingFiles() {
    const files = this.currentTracker()?.trackedFiles?.() ?? [];
    for (const file of files) if (file.status !== "staged") this.pending = addFile(this.pending, file.path);
    if (this.roots.pending) this.renderPending();
  }
}

// A PDF of a session was renamed, and its tracker knows. Drafts and questions
// not yet sent or to be retried move to the new path now; nothing looks it up
// later, so a new file at the old path is its own.
function followPdfRename({ drafts, views, trackerFor }, from, to) {
  const attached = id => trackerFor(id)?.attachedPdfs?.().some(pdf => pdf.path === to) === true;
  const submissions = new Set();
  const moved = new Map();
  for (const [id, draft] of drafts) {
    if (!attached(id)) continue;
    drafts.set(id, { ...draft, pending: renamePdfDraft(draft.pending, from, to, moved) });
    submissions.add(draft.failedSubmission?.submission);
  }
  for (const view of views) {
    if (attached(view.activeSessionId)) {
      view.pending = renamePdfDraft(view.pending, from, to, moved);
      submissions.add(view.lastSubmission);
      for (const entry of view.messages) {
        submissions.add(entry.retry ?? entry.submission);
        for (const selection of entry.selections ?? []) {
          if (selection.page != null && selection.path === from) selection.path = to;
        }
      }
    }
    for (const [id, reservation] of view.sendReservations) {
      if (attached(id)) submissions.add(reservation?.stagedEntry?.submission);
    }
  }
  for (const submission of submissions) {
    if (!submission) continue;
    // In place: a send that is still reading holds these rows.
    for (const row of submission.pdfs ?? []) if (row.path === from) row.path = to;
    submission.pending = renamePdfDraft(submission.pending, from, to, moved);
    if (submission.additions) submission.additions = renamePdfSelections(submission.additions, from, to);
  }
}

// Obsidian calls getViewType() during super(leaf). Keep host-facing metadata
// in the class closure, where it exists before any instance/controller fields.
function createQuickAskViewClass(ItemView, { viewType = QUICK_ASK_VIEW_TYPE, getDisplayText = () => "Quick Ask", Scope = null } = {}) {
  // Quick Ask runs in one panel. Panels share the session list and drafts,
  // and two panels on one session would overwrite each other's sends, drafts
  // and loads, so a second panel (a split of the tab, say) closes and the
  // open one comes forward.
  const panels = new Set();
  return class QuickAskItemView extends ItemView {
    constructor(leaf, options) {
      super(leaf);
      this.contentEl.addClass("scholar-quick-ask-view");
      this.controller = new QuickAskView(leaf, { ...options, viewType });
      this.controller.contentEl = this.contentEl;
      if (Scope) {
        // Like the find command of a note, and only while this view is active.
        this.scope = this.controller.scope = new Scope(this.app.scope);
        this.scope.register(["Mod"], "f", () => {
          if (!this.opened || !this.controller.mounted) return undefined;
          this.controller.openSearch();
          return false;
        });
      }
    }
    getViewType() { return viewType; }
    getDisplayText() { return getDisplayText(); }
    getIcon() { return "message-circle-question"; }
    async onOpen() {
      panels.add(this);
      const openPanel = () => [...panels].find(panel => panel !== this && panel.opened);
      if (openPanel()) {
        // Decide a moment later, in case the open panel is on its way out.
        await new Promise(resolve => this.contentEl.ownerDocument.defaultView.setTimeout(resolve, 0));
        const kept = openPanel();
        if (kept && panels.has(this)) {
          const { environment, t, getSettings } = this.controller;
          environment.ui.notice(t(getSettings(), "sidebar.singlePanel"));
          void this.app.workspace.revealLeaf(kept.leaf);
          this.leaf.detach();
          return;
        }
      }
      if (!panels.has(this)) return;
      this.opened = true;
      await this.controller.onOpen();
    }
    async onClose() {
      panels.delete(this);
      if (!this.opened) return;
      this.opened = false;
      await this.controller.onClose();
    }
  };
}

// The view's own translation helper reads the whole settings object.
function settings0(view) {
  return view.getSettings();
}

module.exports = { QuickAskView, followPdfRename, createQuickAskViewClass, QUICK_ASK_VIEW_TYPE, openViews, conversationFromRecords, questionFromInput };
