const { pdfSelection } = require("./pdf-input");
const { selectionPages } = require("./pdf-pages");

function screenshotState(item, pdfs, named) {
  if (named) return item.images?.length ? 'attached' : 'none';
  if (pdfs?.some(pdf => {
    if (pdf.content !== 'region' || pdf.path !== item.path) return false;
    const number = pdf.pages[0].number ?? pdf.pages[0];
    return number >= item.page && number <= (item.endPage ?? item.page);
  })) return 'attached';
  return 'none';
}

// Display-only snapshots: never parse Context XML or reread a changed Vault file.
function selectionSnapshots(additions, pdfs) {
  const items = Array.isArray(additions) ? additions : [];
  const named = items.some(item => item?.kind === 'selection' && item.page != null && item.images);
  return items
    .filter(item => item?.kind === "selection" && typeof item.text === "string" && item.text.length > 0)
    .map(item => item.page != null ? { ...pdfSelection(item),
      ...(item.spans && { screenshotState: screenshotState(item, pdfs, named) }) } : { path: typeof item.path === "string" ? item.path : "", text: item.text });
}

function submissionSelections(submission) {
  return selectionSnapshots(submission.additions ??
    (submission.pending?.selections ?? []).map(selection => ({ ...selection, kind: "selection" })));
}

// What stands beside a PDF selection, staged or sent: its pages, and whether
// screenshots of the formulas, tables or figures it touches come along.
const SCREENSHOT_NOTES = { preparing: "pdf.reading", attached: "selection.withImage" };
function selectionNote(selection, translate) {
  const pages = selectionPages(selection, translate);
  const error = selection.screenshotState?.error;
  const note = error ? "selection." + error : SCREENSHOT_NOTES[selection.screenshotState];
  return pages && note ? `${pages} · ${translate(note)}` : pages;
}

module.exports = { selectionSnapshots, submissionSelections, selectionNote };
