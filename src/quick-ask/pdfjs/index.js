// Obsidian's pdf.js 5.3.34. Keep document and page lifetimes inside this boundary.
const { glyphsAndRules } = require("./glyphs");
const { imageBoxes, clipped } = require("./image-boxes");

async function openDocument(bytes, loadPdfJs) {
  const pdfjs = await loadPdfJs();
  // A worker may take ownership. Buffer.slice() would still share the caller's memory.
  const source = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  const task = pdfjs.getDocument({
    data: new Uint8Array(source),
    fontExtraProperties: true,
    cMapPacked: true,
    cMapUrl: "/lib/pdfjs/cmaps/",
    standardFontDataUrl: "/lib/pdfjs/standard_fonts/",
    wasmUrl: "/lib/pdfjs/wasm/",
    iccUrl: "/lib/pdfjs/iccs/",
  });
  try {
    const document = await task.promise;
    // Reference omission can copy a page, but preserves its original items.
    const layoutInputs = new WeakMap();
    let layers;
    const canPrint = () => layers ??= sameLayers(document);
    async function withPage(number, visit) {
      const page = await document.getPage(number);
      try {
        return await visit(page);
      } finally {
        page.cleanup();
      }
    }
    return {
      totalPages: document.numPages,
      outline: onBrokenDestination => outline(document, onBrokenDestination),
      withTextPage: (number, read, forLayout) =>
        withPage(number, page => withTextPage(page, pdfjs, read, forLayout, layoutInputs)),
      pageSize: number => withPage(number, page => {
        const { width, height } = page.getViewport({ scale: 1 });
        return { width, height };
      }),
      drawBox: (number, canvas, [left, top], scale, signal) => withPage(number, page => render(page, {
        canvasContext: canvas.getContext("2d"), viewport: page.getViewport({ scale }),
        transform: [1, 0, 0, 1, -left * scale, -top * scale], annotationMode: pdfjs.AnnotationMode.DISABLE,
      }, signal, canPrint)),
      drawPage: (number, canvas, scale, maxSide, signal) =>
        withPage(number, page => drawPage(page, pdfjs, canvas, scale, maxSide, signal, canPrint)),
      renderLayout(number, layout, createCanvas, signal, checkedBoxes, items) {
        const input = layoutInputs.get(items);
        layoutInputs.delete(items);
        return withPage(number, page => renderLayout(page, pdfjs, layout, createCanvas, signal, checkedBoxes, canPrint, input));
      },
      release: () => task.destroy(),
    };
  } catch (error) {
    await task.destroy();
    if (error.name === "PasswordException") return { error: "password" };
    if (error.name !== "InvalidPDFException") throw error;
    // InvalidPDFException covers both broken PDFs and unrelated files.
    const header = source.subarray(0, 1024);
    return { error: String.fromCharCode(...header).includes("%PDF-") ? "damaged" : "not-pdf" };
  }
}

async function bookmarkPage(document, dest) {
  const target = typeof dest === "string" ? await document.getDestination(dest) : dest;
  const ref = target?.[0];
  if (ref == null) return null;
  const index = Number.isInteger(ref) ? ref : await document.getPageIndex(ref);
  if (Number.isInteger(index) && index >= 0 && index < document.numPages) return index + 1;
  return null;
}

async function outline(document, onBrokenDestination) {
  const bookmarks = await document.getOutline();
  if (!bookmarks?.length) return null;
  const entries = [];
  async function visit(items, depth) {
    for (const item of items) {
      const page = await bookmarkPage(document, item.dest).catch(onBrokenDestination);
      entries.push({ depth, title: item.title, page });
      if (item.items?.length) await visit(item.items, depth + 1);
    }
  }
  await visit(bookmarks, 0);
  return entries;
}

function mostlyInvisible({ fnArray, argsArray }, ops) {
  const stack = [];
  let mode = 0;
  let balance = 0;
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i];
    const args = argsArray[i];
    if (op === ops.save || op === ops.paintFormXObjectBegin) stack.push(mode);
    else if (op === ops.restore || op === ops.paintFormXObjectEnd) mode = stack.pop() ?? 0;
    else if (op === ops.setTextRenderingMode) mode = args[0] ?? args;
    else if (op === ops.showText) {
      // Numeric spacing adjustments are not glyphs.
      for (const glyph of args[0]) {
        if (glyph && typeof glyph === "object") balance += mode === 3 ? 1 : -1;
      }
    }
  }
  return balance > 0;
}

// The operator list can arrive before the browser has loaded its fonts.
// pdf.js waits for them in the same way before it draws a page.
function loadedFonts({ commonObjs }, { fnArray, argsArray }, { setFont }) {
  const ids = new Set(argsArray.filter((_, i) => fnArray[i] === setFont).map(([id]) => id));
  return Promise.all(Array.from(ids, id => new Promise(resolve => { commonObjs.get(id, resolve); })));
}

// Text items are already plain records (str, hasEOL, fontName, transform,
// width, height, dir). Operators and font objects stay inside this visit.
async function withTextPage(page, { OPS, AnnotationMode, normalizeUnicode }, read, forLayout, layoutInputs) {
  const content = await page.getTextContent();
  const { items } = content;
  let operators, fonts, drawing;
  const getOperators = () => operators ??= page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const getFont = id => page.commonObjs.has(id) ? page.commonObjs.get(id) : null;
  async function loadFonts() {
    const list = await getOperators();
    await (fonts ??= loadedFonts(page, list, OPS));
    return list;
  }
  async function readGlyphs() {
    return drawing ??= glyphsAndRules(await loadFonts(), getFont, OPS, normalizeUnicode, page.view);
  }
  const result = await read({
    items,
    async clippedGlyphs() {
      if (!page.view) return;
      const { fnArray } = await getOperators();
      if (!fnArray.some(op => op === OPS.clip || op === OPS.eoClip
          || op === OPS.paintFormXObjectBegin || op === OPS.beginGroup)) return;
      return { glyphs: (await readGlyphs()).glyphs, left: page.view[0] };
    },
    mostlyInvisible: async () => mostlyInvisible(await getOperators(), OPS),
    async fontNames(ids) {
      await loadFonts();
      const names = new Map();
      for (const id of ids) {
        const name = getFont(id)?.name;
        if (name) names.set(id, name.replace(/^[A-Z]{6}\+/, ""));
      }
      return names;
    },
    glyphsAndRules: readGlyphs,
  });
  if (forLayout?.(result)) {
    try {
      const images = operators && imageBoxes(await operators, OPS, page.getViewport({ scale: 1 }));
      layoutInputs.set(items, { content, images });
    } catch {
      // Retry in the layout visit so failures still use its error handling.
    }
  }
  return result;
}

async function sameLayers(document) {
  try {
    const [display, print] = await Promise.all(["display", "print"].map(async intent =>
      (await document.getOptionalContentConfig({ intent })).getHash()));
    return typeof display === "string" && display === print;
  } catch {
    return false;
  }
}

async function render(page, options, signal, canPrint) {
  signal?.throwIfAborted();
  const print = await canPrint();
  signal?.throwIfAborted();
  const task = page.render(print ? { ...options, intent: "print" } : options);
  // Print skips animation frames. Give input a turn between drawing chunks.
  let timer;
  if (print) task.onContinue = go => { timer = setTimeout(go, 0); };
  const cancel = () => {
    clearTimeout(timer);
    task.cancel();
  };
  try {
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    await task.promise;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
  signal?.throwIfAborted();
}

async function drawPage(page, pdfjs, canvas, scale, maxSide, signal, canPrint) {
  signal?.throwIfAborted();
  // The default viewport includes the crop box, user unit and page rotation.
  const { width, height } = page.getViewport({ scale: 1 });
  scale = Math.min(scale, maxSide / Math.max(width, height));
  const viewport = page.getViewport({ scale });
  canvas.width = Math.min(maxSide, Math.ceil(viewport.width));
  canvas.height = Math.min(maxSide, Math.ceil(viewport.height));
  const canvasContext = canvas.getContext("2d");
  await render(page, { canvasContext, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE }, signal, canPrint);
  return scale;
}

// Keep the real page as the receiver. Only 008 sees this drawing interface.
async function renderLayout(page, pdfjs, layout, createCanvas, signal, checkedBoxes, canPrint, saved) {
  signal?.throwIfAborted();
  const drawing = {
    getViewport: options => page.getViewport(options),
    getTextContent: async () => saved?.content ?? page.getTextContent(),
    get commonObjs() { return page.commonObjs; },
    render: options => ({ promise: render(page, options, signal, canPrint) }),
  };
  const input = await layout.renderPage(drawing, { createCanvas });
  signal?.throwIfAborted();
  const operators = saved?.images ? null : await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });
  signal?.throwIfAborted();
  const viewport = page.getViewport({ scale: 1 });
  input.images = saved?.images ?? imageBoxes(operators, pdfjs.OPS, viewport);
  input.checkedBoxes = checkedBoxes?.map(box => clipped(viewport.transform, box, [0, 0, viewport.width, viewport.height]));
  return input;
}

module.exports = { openDocument, viewer: require("./viewer") };
