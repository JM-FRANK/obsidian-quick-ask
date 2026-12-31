const { MAX_SIDE } = require('./image-resize');
const PDF_IMAGE_TOKENS = 2500;
const DEFAULT_REGIONS = 50;

// A replacement can reuse the display path. Only storedPath is readable.
function pageImageKey({ path, sha256 }) {
  return JSON.stringify([path, sha256]);
}

function pageSize({ width, height }) {
  return [width, height].map(n => Math.round(n * 100) / 100);
}

function pageReference(number, part) {
  return 'p' + number + (part ? '-' + part : '');
}

function regionRaster([left, top, right, bottom], dpi) {
  const width = right - left, height = bottom - top;
  const scale = Math.min(dpi / 72, MAX_SIDE / Math.max(width, height));
  return { scale, width: Math.min(MAX_SIDE, Math.ceil(width * scale)), height: Math.min(MAX_SIDE, Math.ceil(height * scale)) };
}

function regionTokens(box, { width, height } = regionRaster(box, 150)) {
  return Math.min(PDF_IMAGE_TOKENS, Math.ceil(width / 32) * Math.ceil(height / 32) * 1.2);
}

function imageLabel(path, reference, box, size) {
  const label = path + ' ' + reference;
  if (!box || !size) return label;
  const percent = box.map((n, i) => (100 * n / size[i % 2]).toFixed(1));
  return label + ' box=[' + percent.join(', ') + ']';
}

function pdfImageParts(pdfs = []) {
  return pdfs.flatMap(({ path, pages }) => pages.flatMap(({ number, images, regions, size }) => {
    if (!images?.length) return [];
    const boxes = new Map(regions?.map(({ id, box }) => [id, box]));
    return images.map(({ part, image }) => {
      const reference = pageReference(number, part), box = boxes.get(part);
      return { path, reference, image, label: imageLabel(path, reference, box, size),
        tokens: box ? regionTokens(box) : part ? PDF_IMAGE_TOKENS / 2 : PDF_IMAGE_TOKENS };
    });
  }));
}

function pdfImages(pdfs) {
  return pdfImageParts(pdfs).filter(entry => entry.image);
}

function pdfSummary({ path, content, pages }) {
  return { path, content, pages: pages.map(page => page.number) };
}

function pdfDetails(pdf) {
  return { ...pdfSummary(pdf), totalPages: pdf.totalPages };
}

function pdfSelection({ path, text, page, endPage, spans, before, after }) {
  return { path, text, page, ...(endPage != null && { endPage }), ...(spans && { spans }),
    ...(before !== undefined && { before, after }) };
}

function renamePdfSelections(items, from, to, moved = new Map()) {
  // A restored retry and the editable draft share selection identities.
  return items.map(item => {
    if (item.page == null || item.path !== from) return item;
    if (!moved.has(item)) moved.set(item, { ...item, path: to });
    return moved.get(item);
  });
}

// Keep prepared bytes lazy. Only these page fields belong in history.
function preparedPage({ number, kind, text, size, regions, marks, images }, includeImages) {
  const page = { number, kind };
  if (kind === 'text') page.text = text;
  if (includeImages && regions?.length) {
    if (size) page.size = size;
    page.regions = regions.map(({ id, box }) => ({ id, box: box.map(n => Number(n.toFixed(2))) }));
    if (kind === 'text') page.marks = marks.map(({ at, region, type, labels }) => ({ at, region, type, labels }));
    if (images?.length) page.images = images;
  } else if (kind === 'image') {
    page.images = !includeImages ? [] : [...images].sort((a, b) => Number(a.part === 'bottom') - Number(b.part === 'bottom'));
  }
  return page;
}

function orderedPdfs(pdfs, includeImages) {
  // Selection crops come after the page bodies, even on a restored retry.
  const bodies = pdfs.filter(pdf => pdf.content !== 'region');
  const ordered = includeImages ? bodies.concat(pdfs.filter(pdf => pdf.content === 'region')) : bodies;
  return ordered.map(({ path, totalPages, content, outline, pages }) => ({
    path, totalPages, content, ...(outline !== undefined && { outline }),
    pages: pages.map(page => preparedPage(page, includeImages)).sort((a, b) => a.number - b.number),
  }));
}

module.exports = { PDF_IMAGE_TOKENS, DEFAULT_REGIONS, regionRaster, regionTokens, pageImageKey, pageSize, pageReference, pdfImageParts, pdfImages, pdfSummary, pdfDetails, pdfSelection, renamePdfSelections, orderedPdfs };
