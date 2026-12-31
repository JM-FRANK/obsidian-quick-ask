const { garbled } = require('./pdf-reader');
const layout = require('./pdf-layout');
const { finishPdfPage } = require('./pdf-regions');

function pageKind(page, includeImages) {
  if (includeImages && (page.garbled ?? garbled(page.text ?? ''))) return 'image';
  return page.kind;
}

async function layoutPage(pdf, page, includeImages, signal, selectPage) {
  signal?.throwIfAborted();
  const kind = pageKind(page, includeImages);
  if (!includeImages || kind !== 'text') return { ...page, kind };
  return layout.recognizePdfPage(pdf, page, signal, selectPage?.(page));
}

function textPage(page, lines) {
  const { number, kind, text } = page;
  if (!page.regions?.length && !page.paragraphs) return { number, kind, text };
  const result = finishPdfPage(page, lines);
  return result.regions.length ? { number, kind, size: page.size, ...result } : { number, kind, text: result.text };
}

module.exports = { pageKind, layoutPage, textPage };
