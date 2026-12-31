// The grey lines under an answer: the PDF pages sent with its question or read
// by a tool while answering it, and page images that left the context to stay within the request limit.
const { pageRuns, runLabel } = require('./pdf-pages');
const { isPdfLimitOmission } = require('./image-selection');

// One entry per PDF, in first-seen order. Every list is shaped like the records'
// PDF additions; pages a model reads with a tool join as further items. An image
// page with an empty image list was not sent, because the model has no image support.
// Such a page also keeps a PDF from counting as whole.
function pdfSources(pdfs = []) {
  const sources = new Map();
  for (const { path, content, pages } of pdfs) {
    if (content === 'outline' || content === 'region') continue;
    const source = sources.get(path) ?? { path, full: false, pages: [] };
    const sent = pages.filter(page => page.images?.length !== 0);
    source.full ||= content === 'full' && sent.length === pages.length;
    source.pages = [...new Set([...source.pages, ...sent.map(page => page.number ?? page)])].sort((a, b) => a - b);
    sources.set(path, source);
  }
  return [...sources.values()].filter(source => source.full || source.pages.length);
}

// The pages a turn's tool reads returned, from the live activity. Replay takes
// the same pages from the recorded results. A search adds none.
const toolReadPages = (groups = [], turnId) => groups.filter(group => group.turnId === turnId)
  .flatMap(group => group.calls)
  .filter(call => call.name === 'read-pdf-pages' && call.status === 'complete' && call.summary?.pages)
  .map(({ summary }) => ({ path: summary.path, content: 'pages',
    pages: summary.pages.filter(page => !summary.omittedPages?.includes(page)) }));

const removedPageImages = changes => changes.filter(change => change.placeholder && isPdfLimitOmission(change.placeholder)).length;

// Adds both facts to the replayed conversation, on the turn they belong to.
function attachPdfNotes(messages, records = []) {
  const quotes = new Map(messages.filter(entry => entry.selections).map(entry => [entry.turnId, entry.selections]));
  const selections = [];
  const turns = new Map();
  const turn = id => {
    if (!turns.has(id)) turns.set(id, { pdfs: [], removed: 0 });
    return turns.get(id);
  };
  // Images dropped while a question was prepared are counted on its
  // turn/started. An image change outside a turn belongs to none that ran.
  let open = null;
  for (const record of records ?? []) {
    const payload = record.payload ?? {};
    if (record.kind === 'turn/started') {
      open = payload.turnId;
      for (const item of quotes.get(open) ?? []) if (item.page != null) selections.push(item);
      if (payload.removedPdfPages) turn(open).removed += payload.removedPdfPages;
    } else if (record.kind === 'context/file-renamed') {
      for (const selection of selections) if (selection.path === payload.oldPath) selection.path = payload.newPath;
    } else if (record.kind === 'turn/finished') open = null;
    else if (record.kind === 'item/input' && payload.pdfs) turn(payload.turnId ?? open).pdfs.push(...payload.pdfs);
    else if (record.kind === 'item/output' && payload.pdfs && open !== null) turn(open).pdfs.push(...payload.pdfs);
    else if (record.kind === 'session/images' && open !== null) {
      const count = removedPageImages(payload.changes);
      if (count) turn(open).removed += count;
    }
  }
  for (const [id, { pdfs, removed }] of turns) {
    const answer = messages.find(entry => entry.role === 'assistant' && entry.turnId === id);
    const sources = pdfSources(pdfs);
    if (answer) {
      if (sources.length) answer.pdfSources = sources;
      if (removed) answer.removedPdfPages = removed;
    } else if (removed) {
      const last = messages.findLastIndex(entry => entry.turnId === id || entry.messageKey?.startsWith(`${id}:`));
      if (last >= 0) messages.splice(last + 1, 0, { kind: 'pdf-removed', turnId: id, count: removed });
    }
  }
  return messages;
}

function renderRemovedPages(parent, count, { ui, translate }) {
  ui.createEl(parent, 'div', { cls: 'scholar-quick-ask-pdf-note',
    text: translate(count === 1 ? 'pdf.removedOne' : 'pdf.removed', { count }) });
}

// Page numbers are not links: Ctrl/Cmd hover shows Obsidian's page preview.
function renderPdfNotes(parent, entry, { ui, translate, previewOwner }) {
  if (entry.pdfSources?.length) {
    const line = ui.createEl(parent, 'div', { cls: 'scholar-quick-ask-pdf-note scholar-quick-ask-pdf-sources' });
    const text = value => ui.createEl(line, 'span', { text: value });
    const page = (label, linktext) => ui.hoverPreview?.(text(label), linktext, previewOwner);
    for (const [index, { path, full, pages }] of entry.pdfSources.entries()) {
      if (index) text(translate('pdf.sourceBetween'));
      text(`${path.split('/').at(-1)} · `);
      if (full) { page(translate('pdf.sourceWhole'), path); continue; }
      const [before, after = ''] = translate(pages.length === 1 ? 'pdf.sourcePage' : 'pdf.sourcePages', { pages: '\u0000' }).split('\u0000');
      if (before) text(before);
      for (const [at, run] of pageRuns(pages).entries()) {
        if (at) text(translate('pdf.pageSeparator'));
        page(runLabel(run), `${path}#page=${run[0]}`);
      }
      if (after) text(after);
    }
  }
  if (entry.removedPdfPages) renderRemovedPages(parent, entry.removedPdfPages, { ui, translate });
}

module.exports = { pdfSources, toolReadPages, removedPageImages, attachPdfNotes, renderPdfNotes, renderRemovedPages };
