// PDFs waiting above the composer. A draft keeps only paths and page choices
// (`pending.pdfs`: { path, pages, chip?, sent? }). What opening a file returned
// lives here, in memory, per session and only as long as its row, and is never
// written into a draft.
//
// A row comes from three places: PDFs already in the session (the tracker),
// unsent entries of the draft, and `[[ ]]` chips in the composer. A `chip`
// entry remembers a chip and its page field, so its row stays when the file is
// renamed or deleted; it is `true`, or the chip's text where that differs from
// the path. `sent` marks the rows of a question still on its way.
const { parsePageRange, formatPageList } = require('./pdf-pages');
const { shrinksImages } = require('./provider-compat');
const { pdfImages, renamePdfSelections } = require('./pdf-input');

const isPdf = path => /\.pdf$/i.test(path);
// Failures with their own text. Anything else reads as "could not be read".
const ERRORS = ['password', 'damaged', 'not-pdf', 'missing', 'render', 'range'];
const failureState = ({ error, page }) => ({ status: 'error', error: ERRORS.includes(error) ? error : 'failed', page });

// A withdrawn question hands back what was sent; a draft keeps the choice only.
function pageChoice({ path, content, pages }) {
  return { path, pages: content === 'pages' ? formatPageList(pages) : '' };
}

function restorePdfDraft(pending) {
  if (!pending.pdfs?.some(entry => entry.content)) return pending;
  return { ...pending, pdfs: pending.pdfs.map(entry => entry.content ? pageChoice(entry) : entry) };
}

function settlePdfDraft(pending) {
  return pending.pdfs?.some(entry => entry.sent) ? { ...pending, pdfs: pending.pdfs.filter(entry => !entry.sent) } : pending;
}

function setPdfPages(pending, path, pages, chip) {
  const entry = { path, pages, ...(chip && { chip }) };
  const pdfs = pending.pdfs ?? [];
  return { ...pending, pdfs: pdfs.some(item => item.path === path)
    ? pdfs.map(item => item.path === path ? entry : item) : [...pdfs, entry] };
}

function removePdfDraft(pending, path) {
  return pending.pdfs ? { ...pending, pdfs: pending.pdfs.filter(entry => entry.path !== path) } : pending;
}

// Keeps one entry for every PDF chip in the composer, for as long as some chip
// means its file. `resolve` gives the file a chip's text means now, or null.
function syncPdfChips(pending, texts, resolve, attached) {
  const before = pending.pdfs ?? [];
  const chips = texts.map(text => ({ text, path: resolve(text) }));
  const target = text => text.split(/[|#]/, 1)[0];
  const pdfs = [];
  const moved = new Map();
  const add = entry => { if (!pdfs.some(item => item.path === entry.path)) pdfs.push(entry); };
  for (const entry of before) {
    if (!entry.chip) { add(entry); continue; }
    const text = entry.chip === true ? entry.path : entry.chip;
    // Its own chip, or an edit of it: another alias, or another way to say the file.
    const chip = chips.find(item => item.text === text) ?? chips.find(item =>
      item.path === entry.path || (!item.path && target(item.text) === target(text)));
    if (!chip) continue;
    const path = chip.path ?? entry.path;
    // A chip that now means another PDF of the draft or session is no move.
    if (path !== entry.path && isPdf(path) && ![...before, ...attached].some(pdf => pdf.path === path)
        && !attached.some(pdf => pdf.path === entry.path)) moved.set(entry.path, path);
    add(path === entry.path && chip.text === text ? entry : { ...entry, path, chip: chip.text === path || chip.text });
  }
  for (const { text, path } of chips) {
    if (path && isPdf(path)) add({ path, pages: '', chip: text === path || text });
  }
  const same = pdfs.length === before.length && pdfs.every((entry, index) => entry === before[index]);
  if (same) return pending;
  // Deleting the last chip removes an unsent row and its selections together.
  const removed = before.filter(entry => entry.chip && !moved.has(entry.path) && !pdfs.some(pdf => pdf.path === entry.path)
    && !attached.some(pdf => pdf.path === entry.path));
  if (!removed.length && !moved.size) return { ...pending, pdfs };
  const selections = pending.selections.filter(selection => !removed.some(pdf => pdf.path === selection.path))
    .map(selection => moved.has(selection.path) ? { ...selection, path: moved.get(selection.path) } : selection);
  return { ...pending, pdfs, selections };
}

// A PDF of the session was renamed: its entry moves with it. A chip keeps its
// text, which still names the old path.
function renamePdfDraft(pending, from, to, moved) {
  if (pending?.selections?.some(item => item.page != null && item.path === from)) {
    pending = { ...pending, selections: renamePdfSelections(pending.selections, from, to, moved) };
  }
  if (!pending?.pdfs?.some(entry => entry.path === from)) return pending;
  return { ...pending, pdfs: pending.pdfs.filter(entry => entry.path !== to)
    .map(entry => entry.path === from ? { ...entry, path: to, ...(entry.chip === true && { chip: from }) } : entry) };
}

function pdfRows({ pending, chips = [], attached = [] }) {
  const entries = new Map((pending.pdfs ?? []).map(entry => [entry.path, entry]));
  const rows = new Map();
  const add = (path, chip = false) => {
    if (rows.has(path)) return;
    rows.set(path, { path, pages: entries.get(path)?.pages ?? '', attached: attached.find(pdf => pdf.path === path) ?? null, chip });
  };
  for (const pdf of attached) add(pdf.path);
  for (const entry of entries.values()) if (!entry.chip) add(entry.path);
  for (const path of chips) if (isPdf(path)) add(path, entries.get(path)?.chip ?? true);
  // Chips whose file is gone.
  for (const entry of entries.values()) add(entry.path, entry.chip);
  return [...rows.values()];
}

function untilAborted(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function createPdfAttachments({ prepare, exists, onChange }) {
  // Session id -> path -> what is known about that row's file: background
  // readings (one per kind of page image), a failure found while sending, and
  // how many sends are waiting for it.
  const sessions = new Map();
  // Sessions with a send that is still preparing its PDFs.
  const preparing = new Set();

  const entries = () => [...sessions.values()].flatMap(rows => [...rows.values()]);
  const readings = () => entries().flatMap(entry => [...entry.readings.values()]);

  function entryFor(sessionId, path) {
    if (!sessions.has(sessionId)) sessions.set(sessionId, new Map());
    const rows = sessions.get(sessionId);
    if (!rows.has(path)) rows.set(path, { readings: new Map(), failure: null, waiting: 0 });
    return rows.get(path);
  }

  function cancel(entry) {
    for (const reading of entry.readings.values()) reading.controller.abort();
    entry.readings.clear();
    entry.failure = null;
  }

  function read(path, options) {
    return Promise.resolve().then(() => prepare(path, options)).catch(error => {
      if (options.signal?.aborted) throw error;
      console.error(`Quick Ask: failed to read ${path}`, error);
      return { error: 'failed' };
    });
  }

  // A send can still be waiting for the previous setting while a draft
  // starts reading the same PDF with a different image policy.
  function start(entry, path, { model, includeImages }) {
    const mode = !includeImages ? 'text' : shrinksImages(model) ? 'split' : 'whole';
    let reading = entry.readings.get(mode);
    if (reading) return reading;
    const controller = new AbortController();
    reading = { controller, result: null };
    entry.readings.set(mode, reading);
    reading.done = read(path, { firstAttachment: true, pages: [], model, includeImages, signal: controller.signal }).then(result => {
      reading.result = result;
      if (!controller.signal.aborted) onChange();
    }, () => {});
    return reading;
  }

  function drop(sessionId, path) {
    const entry = sessions.get(sessionId)?.get(path);
    if (!entry) return;
    cancel(entry);
    sessions.get(sessionId).delete(path);
  }

  // Releases what rows that are gone left behind. A send keeps what it waits for.
  function retain(sessionId, paths) {
    for (const [path, entry] of sessions.get(sessionId) ?? []) {
      if (!entry.waiting && !paths.includes(path)) drop(sessionId, path);
    }
  }

  function forget(sessionId) {
    for (const path of [...sessions.get(sessionId)?.keys() ?? []]) drop(sessionId, path);
    sessions.delete(sessionId);
  }

  const clear = () => { for (const sessionId of [...sessions.keys()]) forget(sessionId); };

  // What a row shows now. Starts reading a new PDF as soon as it is seen.
  function describe(sessionId, row, options) {
    const entry = entryFor(sessionId, row.path);
    if (!exists(row.path)) {
      // A file that comes back is read again.
      if (!entry.waiting) cancel(entry);
      return failureState({ error: 'missing' });
    }
    if (entry.failure) return failureState(entry.failure);
    let info = row.attached, unseen = [];
    if (!info) {
      const { result } = start(entry, row.path, options);
      if (!result) return { status: 'reading' };
      if (result.error) return failureState(result);
      info = { totalPages: result.totalPages, long: result.content !== 'full' };
      // Pages that need an image, read for a model without image support.
      unseen = result.pages.filter(page => page.images?.length === 0).map(page => page.number);
    }
    return { status: 'ready', long: info.long, totalPages: info.totalPages, ...(unseen.length && { unseen }),
      invalid: info.long && Boolean(parsePageRange(row.pages, info.totalPages).error) };
  }

  function blocked(sessionId, rows, options) {
    return rows.some(row => {
      const state = describe(sessionId, row, options);
      return state.status === 'error' || state.invalid === true;
    });
  }

  // The additions for `conversation.send`, in row order. A PDF already in the
  // session goes again only with picked pages. Null when a row turned red.
  // A rename while this waits moves a row's `path`, and it is read again.
  async function prepareForSend(sessionId, rows, { model, includeImages, signal, attachedAt }) {
    const additions = [];
    const held = [];
    const hold = path => {
      const entry = entryFor(sessionId, path);
      entry.waiting++;
      held.push(entry);
      return entry;
    };
    for (const row of rows) hold(row.path);
    preparing.add(sessionId);

    async function prepareRow(path, pages) {
      const entry = hold(path);
      const fail = result => {
        entry.failure = { error: result.error, page: result.page };
        onChange();
        return null;
      };
      signal?.throwIfAborted();
      if (!exists(path)) return fail({ error: 'missing' });
      if (entry.failure) return null;
      const attached = attachedAt(path);
      let info = attached, whole = null;
      if (!info) {
        const reading = start(entry, path, { model, includeImages });
        await untilAborted(reading.done, signal);
        if (!reading.result) reading.controller.signal.throwIfAborted();
        whole = reading.result;
        if (whole.error) return null;
        info = { totalPages: whole.totalPages, long: whole.content !== 'full' };
      }
      const picked = info.long ? parsePageRange(pages, info.totalPages) : { pages: [] };
      if (picked.error) { onChange(); return null; }
      if (!picked.pages.length) return { addition: whole };
      const result = await untilAborted(read(path, { firstAttachment: !attached, pages: picked.pages, model, includeImages, signal }), signal);
      signal?.throwIfAborted();
      if (result.error) return fail(result);
      return { addition: result };
    }

    try {
      for (const row of rows) {
        let path, prepared;
        do {
          path = row.path;
          prepared = await prepareRow(path, row.pages);
        } while (row.path !== path);
        if (!prepared) return null;
        if (prepared.addition) additions.push(prepared.addition);
      }
      return additions;
    } finally {
      for (const entry of held) entry.waiting--;
      preparing.delete(sessionId);
    }
  }

  // Page images already stored but not in any session log yet. Image cleanup
  // must count them as in use, and wait while more are being written.
  const heldImages = () => pdfImages(readings().map(reading => reading.result).filter(result => result && !result.error))
    .map(({ image }) => image.storedPath);
  const reading = () => readings().some(item => !item.result);
  const sending = sessionId => preparing.has(sessionId);

  return { describe, blocked, prepareForSend, drop, retain, forget, clear, heldImages, reading, sending };
}

module.exports = { createPdfAttachments, pdfRows, syncPdfChips, renamePdfDraft, pageChoice, restorePdfDraft, settlePdfDraft,
  setPdfPages, removePdfDraft };
