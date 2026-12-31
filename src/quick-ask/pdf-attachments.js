// In-memory readings belong to the document or to its waiting selections.
// The draft holds paths, page choices and selections, never rendered images.
const { parsePageRange } = require('./pdf-pages');
const { pdfImages } = require('./pdf-input');
const { numberPrepared } = require('./pdf-region-index');

// Failures with their own text. Anything else reads as "could not be read".
const ERRORS = ['password', 'damaged', 'not-pdf', 'missing', 'render', 'range', 'screenshot', 'recognition'];
const failureState = ({ error, page, reason }) => ({ status: 'error', error: ERRORS.includes(error) ? error : 'failed', page, reason });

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
  // Session id -> path -> background readings and sends waiting for them.
  const sessions = new Map();
  // Sessions with a send that is still preparing its PDFs.
  const preparing = new Set();
  // A group can change when another selection is added or removed. A
  // failed selection stays blocked until the user retries that question.
  const failedSelections = new WeakMap();

  const entries = () => [...sessions.values()].flatMap(rows => [...rows.values()]);
  const readings = () => entries().flatMap(entry => [...entry.readings]);

  function entryFor(sessionId, path) {
    if (!sessions.has(sessionId)) sessions.set(sessionId, new Map());
    const rows = sessions.get(sessionId);
    if (!rows.has(path)) rows.set(path, { readings: new Set(), failure: null, picked: null, waiting: 0 });
    return rows.get(path);
  }

  function discard(entry, matches) {
    for (const job of entry.readings) {
      if (!matches(job)) continue;
      job.controller.abort();
      entry.readings.delete(job);
    }
  }

  function read(path, options) {
    return Promise.resolve().then(() => {
      options.signal?.throwIfAborted();
      return prepare(path, options);
    }).catch(error => {
      if (options.signal?.aborted) throw error;
      console.error(`Quick Ask: failed to read ${path}`, error);
      return { error: 'failed' };
    });
  }

  function start(entry, path, { model, includeImages, pageRegions }, selections) {
    const document = [...entry.readings].find(job => !job.selections && job.includeImages === includeImages);
    if (!selections && document) return document;
    const controller = new AbortController();
    const whole = selections && document;
    const reading = { controller, includeImages, selections, whole, result: null };
    entry.readings.add(reading);
    // A whole read can finish a pending selection on its own document.
    // Any other group starts fresh and never inherits boxes from that file.
    let shared;
    function pendingSelections() {
      shared = [...entry.readings].find(job => job.whole === reading);
      if (shared) return { selections: shared.selections, signal: shared.controller.signal };
    }
    async function run() {
      if (reading.result) return reading.result;
      const { selectionImages, ...result } = await read(path, { firstAttachment: !selections, pages: [], model,
        includeImages, pageRegions, selections, pendingSelections, signal: controller.signal });
      if (selectionImages && !shared.controller.signal.aborted) shared.result = selectionImages;
      return result;
    }
    reading.done = (whole ? whole.done.then(run) : run()).then(result => {
      reading.result = result;
      if (controller.signal.aborted) return;
      if (selections) {
        // Retain only the successful subset. Its crops are already
        // deduplicated by the selection reader.
        reading.selections = selections.filter((item, i) => {
          const state = result.error ? { error: 'failed' } : result.states[i];
          if (state.error) failedSelections.set(item, state);
          return !state.error;
        });
        if (!reading.selections.length) entry.readings.delete(reading);
        else reading.result = { ...result, states: result.states.filter(state => !state.error) };
      }
      onChange();
    }, () => {});
    return reading;
  }

  function selectedOn(selections, path) {
    return selections.filter(item => item.path === path && item.spans?.length);
  }

  // Reuse completed or pending crops and batch only the missing selections.
  // Keep a group together because several selections may share one crop.
  function selectionReadings(entry, path, options, group) {
    const missing = new Set(group.filter(item => !failedSelections.has(item)));
    const jobs = [];
    for (const job of entry.readings) {
      if (!job.selections?.every(item => missing.has(item))) continue;
      jobs.push(job);
      for (const item of job.selections) missing.delete(item);
    }
    if (missing.size) jobs.push(start(entry, path, options, [...missing]));
    return jobs;
  }

  // A detached PDF can still have selections. They own their readings but
  // must never create a visible file row or submit the document again.
  function tasks(rows, selections) {
    const paths = new Set(selections.filter(item => item.spans?.length).map(item => item.path));
    for (const row of rows) paths.delete(row.path);
    return paths.size ? rows.concat([...paths].map(path => ({ path, selectionOnly: true }))) : rows;
  }

  // Prepare every selected page, including rows hidden by the collapsed view.
  // A send which just cleared its draft still owns the readings it awaits.
  function stageSelections(sessionId, rows, selections, options, sending = []) {
    const paths = new Set(rows.map(row => row.path));
    for (const item of sending) if (item.spans?.length) paths.add(item.path);
    for (const [path, entry] of sessions.get(sessionId) ?? []) {
      if (!entry.waiting && !paths.has(path)) drop(sessionId, path);
    }
    const states = new Map();
    for (const row of rows) {
      const entry = entryFor(sessionId, row.path);
      const group = options.includeImages ? selectedOn(selections, row.path) : [];
      for (const item of group) if (failedSelections.has(item)) states.set(item, failedSelections.get(item));
      discard(entry, job => job.selections && !job.waiting &&
        !job.selections.every(item => group.includes(item)) && !job.selections.every(item => sending.includes(item)));
      if (!group.length) continue;
      if (!exists(row.path)) {
        for (const item of group) states.set(item, { error: 'failed' });
        continue;
      }
      if (!row.selectionOnly && !row.attached) start(entry, row.path, options);
      for (const job of selectionReadings(entry, row.path, options, group)) {
        job.selections.forEach((selection, i) => states.set(selection, job.result?.states[i] ?? 'preparing'));
      }
    }
    return states;
  }

  async function waitForReading(entry, reading, signal) {
    reading.waiting = true;
    try {
      await untilAborted(reading.done, signal);
      if (!reading.result) reading.controller.signal.throwIfAborted();
      return reading.result;
    } catch (error) {
      discard(entry, job => job === reading || job.whole === reading);
      throw error;
    } finally {
      reading.waiting = false;
    }
  }

  function drop(sessionId, path, keepSelections = false) {
    const entry = sessions.get(sessionId)?.get(path);
    if (!entry) return;
    discard(entry, job => !keepSelections || !job.selections);
    entry.picked = entry.failure = null;
    if (!entry.readings.size) sessions.get(sessionId).delete(path);
  }

  function forget(sessionId) {
    for (const path of [...sessions.get(sessionId)?.keys() ?? []]) drop(sessionId, path);
    sessions.delete(sessionId);
  }

  const clear = () => { for (const sessionId of [...sessions.keys()]) forget(sessionId); };

  function blockingFailure(entry, includeImages) {
    const failure = entry.failure;
    return includeImages || !['recognition', 'render', 'screenshot'].includes(failure?.error) ? failure : null;
  }

  // What a row shows now. Starts reading a new PDF as soon as it is seen.
  function describe(sessionId, row, options) {
    const entry = entryFor(sessionId, row.path);
    if (!exists(row.path)) {
      // A file that comes back is read again.
      if (!entry.waiting) drop(sessionId, row.path);
      return failureState({ error: 'missing' });
    }
    if (blockingFailure(entry, options.includeImages)) return failureState(entry.failure);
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

  function blocked(sessionId, rows, options, selections) {
    if (options.includeImages && selections.some(item =>
      item.spans?.length && (failedSelections.has(item) || !exists(item.path)))) return true;
    return rows.some(row => {
      const state = describe(sessionId, row, options);
      return state.status === 'error' || state.invalid;
    });
  }

  // The additions for `conversation.send`, in row order. A PDF already in the
  // session goes again only with picked pages. Report the failing item
  // even if the draft has changed.
  // A rename while this waits moves a row's `path`, and it is read again.
  async function prepareForSend(sessionId, rows, options) {
    const { model, includeImages, signal, attachedAt, pageRegions, selections } = options;
    const held = new Set();
    const hold = path => {
      const entry = entryFor(sessionId, path);
      if (!held.has(entry)) entry.waiting++;
      held.add(entry);
      return entry;
    };
    for (const row of rows) {
      const entry = hold(row.path);
      if (!options.retry) continue;
      if (includeImages) for (const item of selectedOn(selections(), row.path)) failedSelections.delete(item);
      if (row.selectionOnly) continue;
      entry.failure = null;
      discard(entry, job => !job.selections && job.result?.error);
    }
    preparing.add(sessionId);

    async function prepareRow(entry, row) {
      const { path, pages } = row;
      const fail = result => {
        entry.failure = { error: result.error, page: result.page, reason: result.reason };
        onChange();
        return { failure: entry.failure };
      };
      signal?.throwIfAborted();
      if (!exists(path)) return fail({ error: 'missing' });
      if (blockingFailure(entry, includeImages)) return { failure: entry.failure };
      const attached = attachedAt(path);
      let info = attached, whole = null;
      if (!info) {
        whole = await waitForReading(entry, start(entry, path, options), signal);
        if (whole.error) return { failure: whole };
        info = { totalPages: whole.totalPages, long: whole.content !== 'full' };
      }
      const picked = info.long ? parsePageRange(pages, info.totalPages) : { pages: [] };
      if (picked.error) { onChange(); return { failure: { invalid: true } }; }
      if (!picked.pages.length) return { addition: whole };
      // Keep a successful page choice only for this submission, while a
      // different reading (for example its selection) may still fail.
      if (options.retry && entry.picked?.row === row && entry.picked.includeImages === includeImages)
        return { addition: entry.picked.result };
      const result = await untilAborted(read(path, { firstAttachment: !attached, pages: picked.pages, model, includeImages, pageRegions, signal }), signal);
      signal?.throwIfAborted();
      if (result.error) return fail(result);
      entry.picked = { row, includeImages, result };
      return { addition: result };
    }

    try {
      // Recheck every row after the last await. A rename can affect a PDF
      // whose pages were ready while another row or its crops were pending.
      const ready = new Map();
      do {
        for (const row of rows) {
          const { path } = row;
          if (ready.get(row)?.path === path) continue;
          const entry = hold(path);
          const prepared = row.selectionOnly ? {} : await prepareRow(entry, row);
          if (path !== row.path) continue;
          if (prepared.failure) return { failure: { path, ...prepared.failure } };
          const group = includeImages ? selectedOn(selections(), path) : [];
          const crops = [], bySelection = new Map();
          for (const job of selectionReadings(entry, path, options, group)) {
            const result = await waitForReading(entry, job, signal);
            if (!result.pdfs?.length) continue;
            crops.push(...result.pdfs);
            for (const [item, selected] of result.bySelection) bySelection.set(item, selected);
          }
          if (path !== row.path) continue;
          const failed = group.find(item => failedSelections.has(item));
          if (failed) return { failure: { path, selection: { page: failed.page, endPage: failed.endPage,
            screenshotState: failedSelections.get(failed) } } };
          ready.set(row, { path, ...prepared, crops, bySelection });
        }
      } while (rows.some(row => ready.get(row)?.path !== row.path));
      const pdfs = [], regions = [], selectionImages = new Map();
      for (const row of rows) {
        const { addition, crops, bySelection } = ready.get(row);
        const numbered = numberPrepared(addition, crops, pageRegions);
        if (numbered.document) pdfs.push(numbered.document);
        regions.push(...numbered.regions);
        for (const [item, selected] of bySelection) {
          selectionImages.set(item, selected.map(crop => numbered.references.get(crop)));
        }
      }
      for (const entry of held) entry.picked = null;
      return { pdfs: pdfs.concat(regions), selectionImages };
    } finally {
      for (const entry of held) entry.waiting--;
      preparing.delete(sessionId);
    }
  }

  // Page images already stored but not in any session log yet. Image cleanup
  // must count them as in use, and wait while more are being written.
  const heldImages = () => pdfImages([
    ...readings().flatMap(({ result }) => !result || result.error ? [] : result.pdfs ?? [result]),
    ...entries().flatMap(entry => entry.picked ? [entry.picked.result] : []),
  ])
    .map(({ image }) => image.storedPath);
  const reading = () => readings().some(item => !item.result);
  const sending = sessionId => preparing.has(sessionId);

  return { tasks, describe, stageSelections, blocked, prepareForSend, drop, forget, clear, heldImages, reading, sending };
}

module.exports = { createPdfAttachments };
