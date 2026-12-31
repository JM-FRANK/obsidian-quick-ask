// The shared selection capture and the editor drag source. A note's issuing
// editor identifies its Vault Path. PDF selections come from pdf-selections.
//
// The host side supplies this module with the public `editorInfoField` and
// registers the returned extension through `registerEditorExtension()`.

const DRAG_MIME = "application/x-scholar-quick-ask-selection";
const { selectionUnitPosition } = require('./selection-position');

function createDragCapture({ path, from, to, text, fileText, page, endPage, spans, before, after, incomplete }) {
  if (typeof path !== "string" || path.length === 0) return null;
  if (page != null) {
    if (!Number.isSafeInteger(page) || page < 1 ||
        (endPage != null && (!Number.isSafeInteger(endPage) || endPage < page))) return null;
    if (!incomplete && (typeof text !== "string" || !text.length)) return null;
    return { path, text, page, ...(endPage > page && { endPage }), ...(spans && { spans }),
      ...(before !== undefined && { before, after }), ...(incomplete && { incomplete: true }) };
  }
  if (typeof text !== "string" || text.length === 0) return null;
  return {
    path,
    from: Number.isInteger(from) ? from : null,
    to: Number.isInteger(to) ? to : null,
    text,
    fileText: typeof fileText === "string" ? fileText : null,
  };
}

// Capture from an editor state. The Vault Path comes from the public
// editorInfoField, an empty selection is rejected, and an editor without a
// file is ignored.
function captureFromState({ state, info, readText }) {
  const path = info?.file?.path;
  if (typeof path !== "string" || path.length === 0) return null;
  const selection = state.selection.main;
  if (selection.empty) return null;
  const text = state.sliceDoc(selection.from, selection.to);
  if (text.length === 0) return null;
  const line = state.doc.lineAt(selection.from);
  const capture = createDragCapture({
    path,
    from: selection.from,
    to: selection.to,
    text,
    fileText: null,
  });
  if (!capture) return null;
  capture.startLine = line.number;
  capture.startColumn = selection.from - line.from;
  void readText;
  return capture;
}

// Serialize the capture for the drop event. Only Quick Ask reads this type, so
// text dragged in from another application or an Obsidian internal drag type
// carries no editor origin and is rejected.
function serializeCapture(capture) {
  if (capture.page != null) return JSON.stringify(capture);
  return JSON.stringify({
    path: capture.path,
    from: capture.from,
    to: capture.to,
    text: capture.text,
  });
}

function deserializeCapture(dataTransfer) {
  if (!dataTransfer || typeof dataTransfer.getData !== "function") return null;
  const raw = dataTransfer.getData(DRAG_MIME);
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return createDragCapture(parsed);
}

// Only note selections have offsets to verify against current file text.
async function validateDrop({ capture, vault, normalizePath }) {
  if (!capture) return { accepted: false, reason: "no-capture" };
  const path = typeof normalizePath === "function" ? normalizePath(capture.path) : capture.path;
  if (capture.page != null) {
    if (capture.incomplete) return { accepted: false, reason: "incomplete-pdf" };
    if (vault.resolveRole(path) !== "pdf" || !vault.exists(path)) return { accepted: false, reason: "missing-file" };
    return { accepted: true, selection: { ...capture, path } };
  }
  if (vault.resolveRole && vault.resolveRole(path) !== "markdown") return { accepted: false, reason: "unsupported-file" };
  let current;
  try { current = await vault.readText(path); }
  catch { return { accepted: false, reason: "read-failed" }; }
  if (typeof current !== "string") return { accepted: false, reason: "missing-file" };
  const at = capture.from;
  if (!Number.isInteger(at) || !Number.isInteger(capture.to) || at < 0 || capture.to <= at ||
      current.slice(at, capture.to) !== capture.text) return { accepted: false, reason: "stale-text" };
  return {
    accepted: true,
    selection: {
      path,
      from: at,
      to: at + capture.text.length,
      text: capture.text,
      startLine: current.slice(0, at).split(/\r\n|\n|\r/).length,
      startColumn: current.slice(0, at).split(/\r\n|\n|\r/).at(-1).length,
      ...selectionUnitPosition(current, at, capture.to),
    },
  };
}

// One capture shared by the editor, PDF documents and the sidebar.
function createCaptureHolder() {
  let current = null;
  return {
    set(capture, dataTransfer) {
      current = capture;
      try {
        dataTransfer?.setData?.(DRAG_MIME, serializeCapture(capture));
      } catch {
        // A refused MIME write still leaves the in-memory capture.
      }
    },
    get() {
      return current;
    },
    clear() {
      current = null;
    },
  };
}

// Accept a drop only on the pending-context area or the composer. The caller
// passes the two host elements; anything else in the sidebar is ignored.
function contains(region, target) {
  if (!region || !target || typeof region.contains !== "function") return false;
  return region.contains(target) === true;
}

function isAcceptedDropTarget(target, { pendingArea, composerArea } = {}) {
  if (!target || typeof target !== "object") return false;
  return contains(pendingArea, target) || contains(composerArea, target);
}

// The CodeMirror extension. `view.state.field(editorInfoField)` is the public
// way to reach the authoring file and the live-preview flag.
function createQuickAskDragExtension({
  EditorView = require("@codemirror/view").EditorView, editorInfoField, captureHolder = createCaptureHolder(),
  isEnabled = () => true, isPdfTarget,
}) {
  const handlers = {
    dragstart(event, view) {
      // An already-dispatched drag may race with feature deactivation.
      if (!isEnabled()) {
        captureHolder.clear();
        return false;
      }
      // An unresolved Live Preview embed must not pick up the note's selection.
      if (isPdfTarget?.(event.target)) return false;
      const info = editorInfoField ? view.state.field(editorInfoField, false) : null;
      const capture = captureFromState({ state: view.state, info });
      if (!capture) {
        captureHolder.clear();
        return false;
      }
      captureHolder.set(capture, event?.dataTransfer);
      return false;
    },
    dragend() {
      captureHolder.clear();
      return false;
    },
  };
  return {
    captureHolder,
    handlers,
    extension: EditorView.domEventHandlers(handlers),
  };
}

module.exports = {
  DRAG_MIME,
  createDragCapture,
  captureFromState,
  serializeCapture,
  deserializeCapture,
  validateDrop,
  createCaptureHolder,
  isAcceptedDropTarget,
  createQuickAskDragExtension,
};
