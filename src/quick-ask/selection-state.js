const CACHE_BYTES = 32 * 1024 * 1024;

// Native counting where the host provides it (Node's Buffer in Electron);
// the loop below matches it, counting a lone surrogate as U+FFFD (3 bytes).
const nativeByteLength = typeof globalThis.Buffer?.byteLength === "function"
  ? text => globalThis.Buffer.byteLength(text, "utf8") : null;

function utf8Length(text) {
  return nativeByteLength ? nativeByteLength(text) : countUtf8Bytes(text);
}

function countUtf8Bytes(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00 && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next < 0xe000) { bytes += 4; index++; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

// A per-tree meter. Strings are immutable, so a field whose value is the same
// string as last time keeps its cached size: repeated budget checks only count
// text that changed (a growing answer, a new turn), not the whole note again.
// The cache holds each measured string until the next check, so fields the
// reader edits between checks (drafts) are measured fresh and never cached;
// a cleared draft is then not kept alive by the meter.
const VOLATILE_FIELDS = new Set(["draft", "draftQuote"]);

function createByteMeter() {
  let previous = new Map();
  return function measure(value) {
    const next = new Map();
    const walk = (item, path, volatile) => {
      if (typeof item === "string") {
        if (volatile) return utf8Length(item);
        const hit = previous.get(path);
        const bytes = hit && hit.value === item ? hit.bytes : utf8Length(item);
        next.set(path, { value: item, bytes });
        return bytes;
      }
      if (!item || typeof item !== "object") return 0;
      let bytes = 0;
      for (const [key, child] of Object.entries(item)) {
        bytes += walk(child, `${path}/${key}`, volatile || VOLATILE_FIELDS.has(key));
      }
      return bytes;
    };
    const total = walk(value, "", false);
    previous = next;
    return total;
  };
}

// Window ownership and panel state survive eviction. Only resident bodies
// participate in the LRU, including snapshots left by closed windows.
function createSelectionStore({ budget = CACHE_BYTES, read, verify, hasPending } = {}) {
  const cards = new Map();
  const bySource = new Map();
  const byWindow = new Map();
  let trayOrder = 0;
  const resident = new Set();
  let checking = false, requested = false;
  const key = card => card.sessionId ? "session:" + card.sessionId : "note:" + card.path;

  function include(index, key, card) {
    const group = index.get(key) ?? new Set();
    group.add(card);
    index.set(key, group);
  }

  function exclude(index, key, card) {
    const group = index.get(key);
    group.delete(card);
    if (!group.size) index.delete(key);
  }

  function add(summary) {
    const card = { ...summary, trayOrder: 0, body: null, doc: null,
      minimized: true, away: false, pinned: false, autoPinned: false, unread: false, z: 0 };
    cards.set(card.id, card);
    include(bySource, key(card), card);
    return card;
  }

  function detach(card) {
    if (card.doc) exclude(byWindow, card.doc, card);
    Object.assign(card, { doc: null, minimized: true, away: false, pinned: false, autoPinned: false, unread: false, z: 0, beforePopup: null });
  }

  function remove(id) {
    const card = cards.get(id);
    if (!card) return;
    detach(card);
    resident.delete(card);
    card.body = null;
    cards.delete(id);
    exclude(bySource, key(card), card);
  }

  function touch(card) {
    resident.delete(card);
    resident.add(card);
  }

  function canUnload(card) {
    const { entry, snapshot } = card.body;
    return !card.fixture && !snapshot?.readOnly && !hasPending(card.id)
      && (!entry || (entry.persistence && !entry.shown && !entry.popup.busy()));
  }

  function trim() {
    if (!hasPending) return;
    requested = true;
    if (checking) return;
    checking = true;
    queueMicrotask(checkBudget);
  }

  async function checkBudget() {
    requested = false;
    try {
      let bytes = 0;
      for (const { body } of resident) {
        if (body.entry) body.bytes = body.entry.popup.bytes();
        bytes += body.bytes;
      }
      for (const card of resident) {
        if (bytes <= budget) break;
        if (!canUnload(card)) continue;
        const body = card.body;
        const { entry, snapshot } = body;
        // A changed view enters the log queue. Start again in current LRU
        // order after the write, since the panel may have reopened meanwhile.
        const saving = entry?.persistence.saveView();
        if (saving) {
          // Successful writes already schedule a check in storage.
          void saving.then(ok => { if (!ok) trim(); });
          return;
        }
        const current = await verify(card);
        // Recompute the budget and save any scroll change that arrived
        // during the read. Never release a replacement body on this result.
        if (requested || card.body !== body || !resident.has(card) || entry?.persistence.viewPending) {
          requested = true;
          return;
        }
        if (!current || !canUnload(card)) continue;
        bytes -= body.bytes;
        if (entry) {
          card.panel = entry.popup.panelState();
          entry.popup.close();
        } else card.panel = { nonStreaming: snapshot.request?.nonStreaming };
        card.body = null;
        resident.delete(card);
      }
    } finally {
      checking = false;
      if (requested) trim();
    }
  }

  function availableIn(card, doc) {
    return (card.doc ?? card.body?.loading ?? doc) === doc;
  }

  function trayCards(source, doc) {
    const group = bySource.get(key(source)) ?? [];
    const items = [...group].filter(card => card.minimized && availableIn(card, doc));
    if (source.path) {
      for (const card of byWindow.get(doc) ?? []) {
        if (card.path && card.path !== source.path && card.minimized && card.pinned) items.push(card);
      }
    }
    return items.sort((a, b) => a.trayOrder - b.trayOrder);
  }

  return {
    trayCards, availableIn, touch, trim,
    toFront(card) { card.trayOrder = ++trayOrder; },
    all: () => cards.values(),
    get: id => cards.get(id),
    hasSource: source => bySource.has(key(source)),
    group: source => [...(bySource.get(key(source)) ?? [])],
    add,
    mount(card, doc, entry) {
      card.doc = doc;
      card.minimized = false;
      card.body = { entry };
      include(byWindow, doc, card);
      touch(card);
      trim();
    },
    windowCards: doc => byWindow.get(doc) ?? [],
    entries: doc => Array.from(byWindow.get(doc) ?? [], card => card.body?.entry).filter(Boolean),
    rename(card, path) {
      exclude(bySource, key(card), card);
      card.path = path;
      include(bySource, key(card), card);
    },
    save(card, snapshot) {
      detach(card);
      card.body = { snapshot, bytes: createByteMeter()(snapshot) };
      resident.add(card);
      trim();
    },
    async inspect(id) {
      const card = cards.get(id);
      if (!card || card.body?.entry) return null;
      const saved = card.body?.snapshot ?? await read(id);
      return saved && { path: card.path, title: card.title, snapshot: saved };
    },
    async restore(id, doc, mount) {
      const card = cards.get(id);
      if (!card || !availableIn(card, doc) || card.body?.entry) return;
      // A drawer click can supersede an automatic restore in this window.
      // Keep the single read and apply the latest opening intent.
      if (card.body?.loading) {
        card.body.mount = mount;
        await card.body.pending;
        return;
      }
      const cached = card.body?.snapshot;
      if (cached) return mount(card, cached);
      const claim = { loading: doc, mount };
      card.body = claim;
      try {
        claim.pending = read(id);
        const snapshot = await claim.pending;
        if (cards.get(id) !== card || card.body !== claim) return;
        if (snapshot) claim.mount(card, snapshot);
        else card.minimized = true;
      } finally {
        if (card.body === claim) card.body = null;
      }
    },
    release(doc) {
      for (const card of cards.values()) if (card.body?.loading === doc) card.body = null;
      for (const card of byWindow.get(doc) ?? []) detach(card);
    },
    listSaved: () => [...cards.values()].filter(card => card.minimized && !card.body?.entry)
      .map(({ id, title, path, sessionId }) => ({ id, title, path, sessionId })),
    delete: remove,
    clear() { resident.clear(); cards.clear(); bySource.clear(); byWindow.clear(); },
  };
}

// When the same follow-up was asked more than once (a typed question can
// repeat), the answer to open is the most useful attempt: a completed one,
// then one still answering, then a stopped one, then a failed one.
const ATTEMPT_RANK = { completed: 0, running: 1, new: 1, stopped: 2, failed: 3 };

// Follow-ups that quote the same passage of their parent form one group.
function sourceKey(turn) {
  return turn.quote ? `${turn.quote.offset}:${turn.quote.text}` : "";
}

function createSelectionHistory(text, snapshot, capture) {
  const turns = snapshot?.turns ?? [];
  let activeId = snapshot?.activeId ?? 0;

  function add(kind, nextText, parentId = null, quote = null) {
    const turn = { id: turns.length, kind, text: nextText, parentId, quote, askedAt: Date.now(), status: "new",
      answer: "", reasoning: "", suggestions: [], draft: "", draftQuote: null, scroll: 0 };
    turns.push(turn);
    activeId = turn.id;
    return turn;
  }

  if (!snapshot) {
    const root = add("selection", text);
    if (capture) root.source = capture;
  }

  return {
    get active() { return turns[activeId]; },
    get: id => turns[id],
    size: () => turns.length,
    children: id => turns.filter(turn => turn.parentId === id),
    groups(id) {
      const groups = new Map();
      for (const turn of turns) {
        if (turn.parentId !== id) continue;
        const key = sourceKey(turn);
        if (!groups.has(key)) groups.set(key, { key, quote: turn.quote, turns: [] });
        groups.get(key).turns.push(turn);
      }
      return [...groups.values()];
    },
    // Root first. Built backwards and reversed once: unshift would make a
    // deep chain quadratic, and the path row and tree read this on every view.
    ancestors(id) {
      const result = [];
      for (let turn = turns[id]; turn; turn = turns[turn.parentId]) result.push(turn);
      return result.reverse();
    },
    select(id) {
      if (turns[id]) activeId = id;
      return turns[activeId];
    },
    // The same follow-up already asked from this parent: same kind, text and
    // quoted passage. Asking it again opens that answer instead of a copy;
    // among repeats, the best-ranked attempt, and the latest of equals.
    askedFollowUp(parentId, kind, text, quote = null) {
      const key = sourceKey({ quote });
      const wanted = text.trim();
      const rank = turn => ATTEMPT_RANK[turn.status] ?? ATTEMPT_RANK.failed;
      let best = null;
      for (const turn of turns) {
        if (turn.parentId !== parentId || turn.kind !== kind || turn.text.trim() !== wanted || sourceKey(turn) !== key) continue;
        if (!best || rank(turn) <= rank(best)) best = turn;
      }
      return best;
    },
    followUp(parentId, kind, text, quote) {
      if (turns[parentId]?.status !== "completed") return null;
      return add(kind, text, parentId, quote);
    },
    // A read-only view for measuring; suspend() is the snapshot that settles turns.
    view: () => ({ activeId, turns }),
    suspend() {
      for (const turn of turns) {
        if (turn.status === "running") turn.status = "stopped";
        turn.suggesting = false;
      }
      return { activeId, turns };
    },
  };
}

module.exports = {
  createSelectionStore, createSelectionHistory, sourceKey, createByteMeter,
};
