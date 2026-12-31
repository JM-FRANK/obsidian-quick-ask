// A row comes from three places: PDFs already in the session (the tracker),
// unsent entries of the draft, and `[[ ]]` chips in the composer. A `chip`
// entry remembers a chip and its page field, so its row stays when the file is
// renamed or deleted; it is `true`, or the chip's text where that differs from
// the path. `sent` marks the rows of a question still on its way.

const { formatPageList } = require('./pdf-pages');
const { renamePdfSelections } = require('./pdf-input');

const isPdf = path => /\.pdf$/i.test(path);

// A withdrawn question hands back what was sent; a draft keeps the choice only.
function pageChoice({ path, content, pages }) {
  return { path, pages: content === 'pages' ? formatPageList(pages) : '' };
}

function restorePdfDraft(pending) {
  if (!pending.pdfs?.some(entry => entry.content)) return pending;
  return { ...pending, pdfs: pending.pdfs.filter(entry => entry.content !== 'region').map(entry => entry.content ? pageChoice(entry) : entry) };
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

module.exports = { pdfRows, syncPdfChips, renamePdfDraft, pageChoice, restorePdfDraft, settlePdfDraft,
  setPdfPages, removePdfDraft };
