const { createPendingContext } = require("./pending-context");

// A single policy for placeholder, existing-session and busy states. Titles
// are labels only; an actionable session always has an ID in the real index.
function sessionNavigation({ sessions = [], activeSessionId = null, busy = false, hasHistory = false, hasDraft = false, unavailable = false, roleChanged = false } = {}) {
  const active = sessions.find(session => session.id === activeSessionId) ?? null;
  return {
    kind: busy ? "busy" : active ? "session" : "none",
    active,
    canSelect: !busy && sessions.length > 0,
    canManage: !busy && active !== null,
    canCreate: !busy && (!active || unavailable || hasHistory || hasDraft || roleChanged),
  };
}

// All navigation mutations share one promise tail. A failed action releases
// the queue, and its error reaches the caller instead of becoming a dead click.
function createSessionActionQueue() {
  let tail = Promise.resolve();
  let pending = 0;
  return {
    get busy() { return pending > 0; },
    run(work) {
      pending += 1;
      const action = tail.then(work).finally(() => { pending -= 1; });
      tail = action.catch(() => {});
      return action;
    },
  };
}

function adoptUnassignedDraft(drafts, sessionId, draft) {
  if (!drafts.has(sessionId)) drafts.set(sessionId, draft);
  drafts.delete(null);
}

// Clearing all data takes the unsent text, with the links written in it, and
// images to a new session. Files and selections added as Context belonged to
// the old one. If its log could not be removed, it keeps no copy, and does not
// recover the draft of a withdrawn question again. A sidebar opened meanwhile
// may have given the new session an empty draft already, which counts as none.
function moveUnsentDraft(drafts, from, to) {
  const draft = drafts.get(from);
  if (!draft || from === to) return;
  const empty = item => !item?.composer && !item?.images?.length && !item?.pending?.images?.length;
  if (!empty(draft) && empty(drafts.get(to))) drafts.set(to, { composer: draft.composer, images: draft.images ?? [],
    pending: { ...createPendingContext(), images: draft.pending?.images ?? [] } });
  if (from === null) drafts.delete(null);
  else drafts.set(from, { ...draft, composer: "", images: [], pending: createPendingContext(), restoreHandled: true });
}

module.exports = { sessionNavigation, createSessionActionQueue, adoptUnassignedDraft, moveUnsentDraft };
