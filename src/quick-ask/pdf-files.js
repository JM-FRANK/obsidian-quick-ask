const { openPdf, readPdfContent, readPdfOutline } = require('./pdf-reader');
const { createFormulaCheck } = require('./pdf-math-check');
const { shrinksImages, supportsImages } = require('./provider-compat');
const { MAX_SIDE } = require('./image-resize');
const { validateImage } = require('./images');

// pdf.js renders on white. Use the trial's rounded grayscale threshold on opaque RGBA.
function findPdfCut({ data, width, height }) {
  function blank(row) {
    const end = (row + 1) * width * 4;
    for (let i = row * width * 4; i < end; i += 4) {
      if (Math.round((299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2]) / 1000) < 200) return false;
    }
    return true;
  }

  for (const [low, high] of [[0.4, 0.6], [0.3, 0.7]]) {
    const end = Math.floor(height * high);
    let best = null;
    for (let row = Math.floor(height * low); row < end;) {
      if (!blank(row)) { row++; continue; }
      const start = row++;
      while (row < end && blank(row)) row++;
      const middle = (start + row) / 2;
      // Beyond 17 pixels (about 6 pt at 200 DPI), prefer proximity to the center.
      const score = Math.min(row - start, 17);
      const distance = Math.abs(middle - height / 2);
      if (!best || score > best.score || (score === best.score && distance <= best.distance)) {
        best = { score, distance, cut: Math.floor(middle) };
      }
    }
    if (best?.cut) return best.cut;
  }
  return null;
}

async function encode(canvas) {
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.8));
  if (blob?.type !== 'image/webp') throw new Error('PDF page WebP encoding failed');
  return validateImage(await blob.arrayBuffer(), 'page.webp');
}

async function renderPage(pdf, number, split, createCanvas, signal) {
  const page = await pdf.document.getPage(number);
  let canvas;
  try {
    signal?.throwIfAborted();
    // The default viewport includes the crop box, user unit and page rotation.
    const { width, height } = page.getViewport({ scale: 1 });
    const scale = Math.min((split ? 200 : 150) / 72, MAX_SIDE / Math.max(width, height));
    const viewport = page.getViewport({ scale });
    canvas = createCanvas();
    canvas.width = Math.min(MAX_SIDE, Math.ceil(viewport.width));
    canvas.height = Math.min(MAX_SIDE, Math.ceil(viewport.height));
    const canvasContext = canvas.getContext('2d');
    const task = page.render({ canvasContext, viewport, annotationMode: pdf.pdfjs.AnnotationMode.DISABLE });
    const cancel = () => task.cancel();
    try {
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      await task.promise;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    signal?.throwIfAborted();
    const cut = split && findPdfCut(canvasContext.getImageData(0, 0, canvas.width, canvas.height));
    if (!cut) return [{ part: null, bytes: await encode(canvas) }];

    const half = createCanvas();
    try {
      half.width = canvas.width;
      const parts = [];
      for (const [part, y, bottom] of [['top', 0, cut], ['bottom', cut, canvas.height]]) {
        half.height = bottom - y;
        half.getContext('2d').drawImage(canvas, 0, -y);
        parts.push({ part, bytes: await encode(half) });
      }
      return parts;
    } finally {
      half.width = half.height = 0;
    }
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
    page.cleanup();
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

  async function pageImages(pdf, path, number, model, signal) {
    let parts;
    try {
      parts = await renderPage(pdf, number, shrinksImages(model), createCanvas, signal);
    } catch (error) {
      signal?.throwIfAborted();
      console.error(`Quick Ask: failed to render page ${number} of ${path}`, error);
      return null;
    }
    const images = [];
    for (const { part, bytes } of parts) {
      signal?.throwIfAborted();
      const label = `${path}#page=${number}${part ? '-' + part : ''}`;
      images.push({ part, image: await storeImage(label, bytes) });
    }
    return images;
  }

  async function prepare(path, { firstAttachment = true, pages: picked = [], model, includeImages = supportsImages(model), signal } = {}) {
    const pdf = await open(path, signal);
    if (pdf.error) return pdf;
    try {
      for (const page of picked) {
        if (!Number.isSafeInteger(page) || page < 1 || page > pdf.document.numPages) return { error: 'range', page };
      }
      const full = firstAttachment ? (await readPdfContent(pdf, signal)).pages : null;
      signal?.throwIfAborted();
      const content = full ? 'full' : firstAttachment && !picked.length ? 'outline' : 'pages';
      const result = { path, totalPages: pdf.document.numPages, content, pages: [] };
      if (firstAttachment && !full) result.outline = await readPdfOutline(pdf.document);

      for (const entry of full ?? [...new Set(picked)].sort((a, b) => a - b)) {
        signal?.throwIfAborted();
        const { number, kind, text } = full ? entry : await pdf.readPage(entry);
        if (kind === 'text') {
          result.pages.push({ number, kind, text });
          continue;
        }
        signal?.throwIfAborted();
        const images = includeImages ? await pageImages(pdf, path, number, model, signal) : [];
        if (!images) return { error: 'render', page: number };
        result.pages.push({ number, kind, images });
      }
      signal?.throwIfAborted();
      return result;
    } finally {
      await pdf.release();
    }
  }
  return { prepare, open, pageImages, createSearchWorker };
}

module.exports = { createPdfFiles, findPdfCut };
