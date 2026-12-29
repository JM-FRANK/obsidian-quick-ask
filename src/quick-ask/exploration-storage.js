const { createExplorationLog, viewOf } = require("./exploration-log");
const { createExplorationIndex } = require("./exploration-index");
const { createSelectionStore } = require("./selection-state");

// One per plugin, including popouts. Only the log orders body writes and
// retains failed operations. The index serializes its own metadata changes.
function createExplorationStorage({ pluginData, scheduler, notice, budget, log = createExplorationLog({ pluginData }) }) {
  const warnings = new Map();
  const store = createSelectionStore({ read, verify, budget, hasPending: log.hasPending });
  let ready, changed;
  const listeners = new Set();
  let scheduled = false;

  function notify() {
    if (!listeners.size || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const { listener } of listeners) listener();
    });
  }

  function written(card) {
    if (store.get(card.id) !== card) return;
    card.lastUsed = scheduler.now();
    notify();
  }

  const index = createExplorationIndex(log, pluginData.dataAdapter, {
    discovered(cards) {
      if (!ready) return;
      for (const card of cards) if (!store.get(card.id) && !log.isDeleted(card.id)) store.add(card);
      changed?.();
    },
    deletion(ok) {
      if (ok) warnings.delete("delete");
      else failed("delete", "explore.deleteFailed");
    },
  });

  function failed(id, key = "explore.saveFailed") {
    if (warnings.get(id) !== key) notice(key);
    warnings.set(id, key);
  }

  async function verify(card) {
    try {
      await log.verify(card.id);
      warnings.delete(card.id);
      return true;
    } catch {
      if (store.get(card.id) === card) failed(card.id);
      return false;
    }
  }

  async function read(id) {
    if (log.hasPending(id)) {
      try {
        await log.flush(id);
        const card = store.get(id);
        if (card) written(card);
      } catch {
        failed(id);
        return null;
      }
    }
    try {
      const result = await log.read(id);
      if (result.snapshot) {
        warnings.delete(id);
        return { ...result.snapshot, readOnly: result.readOnly };
      }
    } catch { /* Keep the card available for the next click. */ }
    if (store.get(id)) failed(id, "explore.openFailed");
    return null;
  }

  function start(refresh) {
    if (refresh) changed = refresh;
    ready ??= index.ensure();
    return ready;
  }

  function write(card, operation) {
    const { id } = card;
    const committed = operation.then(() => {
      warnings.delete(id);
      written(card);
      store.trim();
      return true;
    }, () => {
      if (store.get(id) === card) failed(id);
      return false;
    });
    // Reserve the metadata update before a delete or disable can overtake
    // it. An ordinary view or answer can also commit a previously failed ask.
    void index.put(card, committed);
    return committed;
  }

  // Bind to one mounted body. The first ask waits for the frozen source.
  // Subsequent asks enter the log immediately, in node allocation order.
  function connect(card, saved, snapshot) {
    if (card.fixture || saved?.readOnly) return null;
    const { id } = card;
    let created = Boolean(saved);
    let lastView = saved && JSON.stringify(viewOf(saved));
    let timer = null;

    function cancel() {
      if (timer !== null) scheduler.cancelDelay(timer);
      timer = null;
    }

    function saveView() {
      cancel();
      if (!created) return;
      const view = snapshot();
      const encoded = JSON.stringify(viewOf(view));
      if (encoded !== lastView) {
        lastView = encoded;
        return write(card, log.saveView(id, view));
      } else if (warnings.has(id) && log.hasPending(id)) return write(card, log.flush(id));
    }

    return {
      get viewPending() { return timer !== null; },
      changed() {
        if (timer === null) timer = scheduler.delay(300, saveView);
      },
      saveView, cancel,
      ask(turn, request) {
        if (created) write(card, log.ask(id, turn.turnId, turn, request));
        else {
          created = true;
          write(card, log.create(id, turn.turnId, turn, request, card.path));
        }
        saveView();
      },
      finish(turn, usage) { write(card, log.finish(id, turn.turnId, turn, usage)); },
      suggestions(turn, usage) { write(card, log.suggestions(id, turn.turnId, turn.suggestions, usage)); },
      rename(path) { if (created) write(card, log.rename(id, path)); },
    };
  }

  function discard(cards) {
    const ids = [];
    for (const card of cards) {
      card.body?.entry?.popup.close();
      store.delete(card.id);
      warnings.delete(card.id);
      if (!card.fixture) ids.push(card.id);
    }
    changed?.();
    return index.delete(ids);
  }

  return {
    store, start, connect, discard, notify,
    subscribe(doc, listener) {
      const subscription = { doc, listener };
      listeners.add(subscription);
      return () => listeners.delete(subscription);
    },
    release(doc) {
      for (const item of listeners) if (item.doc === doc) listeners.delete(item);
      store.release(doc);
    },
    async countForSession(sessionId) {
      if (!await index.ensure()) return null;
      return store.group({ sessionId }).length;
    },
    rename(oldPath, path) {
      const cards = store.group({ path: oldPath });
      for (const card of cards) {
        store.rename(card, path);
        const entry = card.body?.entry;
        if (entry) {
          entry.source.path = path;
          entry.popup.rename(path);
        } else if (!card.fixture) write(card, log.rename(card.id, path));
      }
      return cards.length > 0;
    },
    async forgetSession(sessionId) {
      const known = store.group({ sessionId });
      const removing = known.length ? discard(known) : null;
      if (ready) await index.ensure();
      else await start();
      const discovered = store.group({ sessionId });
      if (discovered.length) await discard(discovered);
      await removing;
    },
    async clear() {
      const ids = [];
      for (const card of store.all()) {
        card.body?.entry?.popup.close();
        if (!card.fixture) ids.push(card.id);
      }
      store.clear();
      warnings.clear();
      if (ready) ready = Promise.resolve();
      changed?.();
      return index.clear(ids);
    },
    stop() {
      ready = changed = null;
      listeners.clear();
      store.clear();
      warnings.clear();
      void index.release();
    },
  };
}

module.exports = { createExplorationStorage };
