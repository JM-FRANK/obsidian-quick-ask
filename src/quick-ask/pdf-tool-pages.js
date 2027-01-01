const { nextPdfPage } = require('./pdf-reader');
const { numberPage, pageNumbers } = require('./pdf-region-index');
const { estimateText } = require('./tokens');
const { PDF_IMAGE_TOKENS, pageImageKey, pageSize, regionTokens, regionRaster } = require('./pdf-input');
const { renderPdfResult, renderPdfPage, renderPdfText, renderUnreadPages } = require('./prompt-renderer');
const { layoutPage, textPage, pageKind } = require('./pdf-page');

const unavailable = 'PDF unavailable or not authorized in this session.';
const exhausted = 'Context space exhausted; cannot read PDF pages.';
const regionExhausted = 'Context space exhausted; cannot read the PDF region.';
const tooMany = 'PDF read failed. This question would exceed 100 images or 45 MB of base64 image data.';

// Search retains only the original strings. Share in-flight extraction, but
// never keep a book's worth of PDF text items or canvases for later reads.
async function openBook(files, path, includeImages, signal) {
  const pdf = await files.open(path, signal);
  if (pdf.error) return pdf;
  const pending = new Map(), originals = new Map(), pages = new Map();
  function extract(number) {
    if (!pending.has(number)) pending.set(number, pdf.readPage(number).then(page => {
      originals.set(number, page.kind === 'text' ? page.text : '');
      // Retain finished pages only. Never save text items for a future read.
      const kind = pageKind(page, includeImages);
      if (kind === 'image') pages.set(number, { number, kind });
      else if (!includeImages) pages.set(number, { number, kind, text: page.text });
      else if (!page.items) pages.set(number, page);
      return page;
    }).finally(() => pending.delete(number)));
    return pending.get(number);
  }
  return {
    totalPages: pdf.totalPages,
    release: () => pdf.release(),
    async text(number) {
      if (!originals.has(number)) await extract(number);
      return originals.get(number);
    },
    async page(number, signal) {
      if (pages.has(number)) return pages.get(number);
      const raw = await extract(number);
      if (pages.has(number)) return pages.get(number);
      let layout;
      try {
        layout = await layoutPage(pdf, raw, includeImages, signal);
      } catch (error) {
        signal?.throwIfAborted();
        console.warn('Quick Ask: PDF layout failed on page ' + number, error);
        layout = { number, kind: 'image' };
      }
      const page = layout.kind === 'text' ? textPage(layout) : { number, kind: 'image' };
      pages.set(number, page);
      return page;
    },
    pageSize: number => pdf.pageSize(number),
    boxImage: (number, region, raster) => files.boxImage(pdf, path, number, region, raster, signal),
    images: (number, signal) => files.pageImages(pdf, path, number, signal),
    regions: (number, regions, selection) => files.regionImages(pdf, path, number, regions,
      selection ? selection.signal : signal, selection),
  };
}

// Price a tool page before rendering. Planned parts need only their IDs.
function pdfPageTokens(page, includeImages = true) {
  if (page.kind === 'image' && !page.regions) {
    return includeImages ? PDF_IMAGE_TOKENS : estimateText(renderPdfPage(page, includeImages));
  }
  const text = page.kind === 'text' ? estimateText(renderPdfText(page, includeImages)) : 0;
  const attached = new Set(page.images?.filter(entry => !entry.referenceOnly).map(entry => entry.part));
  return text + (page.regions ?? []).reduce((sum, { id, box }) => sum + (attached.has(id) ? regionTokens(box) : 0), 0);
}

// A familiar label is only a candidate for reuse. Check the actual
// stored bytes before charging the page or committing a reference.
function planRegions(page, label, turn, labels) {
  const regions = [], planned = [];
  let slots = page.regions?.length ? turn.regionSlots() : 0;
  for (const region of page.regions ?? []) {
    if (region.treatment !== 'image') continue;
    const referenceOnly = labels.has(label + '-' + region.id);
    if (!referenceOnly && !slots) continue;
    if (!referenceOnly) slots--;
    regions.push(region);
    planned.push({ part: region.id, referenceOnly });
  }
  return { regions, planned };
}

function outOfRange(totalPages) {
  return `Page out of range. This PDF has ${totalPages} ${totalPages === 1 ? 'page' : 'pages'}.`;
}

async function readPages(book, { path, from, to, as = 'text' }, options) {
  const { includeImages, signal, claim, refund, turn, active, labels } = options;
  const { totalPages } = book;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to > totalPages)
    return { ok: false, output: outOfRange(totalPages) };
  if (as !== 'text' && as !== 'image') return { ok: false, output: unavailable };
  const pages = [];
  let tokens = 0, unreadReason;
  for (let number = from; number <= to; number++) {
    if (number > from) await nextPdfPage(signal);
    signal?.throwIfAborted();
    let page = as === 'text' ? await book.page(number, signal) : null;
    const scan = page?.kind !== 'text' || (!page.marks?.length && !page.text.trim());
    if (scan) page = { number, kind: 'image', images: [] };
    else {
      const known = options.pageRegions?.(path, number);
      page = numberPage(page, pageNumbers([], known), path, known);
    }
    const label = path + '#page=' + number;
    const { regions, planned } = planRegions(page, label, turn, labels);
    const wholePage = scan && includeImages;
    const known = wholePage && (labels.has(label) || labels.has(label + '-top'));
    // The page allowance counts content. The context also pays for the
    // envelope once and the page tags even when an image is reused.
    const plannedPage = wholePage ? { ...page, images: [{ part: null }] }
      : planned.length ? { ...page, images: planned } : page;
    const rendered = pages.length ? renderPdfPage(plannedPage, includeImages)
      : renderPdfResult({ path, totalPages, content: 'pages', pages: [plannedPage] }, null, includeImages);
    const markup = estimateText(rendered) - (wholePage ? 0 : scan ? pdfPageTokens(page, false)
      : estimateText(renderPdfText(plannedPage, includeImages)));
    const fits = cost => (!pages.length || tokens + cost <= 20000)
      && claim(known ? 0 : cost, wholePage && !known ? label : null, markup);
    let cost = pdfPageTokens(plannedPage, includeImages);
    if (!fits(cost)) break;
    signal?.throwIfAborted();
    const room = wholePage && (known || turn.regionSlots(true));
    // Crops are accepted one at a time. A whole page is accepted atomically below.
    const restore = regions.length ? turn.pdfCheckpoint() : null;
    let images;
    if (room || regions.length) {
      try {
        images = wholePage ? await book.images(number, signal) : await book.regions(number, regions, {
          signal,
          canRender: id => turn.regionSlots() > 0 || labels.has(label + '-' + id),
          accept: image => turn.acceptRegion(image, false, active),
        });
      } catch (error) {
        signal?.throwIfAborted();
        console.warn('Quick Ask: PDF screenshot failed on page ' + number, error);
      }
      signal?.throwIfAborted();
      if (!images || (wholePage && !images.length)) {
        restore?.();
        refund();
        unreadReason = wholePage ? 'render' : 'screenshot';
        if (!pages.length) return { ok: false, path, output: renderUnreadPages(number, to, unreadReason) };
        break;
      }
    }
    if (wholePage) {
      // An older whole page or split pair may share the page number
      // without sharing any bytes. Reprice before reserving image slots.
      if (known && images.some(({ image }) => !active.has(pageImageKey(image)))) {
        refund();
        if (!claim(cost + markup)) break;
      }
      if (!room || !turn.acceptPages(images)) {
        refund();
        if (pages.length) break;
        return { ok: false, path, output: tooMany, status: 'limit' };
      }
      page.images = images;
    } else if (regions.length) {
      if (images.length) page = { ...page, images };
      // Encoded sizes and reuse can change the actual selection.
      const actual = pdfPageTokens({ ...page, images: images.map(({ part, image }) =>
        ({ part, referenceOnly: active.has(pageImageKey(image)) })) });
      if (cost !== actual) {
        refund();
        if (!fits(actual)) { restore(); break; }
        cost = actual;
      }
    }
    pages.push(page);
    tokens += cost;
    if (tokens >= 20000) break;
  }
  if (!pages.length) return { ok: false, path, output: exhausted, status: 'context' };
  const pdf = { path, totalPages, content: 'pages', pages };
  return { ok: true, path, pdf, ...(pages.at(-1).number < to && { unreadTo: to }), ...(unreadReason && { unreadReason }) };
}

const invalidBox = 'Give a nonempty box within 0 to 100, ordered left, top, right, bottom.';

function lookupRegion({ path, region, page, box }, question) {
  const match = typeof region === 'string' && /^p([1-9]\d*)-(r[1-9]\d*)$/.exec(region);
  const number = match ? Number(match[1]) : undefined;
  // Models often repeat the page of a region ID.
  if (region == null || box != null || (page != null && page !== number)) {
    if (region != null || page == null || box == null)
      return { error: 'Give either a region ID, or a page and a box.' };
    if (!Array.isArray(box) || box.length !== 4 || !box.every(n => Number.isFinite(n) && n >= 0 && n <= 100)
        || !(box[0] < box[2] && box[1] < box[3])) return { error: invalidBox };
    return { number: page, percent: box };
  }
  if (!match || !Number.isSafeInteger(number)) return;
  const id = match[2];
  const found = question.pdfRegion?.(path, number, id);
  if (found) return { number, id, ...found };
}

async function readRegion(book, { path }, { number, id, box, percent, type, labels: captions }, options) {
  const { turn, active, labels, claim, refund, signal } = options;
  const failure = (output, status) => ({ ok: false, path, output, status });
  let raster;
  if (!Number.isSafeInteger(number) || number < 1 || number > book.totalPages)
    return failure(outOfRange(book.totalPages));
  const dimensions = await book.pageSize(number);
  signal?.throwIfAborted();
  if (percent) {
    const { width, height } = dimensions;
    box = percent.map((n, i) => Math.round(n * (i % 2 ? height : width)) / 100);
    if (!(box[0] < box[2] && box[1] < box[3])) return failure(invalidBox);
    id = pageNumbers([], options.pageRegions(path, number))(box);
    raster = regionRaster(box, 200);
  }
  const known = labels.has(path + '#page=' + number + '-' + id);
  if (!known && !turn.regionSlots(true)) return failure(tooMany, 'limit');
  const page = { number, kind: 'image', size: pageSize(dimensions), regions: [{ id, box }], images: [{ part: id }] };
  const pdf = { path, totalPages: book.totalPages, content: 'region', pages: [page] };
  const markup = estimateText(renderPdfResult(pdf));
  const cost = markup + regionTokens(box, raster);
  if (!claim(known ? markup : cost)) return failure(regionExhausted, 'context');
  let image;
  try {
    image = raster ? await book.boxImage(number, { id, box }, raster)
      : (await book.regions(number, [{ id, box }]))?.[0]?.image;
  } catch (error) {
    signal?.throwIfAborted();
    console.error('Quick Ask: PDF screenshot failed on page ' + number, error);
  }
  signal?.throwIfAborted();
  if (!image) return failure(`The screenshot on page ${number} failed. Call read-pdf-pages with as "image" for that page.`);
  if (known && !active.has(pageImageKey(image))) {
    refund();
    if (!claim(cost)) return failure(regionExhausted, 'context');
  }
  if (!turn.acceptRegion(image, true, active)) return failure(tooMany, 'limit');
  page.images[0].image = image;
  return { ok: true, path, region: { page: number, region: `p${number}-${id}`, type, labels: captions }, pdf };
}

module.exports = { openBook, readPages, lookupRegion, readRegion, pdfPageTokens, unavailable, exhausted, regionExhausted };
