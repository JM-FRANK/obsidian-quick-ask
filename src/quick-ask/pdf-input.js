const PDF_IMAGE_TOKENS = 2500;

// A replacement can reuse the display path. Only storedPath is readable.
function pageImageKey({ path, sha256 }) {
  return JSON.stringify([path, sha256]);
}

function pageReference(number, part) {
  return 'p' + number + (part ? '-' + part : '');
}

function pdfImages(pdfs = []) {
  return pdfs.flatMap(({ path, pages }) => pages.flatMap(({ number, images }) =>
    (images ?? []).flatMap(({ part, image }) => image ? [{ path, reference: pageReference(number, part), image,
      tokens: part ? PDF_IMAGE_TOKENS / 2 : PDF_IMAGE_TOKENS }] : [])));
}

function pdfSummary({ path, content, pages }) {
  return { path, content, pages: pages.map(page => page.number) };
}

function pdfDetails(pdf) {
  return { ...pdfSummary(pdf), totalPages: pdf.totalPages };
}

function pdfSelection({ path, text, page, endPage }) {
  return { path, text, page, ...(endPage != null && { endPage }) };
}

function renamePdfSelections(items, from, to, moved = new Map()) {
  // A restored retry and the editable draft share selection identities.
  return items.map(item => {
    if (item.page == null || item.path !== from) return item;
    if (!moved.has(item)) moved.set(item, { ...item, path: to });
    return moved.get(item);
  });
}

// Keep the caller's prepared images lazy until the request has passed selection.
function orderedPdfs(pdfs, includeImages) {
  return pdfs.map(({ path, totalPages, content, outline, pages }) => ({
    path, totalPages, content, ...(outline !== undefined && { outline }),
    pages: pages.map(page => page.kind === 'text'
      ? { number: page.number, kind: page.kind, text: page.text }
      : { number: page.number, kind: page.kind, images: !includeImages ? [] : [...page.images].sort((a, b) => Number(a.part === 'bottom') - Number(b.part === 'bottom')) })
      .sort((a, b) => a.number - b.number),
  }));
}

module.exports = { PDF_IMAGE_TOKENS, pageImageKey, pageReference, pdfImages, pdfSummary, pdfDetails, pdfSelection, renamePdfSelections, orderedPdfs };
