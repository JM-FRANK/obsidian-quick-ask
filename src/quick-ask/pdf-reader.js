const { pdfItemLines, joinPdfLines, omitPdfReferences } = require("./pdf-text");
const { formulaItems, visibleItems } = require("./pdf-math-items");
const { estimateText } = require("./tokens");
const { PDF_IMAGE_TOKENS } = require("./pdf-input");

// Yield a task, not just a microtask, so input and painting can run.
async function nextPdfPage(signal) {
  await new Promise(resolve => setTimeout(resolve, 0));
  signal?.throwIfAborted();
}

function garbled(text) {
  if (!text.includes('\ufffd')) return false;
  let bad = 0, total = 0;
  for (const char of text) {
    if (char === '\ufffd') bad++;
    if (!/\s/u.test(char)) total++;
  }
  return bad * 10 > total;
}

async function openPdf(bytes, loadPdfJs, check) {
  const { openDocument } = require("./pdfjs/index");
  const pdf = await openDocument(bytes, loadPdfJs);
  if (pdf.error) return pdf;
  const fonts = new Map();
  return {
    ...pdf,
    readPage: (number, forLayout) => pdf.withTextPage(number, page => readPage(page, number, fonts, check), forLayout),
  };
}

function pdfItemText(items) {
  return items.map(item => item.str + (item.hasEOL ? "\n" : "")).join("");
}

async function readPage(page, number, fonts, check) {
  const { items } = page;
  const tokens = estimateText(pdfItemText(items));
  const image = tokens < 100 || (tokens < 300 && await page.mostlyInvisible());
  let visible = items, display, checkedBoxes;
  try {
    visible = visibleItems(items, await page.clippedGlyphs());
    if (!image && check) ({ display, checkedBoxes } = await formulaItems({ ...page, items: visible }, fonts, check));
  } catch (error) {
    console.warn("Quick Ask: could not read PDF glyph positions", error);
  }
  display ??= visible;
  const lines = pdfItemLines(visible, display);
  return { number, items, visible, display, checkedBoxes, lines, text: joinPdfLines(lines), tokens, kind: image ? "image" : "text" };
}

async function readPdfContent(pdf, signal, forLayout) {
  const pages = [];
  let tokens = 0;
  for (let n = 1; n <= pdf.totalPages; n++) {
    if (n > 1) await nextPdfPage(signal);
    signal?.throwIfAborted();
    const page = await pdf.readPage(n, forLayout);
    tokens += page.kind === "image" || garbled(page.text ?? "") ? PDF_IMAGE_TOKENS : page.tokens;
    if (tokens > 50000) return { content: "outline", tokens };
    pages.push(page);
  }
  const visible = omitPdfReferences(pages);
  for (const [i, page] of pages.entries()) {
    if (visible[i] !== page.lines) pages[i] = { ...page, garbled: garbled(page.text), text: joinPdfLines(visible[i], page) };
  }
  return { content: "full", tokens, pages };
}

async function readPdfOutline(pdf) {
  // A broken destination does not invalidate the title or its children.
  const bookmarks = await pdf.outline(() => null);
  if (!bookmarks) return null;
  const entries = bookmarks.map(({ depth, title, page }) => ({
    depth,
    line: "  ".repeat(depth) + title.replace(/[\r\n]+/g, " ") + (page ? ` p.${page}` : ""),
  }));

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

module.exports = { nextPdfPage, garbled, openPdf, pdfItemText, readPdfContent, readPdfOutline };
