const { estimateText } = require("./tokens");
const { createProfileManager, normalizeProfiles, activeProfile, profileName } = require("./profiles");
const { REASONING_LEVELS } = require("./reasoning");
const { createQuickAskEnvironment } = require("./environment");
const { normalizeQuickAskSettings } = require("./settings");
const { QuickAskSessionStore, parseLog, replayRecords, portableLog, isSupportedSession, isWritableSession, hasUnknownSchema } = require("./sessions");
const { protocolFor } = require("./protocol");
const { sourceConfig } = require("./session-format");
const { Plugin, ItemView, Scope, SuggestModal } = require("obsidian");
const { QUICK_ASK_VIEW_TYPE, quickAskViewType, quickAskCommandId } = require("./view-type");
const { createConversation } = require("./conversation");
const { createContextTracker } = require("./tracking");
const { createPreservedCopy, buildExport, parseExport, planImport, clearQuickAskData } = require("./portability");
const { requestResponseDeletion, requestResponseRetrieval } = require("./compaction");
const { createQuickAskDragExtension, createCaptureHolder } = require("./drag-source");
const { createExplorationStorage } = require("./exploration-storage");
const { registerSelectionExploration } = require("./selection-entry");
const { addExploration, createPendingContext, derivePendingView, removeExplorations } = require("./pending-context");
const { newExplorationSessionConfig, explorationSessionPlan, adoptionFallback, prepareExploration } = require("./selection-transfer");
const { imageMime } = require("./images");
const { t } = require("./i18n");
const { createSessionActionQueue, moveUnsentDraft } = require("./session-navigation");
const { createProviderManager } = require('./model-discovery');

// The one Quick Ask integration entry point. Scholar Workbench calls it with
// the host plugin, and it registers the view, commands, composer dependencies,
// and editor drag extension only while Quick Ask is available: desktop, with
// the enable setting on. Enabling the UI never sends note content.
//
// Registration and disposal are integration concerns, not environment
// capabilities, so the host's register* helpers are used here and nowhere else.

// The host passes its whole settings object, whose Quick Ask block holds the
// enable flag.
function shouldRegisterQuickAsk({ isDesktop, settings }) {
  return isDesktop === true && normalizeQuickAskSettings(settings?.quickAsk).enable === true;
}

// Compact human-readable storage size for the settings page.
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Remote IDs are local to their issuing connection. Include withdrawn turns
// for deletion, but never trust the preview of an unsupported log.
function storedResponses(log) {
  const trusted = isWritableSession(log);
  const turns = new Map(), responses = [];
  let current = log.header?.config, skipped = 0;
  for (const { kind, payload } of log.records ?? []) {
    if (trusted && kind === "session/configured") current = payload.config;
    if (trusted && kind === "turn/started") turns.set(payload.turnId, payload.config ?? current);
    if (kind !== "turn/response-created" || payload?.stored === false || typeof payload?.responseId !== "string" || !payload.responseId) continue;
    if (!trusted) { skipped++; continue; }
    // The oldest logs can contain a response before any turn or edit.
    const producer = !turns.size && current === log.header.config ? current : turns.get(payload.turnId);
    if (!producer) { skipped++; continue; }
    const config = sourceConfig(log.header, producer);
    if (!protocolFor(config).storedResponses) continue;
    if (!config.baseUrl) { skipped++; continue; }
    responses.push({ config, responseId: payload.responseId, turnId: payload.turnId });
  }
  return { responses, skipped };
}

function createQuickAsk({ plugin, getSettings, loadEditorModules, observeWindowDocuments, moduleVersions = {}, composerFactory = null }) {
  const settings = () => getSettings() ?? {};
  const viewType = quickAskViewType(plugin.manifest?.id);
  let storageSummary = { text: "" };
  const environment = createQuickAskEnvironment(plugin, {
    getLanguage: () => settings().language ?? "en",
    viewType,
    canNetwork: () => registered && shouldRegisterQuickAsk({ isDesktop: environment.workspace.isDesktop(), settings: settings() }),
  });
  let displayedProfile = JSON.stringify(activeProfile(settings().quickAsk));
  const profiles = createProfileManager({
    getSettings: settings,
    write: patch => plugin.settings.update({ quickAsk: patch }, { propagate: true }),
    changed: () => {
      const selected = JSON.stringify(activeProfile(settings().quickAsk));
      if (selected === displayedProfile) return;
      displayedProfile = selected;
      const { openViews } = require('./view');
      for (const view of openViews) if (view.getSettings === settings) view.renderHeader();
    },
    notice: key => environment.ui.notice(t(settings(), key)),
  });
  plugin.register(() => profiles.dispose());
  const providers = createProviderManager({ getSettings: settings,
    write: async patch => {
      await plugin.settings.update({ quickAsk: patch }, { propagate: true });
      const { openViews } = require('./view');
      for (const view of openViews) {
        if (view.getSettings !== settings) continue;
        const previous = view.capacityTokens;
        view.refreshTokenFacts();
        if (previous !== view.capacityTokens || patch.providerAction.type === 'reasoning-visibility') view.renderSendButton();
        if (view.mounted) view.refreshImageSupport();
      }
    },
    network: environment.network, secrets: environment.secrets, scheduler: environment.scheduler,
    notice: key => environment.ui.notice(t(settings(), key)),
  });
  plugin.register(() => providers.dispose());
  // The preserved copy mirrors affected files after each durable local commit;
  // a failure is reported in settings and never rolls back the live session.
  const preservedCopy = createPreservedCopy({
    pluginData: environment.pluginData,
    vault: environment.vault,
    getSettings: () => settings().quickAsk ?? settings(),
  });
  const sessionStore = new QuickAskSessionStore({
    pluginData: environment.pluginData,
    scheduler: environment.scheduler,
    onError: (error) => console.error("Scholar Workbench: Quick Ask session write failed", error),
    onCommitted: async (sessionId, store, { indexChanged = true } = {}) => {
      if (indexChanged) explorationStorage.notify();
      if (!preservedCopy.isEnabled()) return;
      const parsed = await sessionStore.readLog(sessionId);
      if (!parsed?.header) return;
      const index = indexChanged ? await sessionStore.loadIndex() : undefined;
      await preservedCopy.syncSession({ id: sessionId, header: parsed.header, records: parsed.records, index });
    },
  });
  // One capture holder shared by the registered editor extensions and the
  // sidebar's drop targets.
  const captureHolder = createCaptureHolder();
  // The exploration whose export icon is being dragged, so the sidebar can
  // move it into a session when it is dropped on the conversation.
  const explorationDrag = createCaptureHolder();
  // The conversation runtime and the Context tracker per session; the tracker
  // owns what is actually tracked, the view only renders it.
  const trackers = new Map();
  const drafts = new Map();
  const sessionActions = createSessionActionQueue();

  function cleanupImages(deleted, deletedDraft) {
    const views = () => [...require("./view").openViews].filter(view => view.getSettings === settings);
    return require("./image-cleanup").cleanupImages({
      store: sessionStore, deleted, deletedDraft, drafts,
      busy: () => conversation.runningTurns() > 0 || views().some(view => view.imageImports || view.sendReservations?.size || view.pdfAttachments?.reading()),
      // Prepared PDF pages count as draft images, whichever session is shown.
      openDrafts: () => views().flatMap(view => [{ images: view.pdfAttachments?.heldImages() ?? [] },
        ...(deleted && view.activeSessionId === deleted.header.sessionId
          ? [] : [view.captureDraft(), ...view.messages.filter(entry => entry.retry).map(entry => entry.retry)])]),
    });
  }

  function openSessionId() {
    return plugin.app.workspace.getLeavesOfType(viewType).length ? sessionStore.index?.activeSessionId ?? null : null;
  }

  async function transferExploration(transfer, note, sessionId = null, selection) {
    let reason = null;
    try {
      let target = null;
      try { target = await sessionActions.run(async () => {
        if (!registered) return null;
        if (sessionId) {
          const index = await sessionStore.loadIndex();
          if (index.activeSessionId !== sessionId || !index.sessions.some(session => session.id === sessionId)) return null;
          const parsed = await sessionStore.readLog(sessionId);
          if (!isSupportedSession(parsed) || parsed.unknownFeatures.length) return null;
          // Validate and project once, including legacy questions without a turn start.
          let records;
          try { records = replayRecords(parsed); } catch { return null; }
          const plan = explorationSessionPlan({ records }, selection, settings().quickAsk);
          if (plan.adopt) {
            const outcome = adoptionFallback(await conversation.configure(sessionId, plan.patch, { sameProtocol: true }));
            if (outcome === "failed") return null;
            if (outcome === "new-session") sessionId = null;
            else if (outcome === "adopted") conversation.setReasoningEffort(sessionId, plan.patch.reasoningEffort);
          }
        }
        if (!sessionId) {
          const activeId = openSessionId();
          const active = activeId ? await sessionStore.readLog(activeId) : null;
          const current = isSupportedSession(active)
            ? active.records.findLast(record => record.kind === "session/configured")?.payload.config ?? active.header.config
            : null;
          const config = newExplorationSessionConfig(settings().quickAsk, current, selection);
          ({ id: sessionId } = await sessionStore.createSession({ config }));
        }
        const prepared = prepareExploration(transfer, note);
        const draft = drafts.get(sessionId) ?? { composer: "", pending: createPendingContext() };
        drafts.set(sessionId, { ...draft, pending: addExploration(draft.pending, prepared) });
        return sessionId;
      }); } finally {
        // The queue was busy while the session changed, so every view drew
        // its controls disabled; redraw them now that it is free.
        const { openViews } = require("./view");
        for (const view of openViews) if (view.getSettings === settings) view.afterExplorationTransfer(target);
      }
      if (target) {
        const leaf = await environment.workspace.revealRightView(viewType);
        const view = leaf?.view?.controller;
        if (view) {
          if (view.activeSessionId !== target && sessionStore.index?.activeSessionId === target) {
            view.sessions = await sessionStore.listSessions();
            await view.selectSession(target);
          }
          return;
        }
      }
    } catch (error) {
      // A failed transfer leaves the exploration open; say why it failed.
      reason = error instanceof Error ? error.message : String(error);
    }
    environment.ui.notice(reason
      ? t(settings(), "explore.transfer.failedReason", { error: reason })
      : t(settings(), "explore.transfer.failed"));
  }

  function trackerFor(sessionId) {
    let tracker = trackers.get(sessionId);
    if (!tracker) {
      tracker = createContextTracker({
        vault: environment.vault,
        scheduler: environment.scheduler,
        // Durable tracking facts are appended to the owning session's log as
        // they happen; accepted content is appended when the turn is accepted.
        onEvent: ({ kind, ...payload }) => void sessionStore.append(sessionId, kind, payload).catch(() => {}),
      });
      trackers.set(sessionId, tracker);
    }
    return tracker;
  }

  // Public Vault events only mark an explicitly tracked file as changed. The
  // callback performs no network work and no Vault search.
  function registerVaultTracking(owner) {
    const on = (name, listener) => owner.registerEvent(plugin.app.vault.on(name, listener));
    // Sent images in open conversations follow their files.
    const refreshImages = (file, oldPath) => {
      if (!imageMime(file?.path) && !imageMime(oldPath)) return;
      const { openViews } = require("./view");
      for (const view of openViews) if (view.getSettings === settings) view.refreshImages({ path: file?.path, oldPath, size: file?.stat?.size });
    };
    for (const name of ["create", "modify", "rename", "delete"]) on(name, refreshImages);
    // A pending PDF row follows its file, or turns red, as soon as that happens.
    const repaintPdfRows = (...paths) => {
      if (!paths.some(path => /\.pdf$/i.test(path))) return;
      const { openViews } = require("./view");
      for (const view of openViews) if (view.getSettings === settings && view.mounted) view.renderPending();
    };
    on("modify", (file) => {
      const path = file?.path;
      if (typeof path !== "string") return;
      for (const tracker of trackers.values()) tracker.modifiedFile(path);
    });
    on("rename", (file, oldPath) => {
      const path = file?.path;
      if (typeof path !== "string" || typeof oldPath !== "string") return;
      for (const tracker of trackers.values()) tracker.renamedFile(oldPath, path);
      if (/\.pdf$/i.test(path)) {
        const { openViews, followPdfRename } = require("./view");
        followPdfRename({ drafts, views: [...openViews].filter(view => view.getSettings === settings),
          trackerFor: id => trackers.get(id) }, oldPath, path);
      }
      repaintPdfRows(path, oldPath);
    });
    on("delete", (file) => {
      const path = file?.path;
      if (typeof path !== "string") return;
      for (const tracker of trackers.values()) tracker.deletedFile(path);
      repaintPdfRows(path);
    });
  }
  const conversation = createConversation({
    sessionStore,
    // Every open sidebar that shows the owning session receives its
    // projections; background turns keep updating their own session only.
    onSessionChange: (sessionId, projection) => {
      const draft = drafts.get(sessionId);
      if (projection.kind === "accepted" && projection.explorations?.length && draft?.pending) {
        drafts.set(sessionId, { ...draft, pending: removeExplorations(draft.pending, projection.explorations) });
      }
      const { openViews } = require("./view");
      for (const view of openViews) if (view.getSettings === settings) view.applySessionProjection(sessionId, projection);
    },
    trackerFor,
    environment,
    getSettings: settings,
    isEnabled: () => registered && shouldRegisterQuickAsk({ isDesktop: environment.workspace.isDesktop(), settings: settings() }),
    // Whether a complete file still fits the configured window. This is what
    // makes the context-space error reachable instead of always reading.
    getContextBudget: (path, sessionId, capacity, resultTokens) => {
      if (!sessionId) return true;
      const snapshot = conversation.snapshot(sessionId);
      if (!Number.isInteger(capacity) || capacity <= 0) return true;
      const tracked = trackerFor(sessionId).trackedFiles().find((file) => file.path === path);
      const estimate = resultTokens ?? (tracked?.observedRawText ? estimateText(tracked.observedRawText) : 0);
      const used = snapshot?.occupancy?.tokens ?? 0;
      return used + estimate + 16384 <= capacity;
    },
  });
  let dragExtension = null;
  let registrations = null;
  const explorationStorage = createExplorationStorage({ ...environment,
    notice: key => environment.ui.notice(t(settings(), key)) });
  let selectionExploration = null;

  let registered = false;
  let registeredCreator = null;
  // The composer factory is resolved when the sidebar opens, so the host (or a
  // test) can supply one after construction.
  let activeComposerFactory = composerFactory;

  function register() {
    if (registered) return;
    // The view module loads only while registering on desktop.
    const { createQuickAskViewClass } = require("./view");
    const View = createQuickAskViewClass(ItemView, { viewType, Scope, getDisplayText: () => t(settings(), "view.displayName") });
    registeredCreator = (leaf) => new View(leaf, {
      environment,
      viewType,
      sessionStore,
      getSettings: settings,
      conversation,
      trackerFor: (sessionId) => trackerFor(sessionId),
      drafts,
      sessionActions,
      captureHolder,
      explorationDrag,
      retrieveResponse: (sessionId, responseId, turnId) => integration.retrieveResponse(sessionId, responseId, turnId),
      deleteSessionData: (sessionId) => integration.deleteSession(sessionId),
      countExplorations: (sessionId) => explorationStorage.countForSession(sessionId),
      onSessionShown: () => selectionExploration?.sessionsChanged(),
      getConfig: (sessionId) => conversation.snapshot(sessionId)?.config
        ?? conversation.stateFor?.(sessionId)?.config
        ?? settings().quickAsk
        ?? {},
      t,
      // Load the bundled owned editor lazily when its view actually opens.
      createComposer: ((options) => {
        const factory = activeComposerFactory;
        if (factory) return factory(options);
        const { createComposerEditor } = require("./composer-view");
        return createComposerEditor(options);
      }),
    });
    // A stock Obsidian Plugin component owns these public register* cleanups.
    // It shares the release's identity; it is never installed or enabled as a
    // second plugin. Removing the child unloads exactly this feature's hooks.
    registrations = plugin.addChild(new Plugin(plugin.app, plugin.manifest));
    registrations.registerView(viewType, registeredCreator);
    registrations.registerHoverLinkSource(viewType, { display: `${plugin.manifest?.name ?? "Scholar Workbench"}: Quick Ask`, defaultMod: true });
    const editorModules = loadEditorModules ? loadEditorModules() : moduleVersions;
    dragExtension = createQuickAskDragExtension({
      ...editorModules, captureHolder, isPdfTarget: environment.pdfSelections.isPdfTarget,
      isEnabled: () => registered,
    });
    registrations.registerEditorExtension(dragExtension.extension);
    environment.pdfSelections.register(registrations, observeWindowDocuments, captureHolder);
    selectionExploration = registerSelectionExploration(registrations, { environment, settings, storage: explorationStorage, ...editorModules,
      observeWindowDocuments, isEnabled: () => registered, transferExploration, explorationDrag,
      // Sidebar messages are a second exploration source. The
      // exploration reads the log once and freezes its material.
      sidebar: {
        viewType,
        sessions: () => sessionStore.index?.sessions ?? [],
        exists: sessionId => sessionStore.index?.sessions?.some(session => session.id === sessionId) === true,
        async open(sessionId) {
          const leaf = await environment.workspace.revealRightView(viewType);
          await leaf?.view?.controller?.selectSession(sessionId);
        },
        describe: (sessionId) => ({
          readRecords: async () => {
            const parsed = await sessionStore.readLog(sessionId);
            if (!isSupportedSession(parsed) || parsed.unknownFeatures?.length || !Array.isArray(parsed.records)) throw new Error(`Quick Ask session ${sessionId} could not be read`);
            return replayRecords(parsed);
          },
          // Never the global settings: until the session's own configuration
          // is loaded, the exploration waits rather than use another model.
          connection: conversation.snapshot(sessionId)?.config ?? conversation.stateFor?.(sessionId)?.config ?? null,
          reasoningEffort: conversation.reasoningEffort?.(sessionId) ?? null,
          title: sessionStore.index?.sessions?.find((session) => session.id === sessionId)?.title || t(settings(), "sidebar.untitled"),
        }),
      } });
    registerVaultTracking(registrations);
    registrations.addRibbonIcon("message-circle-question", t(settings(), "command.openSidebar"), () => {
      if (registered && shouldRegisterQuickAsk({ isDesktop: environment.workspace.isDesktop(), settings: settings() })) {
        environment.workspace.openView(viewType);
      }
    }).addClass("scholar-quick-ask-ribbon");
    registrations.addCommand({
      id: quickAskCommandId(plugin.manifest?.id),
      name: t(settings(), plugin.manifest?.id === "quick-ask" ? "command.openStandaloneSidebar" : "command.openSidebar"),
      // Check the current setting even if an already-open palette retains
      // the previous command object during deactivation.
      checkCallback: (checking) => {
        const available = shouldRegisterQuickAsk({
          isDesktop: environment.workspace.isDesktop(),
          settings: settings(),
        });
        if (available && !checking) environment.workspace.openView(viewType);
        return available;
      },
    });
    let effortPicker = null;
    registrations.register(() => effortPicker?.close());
    registrations.addCommand({
      id: "set-reasoning-effort",
      name: t(settings(), "command.reasoningEffort"),
      checkCallback: checking => {
        const sessionId = sessionStore.index?.activeSessionId;
        if (!registered || !sessionId || !conversation.canEdit(sessionId)) return false;
        if (!checking) {
          class EffortPicker extends SuggestModal {
            getSuggestions(query) { return conversation.availableReasoningEfforts(sessionId).filter(value => REASONING_LEVELS[value].toLowerCase().includes(query.toLowerCase())); }
            renderSuggestion(value, element) { element.setText(`${REASONING_LEVELS[value]}${conversation.reasoningEffort(sessionId) === value ? " ✓" : ""}`); }
            onChooseSuggestion(value) { if (registered && sessionStore.index?.sessions.some(session => session.id === sessionId)) conversation.setReasoningEffort(sessionId, value); }
          }
          effortPicker?.close();
          const picker = effortPicker = new EffortPicker(plugin.app);
          picker.setPlaceholder(t(settings(), "reasoning.effort"));
          picker.open();
        }
        return true;
      },
    });
    let profilePicker = null;
    registrations.register(() => profilePicker?.close());
    registrations.addCommand({
      id: 'switch-system-profile', name: t(settings(), 'command.switchProfile'),
      checkCallback: checking => {
        const sessionId = sessionStore.index?.activeSessionId;
        if (!registered || (sessionId && !conversation.canEdit(sessionId))) return false;
        if (!checking) {
          class ProfilePicker extends SuggestModal {
            getSuggestions(query) { return normalizeProfiles(settings().quickAsk).systemProfiles.filter(profile => profileName(profile, settings()).toLocaleLowerCase().includes(query.toLocaleLowerCase())); }
            renderSuggestion(profile, element) {
              const config = sessionId ? conversation.snapshot(sessionId)?.config : null;
              const selected = config ? config.systemProfileId === profile.id && config.systemPrompt === profile.prompt : activeProfile(settings().quickAsk).id === profile.id;
              element.setText(`${profileName(profile, settings())}${selected ? ' ✓' : ''}`);
            }
            onChooseSuggestion(profile) {
              if (!registered) return;
              if (sessionId) void conversation.configure(sessionId, { systemProfileId: profile.id,
                systemProfileName: profileName(profile, settings()), systemPrompt: profile.prompt }).then(result => {
                  if (result.status !== 'committed') environment.ui.notice(t(settings(), 'sidebar.actionFailed'));
                });
              else void profiles.run({ type: 'select', id: profile.id });
            }
          }
          profilePicker?.close();
          profilePicker = new ProfilePicker(plugin.app);
          profilePicker.setPlaceholder(t(settings(), 'editing.chooseRole'));
          profilePicker.open();
        }
        return true;
      },
    });
    registered = true;
  }

  // The enable setting applies immediately, without a plugin reload. Turning it
  // off leaves no registered command or editor extension and performs no
  // network work.
  function sync() {
    if (shouldRegisterQuickAsk({ isDesktop: environment.workspace.isDesktop(), settings: settings() })) {
      register();
      selectionExploration?.refresh();
    } else if (registered) {
      deactivate();
    }
    return registered;
  }

  // Removing the owned Obsidian component executes the public registration
  // cleanups; the session data remains untouched.
  function deactivate() {
    registered = false;
    captureHolder.clear();
    explorationDrag.clear();
    conversation.suspend();
    plugin.app.workspace.detachLeavesOfType(viewType);
    if (registrations) plugin.removeChild(registrations);
    registrations = null;
    explorationStorage.stop();
    selectionExploration = null;
    registeredCreator = null;
  }

  const integration = {
    profiles,
    providers,
    environment,
    sessionStore,
    conversation,
    trackerFor,
    captureHolder,
    get dragExtension() { return dragExtension; },
    sync,
    isRegistered: () => registered,
    shouldRegister: () => shouldRegisterQuickAsk({
      isDesktop: environment.workspace.isDesktop(),
      settings: settings(),
    }),
    derivePendingView,
    open: () => registered && environment.workspace.openView(viewType),
    createView: (leaf) => registeredCreator?.(leaf),
    setComposerFactory: (factory) => { activeComposerFactory = factory; },
    // The settings page calls this after the enable setting changes, so the
    // setting applies immediately without reloading the plugin.
    syncEnabled: sync,
    refreshToolConcurrency: () => conversation.refreshToolConcurrency(),
    refreshAppearance: () => {
      selectionExploration?.refresh();
      const { openViews } = require("./view");
      for (const view of openViews) view.applyAppearance();
    },
    // The preserved copy is an explicit status report, not a second sync path.
    secrets: () => environment.secrets.list(),
    // Settings shows the local session count and calculated storage use. The
    // tally is best-effort: an unreadable directory reports nothing rather than
    // failing the settings page.
    storageSummary: () => storageSummary,
    preservedCopy: () => preservedCopy.status(),
    // Export, import, and clear are explicit user actions from settings.
    exportData: async () => {
      const index = await sessionStore.loadIndex();
      const sessions = [];
      for (const session of index.sessions) {
        const parsed = await sessionStore.readLog(session.id);
        if (parsed?.header) sessions.push({ id: session.id, header: parsed.header, records: parsed.records ?? [] });
      }
      try {
        const exported = buildExport({ settings: normalizeQuickAskSettings(settings().quickAsk), index, sessions });
        return { status: "exported", text: JSON.stringify(exported) };
      } catch {
        environment.ui.notice(t(settings(), "settings.quickAsk.data.incompatible"));
        return { status: "invalid", reason: "invalid-session" };
      }
    },
    importData: async (text) => {
      const parsed = parseExport(text);
      if (!parsed.ok) return { status: "invalid", reason: parsed.reason };
      const index = await sessionStore.loadIndex();
      for (const source of parsed.export.sessions) {
        if (!source || !/^[A-Za-z0-9_-]+$/.test(source.id) || !source.header || !Array.isArray(source.records) || source.header.sessionId !== source.id) return { status: "invalid", reason: "invalid-session" };
        const replay = parseLog([source.header, ...source.records].map(line => JSON.stringify(line)).join("\n") + "\n");
        if (hasUnknownSchema(replay)) {
          environment.ui.notice(t(settings(), "sidebar.unknownSchema", { version: replay.version }));
          return { status: "invalid", reason: "unknown-schema" };
        }
        if (!isSupportedSession(replay)) return { status: "invalid", reason: "invalid-session" };
        try {
          const safe = portableLog(source.header, source.records);
          if (!replay.unknownFeatures.length) replayRecords(safe);
        } catch {
          environment.ui.notice(t(settings(), "settings.quickAsk.data.incompatible"));
          return { status: "invalid", reason: "invalid-session" };
        }
        source.title = replay.title;
      }
      const planned = planImport({
        localIds: index.sessions.map((session) => session.id),
        backupSessions: parsed.export.sessions.map((session) => ({ id: session.id, title: session.title })),
        suffix: t(settings(), "sidebar.importSuffix"),
      });
      let imported = 0;
      for (const plan of planned) {
        // The plan keeps the backup's original id so a colliding import can be
        // renamed while a missing one keeps its identity.
        const source = parsed.export.sessions.find((session) => session.id === plan.sourceId);
        if (!source) continue;
        await sessionStore.importSession({
          id: plan.id,
          header: source.header,
          records: source.records,
          title: plan.title,
        });
        imported += 1;
      }
      await sessionStore.loadIndex();
      return { status: "imported", imported };
    },
    deleteSession: async (sessionId) => {
      // Abort the session's active run before its local state disappears.
      await conversation.stop(sessionId);
      await conversation.waitForTurn(sessionId);
      const parsed = await sessionStore.readLog(sessionId);
      const { responses, skipped } = storedResponses(parsed);
      let remoteFailures = skipped;
      for (const { config, responseId } of responses) {
        const result = await requestResponseDeletion({
          network: environment.network,
          baseUrl: config.baseUrl,
          apiKey: environment.secrets.resolve(config.secretId),
          responseId,
        });
        if (!result.ok) remoteFailures += 1;
      }
      try { await sessionStore.delete(sessionId); }
      catch (error) {
        // The session file is removed before the derived index is written.
        if (!await environment.pluginData.dataAdapter.exists(sessionStore.adapterPathFor(sessionId))) {
          await explorationStorage.forgetSession(sessionId);
        }
        throw error;
      }
      await explorationStorage.forgetSession(sessionId);
      trackers.delete(sessionId);
      const deletedDraft = drafts.get(sessionId);
      drafts.delete(sessionId);
      conversation.forget(sessionId);
      await cleanupImages(parsed, deletedDraft);
      // A remote failure never blocks local deletion, but the user is told that
      // provider-retained data may remain.
      if (remoteFailures > 0) environment.ui.notice(t(settings(), "sidebar.remoteDeleteFailed"));
      return { status: "deleted", remoteFailures };
    },
    // Restart recovery retrieves a stored pending Response for its session.
    retrieveResponse: async (sessionId, responseId, turnId) => {
      const parsed = await sessionStore.readLog(sessionId);
      const matches = storedResponses(parsed).responses.filter(r => r.responseId === responseId && (turnId == null || turnId === r.turnId));
      if (matches.length !== 1) return null;
      const { config } = matches[0];
      return requestResponseRetrieval({
        network: environment.network,
        baseUrl: config.baseUrl,
        apiKey: environment.secrets.resolve(config.secretId),
        responseId,
      });
    },
    // The destructive clear asks the host's own confirmation first.
    confirmClear: () => environment.ui.confirm(t(settings(), "settings.quickAsk.data.clearConfirm")),
    clearData: async () => {
      const { openViews } = require("./view");
      const { sessionConfigSnapshot } = require("./settings");
      const views = () => [...openViews].filter(view => view.getSettings === settings && view.mounted);
      const open = views().length > 0;
      const failed = () => { environment.ui.notice(t(settings(), "sidebar.actionFailed")); };
      let fresh = null;
      const result = await sessionActions.run(async () => {
        const ids = (await sessionStore.listSessions()).map(session => session.id);
        const shown = (await sessionStore.loadIndex()).activeSessionId;
        // An open sidebar goes on in a new session with its unsent question,
        // even if it closes meanwhile.
        const goOn = async () => {
          fresh ??= await sessionStore.ensureSessionAfter(ids, sessionConfigSnapshot(settings().quickAsk));
          if (!views().some(view => view.activeSessionId === shown)) moveUnsentDraft(drafts, shown, fresh);
          for (const view of views()) view.continueIn(fresh);
        };
        for (const view of views()) await view.stopReadingPdfs();
        // Runs and trackers write to the logs, so they end before those are
        // removed. A run that failed has ended too.
        await Promise.all(ids.map(async id => {
          await conversation.stop(id);
          await conversation.waitForTurn(id).catch(() => {});
        }));
        // The new session comes first. Without one nothing is removed, so no
        // unsent question is ever left without a session.
        if (open || views().length) {
          try { await goOn(); }
          catch {
            await sessionStore.setActive(shown);
            failed();
            return null;
          }
        }
        for (const id of ids) trackers.delete(id);
        await sessionStore.drain();
        const cleared = await clearQuickAskData({
          pluginData: environment.pluginData,
          explorations: explorationStorage,
          sessionsDirectory: sessionStore.sessionsDirectory,
          indexPath: sessionStore.indexPath,
          keep: fresh,
        });
        for (const id of ids) conversation.forget(id);
        await sessionStore.forgetRemoved(cleared.removed);
        // A sidebar opened meanwhile may still show what was removed.
        if (fresh || views().length) await goOn().catch(failed);
        return cleared;
      });
      if (!result) return { status: "failed" };
      if (fresh) for (const view of views()) await view.sessionsCleared();
      await cleanupImages();
      await integration.refreshStorageSummary();
      return { status: "cleared", ...result };
    },
    // The clipboard is a ui capability, never read from a global.
    writeClipboard: (text) => environment.ui.writeClipboard(text),
    readClipboard: () => environment.ui.readClipboard(),
    refreshStorageSummary: async () => {
      try {
        const sessions = await sessionStore.listSessions();
        let bytes = 0;
        for (const session of sessions) {
          const parsed = await sessionStore.readLog(session.id);
          if (parsed?.header) bytes += JSON.stringify(parsed.header).length + (parsed.records?.length ?? 0) * 64;
        }
        storageSummary = { text: t(settings(), "settings.quickAsk.storage.value", {
          count: sessions.length, size: formatBytes(bytes),
        }) };
      } catch (error) {
        console.error("Scholar Workbench: Quick Ask storage summary failed", error);
        storageSummary = { text: "" };
      }
      return storageSummary;
    },
    registerView: register,
    dispose() {
      deactivate();
    },
  };
  plugin.register(() => integration.dispose());
  return integration;
}

module.exports = { createQuickAsk, shouldRegisterQuickAsk, QUICK_ASK_VIEW_TYPE, formatBytes };
