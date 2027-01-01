const { prepareSelectionImages, selectionPlan } = require('./pdf-selection-images');
const { numberPage, pageNumbers } = require('./pdf-region-index');
const { openPdf, nextPdfPage, readPdfContent, readPdfOutline } = require('./pdf-reader');
const { resolveTableLabels } = require('./pdf-regions');
const { omitPdfReferences } = require('./pdf-text');
const { layoutPage, textPage, pageKind } = require('./pdf-page');
const { createFormulaCheck } = require('./pdf-math-check');
const { supportsImages } = require('./provider-compat');
const { DEFAULT_REGIONS } = require('./pdf-input');
const { pageFrame, drawRuler } = require('./pdf-ruler');
const { MAX_SIDE } = require('./image-resize');
const { validateImage } = require('./images');

async function encode(canvas) {
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.8));
  if (blob?.type !== 'image/webp') throw new Error('PDF page WebP encoding failed');
  return validateImage(await blob.arrayBuffer(), 'page.webp');
}

async function renderPage(pdf, number, createCanvas, signal, crop) {
  signal?.throwIfAborted();
  const canvas = createCanvas();
  try {
    const frame = crop ? null : pageFrame(await pdf.pageSize(number));
    const scale = await pdf.drawPage(number, canvas, 150 / 72, frame?.side ?? MAX_SIDE, signal);
    if (crop) return await crop(canvas, scale);
    const framed = createCanvas();
    try {
      drawRuler(framed, canvas, frame.margin);
      return await encode(framed);
    } finally {
      framed.width = framed.height = 0;
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function createPdfFiles({ readBinary, loadPdfJs, loadMathJax, createCanvas, storeImage, createSearchWorker }) {
  const check = createFormulaCheck(loadMathJax);
  async function open(path, signal) {
    signal?.throwIfAborted();
    let bytes;
    try {
      bytes = await readBinary(path);
    } catch (error) {
      if (error.code === 'ENOENT') return { error: 'missing' };
      throw error;
    }
    if (!bytes) return { error: 'missing' };
    signal?.throwIfAborted();
    return openPdf(bytes, loadPdfJs, check);
  }

  async function pageImages(pdf, path, number, signal) {
    let bytes;
    try {
      bytes = await renderPage(pdf, number, createCanvas, signal);
    } catch (error) {
      signal?.throwIfAborted();
      console.error(`Quick Ask: failed to render page ${number} of ${path}`, error);
      return null;
    }
    signal?.throwIfAborted();
    return [{ part: null, image: await storeImage(path + '#page=' + number, bytes) }];
  }

  async function storeCrop(canvas, path, number, id, signal) {
    const bytes = await encode(canvas);
    signal?.throwIfAborted();
    const image = await storeImage(path + '#page=' + number + '-' + id, bytes);
    signal?.throwIfAborted();
    if (!image) throw new Error('PDF region image was not stored');
    return image;
  }

  // Clip at render time so a small box on a large sheet still gets 200 DPI.
  async function boxImage(pdf, path, number, { id, box }, raster, signal) {
    const canvas = createCanvas();
    try {
      canvas.width = raster.width;
      canvas.height = raster.height;
      await pdf.drawBox(number, canvas, box, raster.scale, signal);
      return await storeCrop(canvas, path, number, id, signal);
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  // Use the same capped 150 DPI page for automatic and explicit crops.
  // Keep only the page and one reusable crop canvas alive at a time.
  async function regionImages(pdf, path, number, regions, signal, selection) {
    if (!regions.length) return [];
    return renderPage(pdf, number, createCanvas, signal, async (canvas, scale) => {
      const crop = createCanvas(), images = [];
      try {
        for (const { id, box: [left, top, right, bottom] } of regions) {
          signal?.throwIfAborted();
          if (selection && !selection.canRender(id)) continue;
          const x = Math.floor(left * scale), y = Math.floor(top * scale);
          const width = Math.min(canvas.width, Math.ceil(right * scale)) - x;
          const height = Math.min(canvas.height, Math.ceil(bottom * scale)) - y;
          if (width <= 0 || height <= 0) throw new Error('PDF region outside page');
          crop.width = width;
          crop.height = height;
          crop.getContext('2d').drawImage(canvas, -x, -y);
          const image = await storeCrop(crop, path, number, id, signal);
          if (!selection || selection.accept(image)) images.push({ part: id, image });
        }
        return images;
      } finally {
        crop.width = crop.height = 0;
      }
    });
  }

  async function prepare(path, { firstAttachment = true, pages: picked = [], selections, pendingSelections, pageRegions, model, includeImages = supportsImages(model), signal } = {}) {
    const pdf = await open(path, signal);
    if (pdf.error) return pdf;
    try {
      if (selections?.length && includeImages)
        return await prepareSelectionImages(pdf, path, selectionPlan(selections, path, pageRegions), regionImages, signal);
      for (const page of picked) {
        if (!Number.isSafeInteger(page) || page < 1 || page > pdf.totalPages) return { error: 'range', page };
      }
      const forLayout = page => includeImages && pageKind(page, includeImages) === 'text';
      const full = firstAttachment ? (await readPdfContent(pdf, signal, forLayout)).pages : null;
      signal?.throwIfAborted();
      const content = full ? 'full' : firstAttachment && !picked.length ? 'outline' : 'pages';
      const result = { path, totalPages: pdf.totalPages, content, pages: [] };
      if (firstAttachment && !full) result.outline = await readPdfOutline(pdf);

      // Only share work within this open document. A later selection
      // must validate and recognize its own copy of the file.
      const shared = full && includeImages && pendingSelections?.();
      const plan = shared && selectionPlan(shared.selections, path, pageRegions);
      let recognized = false, reason;
      const failedPages = [];
      async function analyze(page) {
        try {
          const result = await layoutPage(pdf, page, includeImages, signal, plan?.select);
          if (includeImages && result.kind === 'text') recognized = true;
          return result;
        } catch (error) {
          signal?.throwIfAborted();
          console.warn('Quick Ask: PDF layout failed on page ' + page.number, error);
          reason ??= String(error?.message || error);
          return { ...page, kind: 'image', layoutFailed: true };
        }
      }
      if (full && includeImages) {
        for (const [i, page] of full.entries()) {
          if (i) await nextPdfPage(signal);
          full[i] = await analyze(page);
        }
        signal?.throwIfAborted();
        resolveTableLabels(full);
        if (reason && !recognized) return { error: 'recognition', reason };
      }
      const visible = full && includeImages ? omitPdfReferences(full) : null;
      let remaining = DEFAULT_REGIONS;
      const entries = full ?? [...new Set(picked)].sort((a, b) => a - b);
      for (const [i, entry] of entries.entries()) {
        signal?.throwIfAborted();
        if (i && (!full || (includeImages && (entry.kind === 'image' || entry.regions?.length)))) await nextPdfPage(signal);
        const page = full ? entry : await analyze(await pdf.readPage(entry, forLayout));
        const { number, kind } = page;
        if (kind === 'text') {
          const text = textPage(page, visible?.[i]);
          const known = pageRegions?.(path, number);
          // A selection can still reference a box omitted from the text.
          const shown = new Set(text.regions?.map(r => r.id));
          const omitted = page.regions?.filter(r => !shown.has(r.id)) ?? [];
          const prepared = known ? numberPage(text, pageNumbers(omitted, known), path, full ? undefined : known) : text;
          const regions = prepared.regions?.filter(r => r.treatment === 'image').slice(0, remaining) ?? [];
          try {
            const images = await regionImages(pdf, path, number, regions, signal);
            remaining -= images.length;
            result.pages.push(images.length ? { ...prepared, images } : prepared);
          } catch (error) {
            signal?.throwIfAborted();
            console.warn('Quick Ask: PDF screenshot failed on page ' + number, error);
            return { error: 'screenshot', page: number };
          }
          continue;
        }
        // Wait until we know that at least one text page succeeded.
        if (page.layoutFailed) {
          const fallback = { number, kind };
          failedPages.push(fallback);
          result.pages.push(fallback);
          continue;
        }
        const images = includeImages ? await pageImages(pdf, path, number, signal) : [];
        if (!images) return { error: 'render', page: number };
        result.pages.push({ number, kind, images });
      }
      signal?.throwIfAborted();
      if (failedPages.length && !recognized) return { error: 'recognition', reason };
      for (const page of failedPages) {
        page.images = await pageImages(pdf, path, page.number, signal);
        if (!page.images) return { error: 'render', page: page.number };
      }
      if (plan && !shared.signal.aborted) {
        try {
          result.selectionImages = await prepareSelectionImages(pdf, path, plan, regionImages, shared.signal);
        } catch (error) {
          if (!shared.signal.aborted) throw error;
        }
      }
      signal?.throwIfAborted();
      return result;
    } finally {
      await pdf.release();
    }
  }
  return { prepare, open, pageImages, regionImages, boxImage, createSearchWorker };
}

module.exports = { createPdfFiles };
