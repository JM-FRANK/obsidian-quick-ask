const { pdfItemLines, joinPdfLines, omitPdfReferences } = require("./pdf-text");
const { formulaItems } = require("./pdf-math-items");
const { estimateText } = require("./tokens");
const { PDF_IMAGE_TOKENS } = require("./pdf-input");

async function openPdf(bytes, loadPdfJs, check) {
  const pdfjs = await loadPdfJs();
  // A worker may take ownership. Buffer.slice() would still share the caller's memory.
  const source = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  const task = pdfjs.getDocument({ data: new Uint8Array(source), fontExtraProperties: true });
  try {
    const document = await task.promise;
    const fonts = new Map();
    return {
      document,
      pdfjs,
      readPage: number => readPage(document, number, pdfjs, fonts, check),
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

function pdfItemText(items) {
  return items.map(item => item.str + (item.hasEOL ? "\n" : "")).join("");
}

async function readPage(document, number, pdfjs, fonts, check) {
  const { OPS, AnnotationMode } = pdfjs;
  const page = await document.getPage(number);
  try {
    const { items } = await page.getTextContent();
    const tokens = estimateText(pdfItemText(items));
    let operators;
    const getOperators = () => operators ??= page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
    const image = tokens < 100 || (tokens < 300 && mostlyInvisible(await getOperators(), OPS));
    let display = items;
    if (!image && check) {
      try {
        display = await formulaItems(page, items, fonts, getOperators, pdfjs, check);
      } catch (error) {
        console.warn("Quick Ask: could not read PDF formula positions", error);
      }
    }
    const lines = pdfItemLines(items, display);
    return { number, items, lines, text: joinPdfLines(lines), tokens, kind: image ? "image" : "text" };
  } finally {
    page.cleanup();
  }
}

async function readPdfContent(pdf, signal) {
  const pages = [];
  let tokens = 0;
  for (let n = 1; n <= pdf.document.numPages; n++) {
    signal?.throwIfAborted();
    const page = await pdf.readPage(n);
    tokens += page.kind === "image" ? PDF_IMAGE_TOKENS : page.tokens;
    if (tokens > 50000) return { content: "outline", tokens };
    pages.push(page);
  }
  const visible = omitPdfReferences(pages);
  for (const [i, page] of pages.entries()) {
    if (visible[i] !== page.lines) pages[i] = { ...page, text: joinPdfLines(visible[i], page) };
  }
  return { content: "full", tokens, pages };
}

async function bookmarkPage(document, dest) {
  try {
    const target = typeof dest === "string" ? await document.getDestination(dest) : dest;
    const ref = target?.[0];
    if (ref == null) return null;
    const index = Number.isInteger(ref) ? ref : await document.getPageIndex(ref);
    if (Number.isInteger(index) && index >= 0 && index < document.numPages) return index + 1;
  } catch {
    // A broken destination does not invalidate the title or its children.
  }
  return null;
}

async function readPdfOutline(document) {
  const bookmarks = await document.getOutline();
  if (!bookmarks?.length) return null;
  const entries = [];
  async function visit(items, depth) {
    for (const item of items) {
      const page = await bookmarkPage(document, item.dest);
      const title = item.title.replace(/[\r\n]+/g, " ");
      const line = "  ".repeat(depth) + title + (page ? ` p.${page}` : "");
      entries.push({ depth, line });
      if (item.items?.length) await visit(item.items, depth + 1);
    }
  }
  await visit(bookmarks, 0);

  let depth = entries.reduce((max, entry) => Math.max(max, entry.depth), 0);
  for (; depth >= 0; depth--) {
    const text = entries.filter(entry => entry.depth <= depth).map(entry => entry.line).join("\n");
    if (estimateText(text) <= 2000) return text;
  }
  // Keep the notice inside the budget, even if the first title alone is too long.
  const roots = entries.filter(entry => !entry.depth);
  let prefix = "";
  let truncated;
  for (const [index, entry] of roots.entries()) {
    const count = roots.length - index;
    const candidate = prefix + `[${count} ${count === 1 ? "entry" : "entries"} not listed]`;
    if (estimateText(candidate) > 2000) break;
    truncated = candidate;
    prefix += entry.line + "\n";
  }
  return truncated;
}

module.exports = { openPdf, pdfItemText, readPdfContent, readPdfOutline, mostlyInvisible };
