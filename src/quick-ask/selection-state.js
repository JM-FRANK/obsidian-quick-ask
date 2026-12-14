const MIB = 1024 * 1024;
// Admission limits, not truncation limits: a request may start while its tree
// is below SELECTION_TREE_BYTES and the whole store below SELECTION_TOTAL_BYTES.
// An answer that is already running always finishes, even past either limit.
const SELECTION_TREE_BYTES = 8 * MIB;
const SELECTION_TOTAL_BYTES = 32 * MIB;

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

// UTF-8 bytes of every string an exploration keeps: the note copy, questions,
// answers, reasoning, drafts and quotes. Live trees are measured on demand.
function measureBytes(value) {
  if (typeof value === "string") return utf8Length(value);
  if (!value || typeof value !== "object") return 0;
  let bytes = 0;
  for (const item of Array.isArray(value) ? value : Object.values(value)) bytes += measureBytes(item);
  return bytes;
}

// A per-tree meter. Strings are immutable, so a field whose value is the same
// string as last time keeps its cached size: repeated limit checks only count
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

// Tracks every exploration tree: live ones measure themselves, saved ones are
// kept as encoded snapshots. Nothing is evicted; the reader closes trees.
function createSelectionStore({ treeLimit = SELECTION_TREE_BYTES, totalLimit = SELECTION_TOTAL_BYTES } = {}) {
  const saved = new Map();
  const live = new Map();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function treeBytes(id) {
    if (live.has(id)) return live.get(id)();
    return saved.get(id)?.data.byteLength ?? 0;
  }

  function totalBytes() {
    let bytes = 0;
    for (const entry of saved.values()) bytes += entry.data.byteLength;
    for (const measure of live.values()) bytes += measure();
    return bytes;
  }

  function peek(id) {
    const entry = saved.get(id);
    return entry ? { path: entry.path, ...(entry.sessionId ? { sessionId: entry.sessionId } : {}), title: entry.title,
      snapshot: JSON.parse(decoder.decode(entry.data)) } : null;
  }

  return {
    treeLimit, totalLimit, totalBytes, treeBytes,
    track(id, measure) {
      live.set(id, measure);
      return () => { if (live.get(id) === measure) live.delete(id); };
    },
    // Saving never rejects: a tree that grew past its limit while answering
    // keeps everything it received. The owner is a note path, or
    // { sessionId } for an exploration of a sidebar message; a session is
    // never stored as a path.
    save(id, owner, title, snapshot) {
      const source = typeof owner === "string" ? { path: owner } : { path: null, sessionId: owner.sessionId };
      saved.set(id, { ...source, title, data: encoder.encode(JSON.stringify(snapshot)) });
    },
    peek,
    take(id) {
      const entry = peek(id);
      if (entry) saved.delete(id);
      return entry;
    },
    listSaved: () => Array.from(saved, ([id, { path, sessionId, title }]) => ({ id, path, ...(sessionId ? { sessionId } : {}), title })),
    savedFor: path => [...saved].filter(([, entry]) => entry.path === path).map(([id, entry]) => ({ id, title: entry.title })),
    savedForSession: sessionId => [...saved].filter(([, entry]) => entry.sessionId === sessionId)
      .map(([id, entry]) => ({ id, title: entry.title })),
    delete(id) { saved.delete(id); },
    // null when a new request may start, otherwise the limit that blocks it.
    admit(id = null) {
      if (totalBytes() >= totalLimit) return "total";
      if (id !== null && treeBytes(id) >= treeLimit) return "tree";
      return null;
    },
    full: () => totalBytes() >= totalLimit,
    clear() { saved.clear(); live.clear(); },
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
  createSelectionStore, createSelectionHistory, sourceKey, measureBytes, createByteMeter, utf8Length, countUtf8Bytes,
  SELECTION_TREE_BYTES, SELECTION_TOTAL_BYTES,
};
