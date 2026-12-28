// The page field of a long PDF: physical page numbers, counted from 1.
// NFKC folds full-width digits, commas, hyphens and tildes to ASCII.
function parsePageRange(input, totalPages) {
  const text = String(input ?? '').normalize('NFKC').trim();
  const pages = new Set();
  if (!text) return { pages: [] };
  const parts = text.split(/[,、]/).map(part => part.trim()).filter(Boolean);
  if (!parts.length) return { error: true };
  for (const part of parts) {
    const match = /^(\d+)(?:\s*[-–~〜]\s*(\d+))?$/.exec(part);
    if (!match) return { error: true };
    const from = Number(match[1]), to = Number(match[2] ?? match[1]);
    if (from < 1 || to < from || to > totalPages) return { error: true };
    for (let page = from; page <= to; page++) pages.add(page);
  }
  return { pages: [...pages].sort((a, b) => a - b) };
}

// Consecutive pages as [first, last] runs.
function pageRuns(pages) {
  const runs = [];
  for (const page of [...pages].sort((a, b) => a - b)) {
    const run = runs.at(-1);
    if (run && page <= run[1] + 1) run[1] = page;
    else runs.push([page, page]);
  }
  return runs;
}

const runLabel = ([from, to]) => from === to ? String(from) : `${from}–${to}`;
const formatPageList = (pages, separator = ', ') => pageRuns(pages).map(runLabel).join(separator);

// The page label of a PDF selection, or null for a note selection.
const selectionPages = ({ page, endPage }, translate) => page == null ? null
  : translate(endPage == null ? 'pdf.sourcePage' : 'pdf.sourcePages', { pages: runLabel([page, endPage ?? page]) });

module.exports = { parsePageRange, pageRuns, runLabel, formatPageList, selectionPages };
