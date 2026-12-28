const { responsesFunctionTool } = require('./transport');
const { estimateText } = require('./tokens');
const { PDF_IMAGE_TOKENS, pdfImages } = require('./pdf-input');
const { supportsImages } = require('./provider-compat');
const { runPdfSearch } = require('./pdf-search');
const { renderPdfResult } = require('./prompt-renderer');

const pathParameter = { type: 'string', description: 'Exact Vault-relative path of the PDF' };
const PDF_TOOLS = [
  responsesFunctionTool({
    name: 'read-pdf-pages',
    description: 'Read pages of a PDF already added to this session. Pages without usable text are returned as images. Returns about 20,000 tokens at most and lists the pages left unread.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParameter,
        from: { type: 'integer', description: 'First page, counted from 1' },
        to: { type: 'integer', description: 'Last page, inclusive' },
        as: { type: 'string', enum: ['text', 'image'], description: '"text", or "image" to see formulas, tables or figures that the text does not show' },
      },
      required: ['path', 'from', 'to', 'as'], additionalProperties: false,
    },
  }),
  responsesFunctionTool({
    name: 'search-pdf',
    description: 'Search the text of a PDF already added to this session with a regular expression. Returns matching pages with surrounding text, at most 20, and the number of pages for each matched text.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParameter,
        pattern: { type: 'string', description: 'JavaScript regular expression, case-insensitive, matched page by page. Put synonyms and other languages in one pattern, such as `spanner|wrench|扳手`.' },
      },
      required: ['path', 'pattern'], additionalProperties: false,
    },
  }),
];

const unavailable = 'PDF unavailable or not authorized in this session.';
const exhausted = 'Context space exhausted; cannot read PDF pages.';
const tooMany = 'PDF read failed. This question would exceed 100 images or 45 MB of base64 image data.';

// Share in-flight reads as well as completed ones. Keep only the usable text,
// never pdf.js text items or layout data for the whole book.
async function openBook(files, path, signal) {
  const pdf = await files.open(path, signal);
  if (pdf.error) return null;
  const pages = new Map(), renders = new Map();
  return {
    totalPages: pdf.document.numPages,
    release: () => pdf.release(),
    text(number) {
      if (!pages.has(number)) pages.set(number, pdf.readPage(number).then(page =>
        page.kind === 'text' && page.text.trim() ? page.text : null));
      return pages.get(number);
    },
    images(number, model) {
      if (!renders.has(number)) renders.set(number, files.pageImages(pdf, path, number, model, signal)
        .finally(() => renders.delete(number)));
      return renders.get(number);
    },
  };
}

async function readPages(book, { path, from, to, as = 'text' }, model, includeImages, signal, claim, refund) {
  const { totalPages } = book;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to > totalPages)
    return { ok: false, output: `Page out of range. This PDF has ${totalPages} ${totalPages === 1 ? 'page' : 'pages'}.` };
  if (as !== 'text' && as !== 'image') return { ok: false, output: unavailable };
  const pages = [];
  let tokens = 0;
  for (let number = from; number <= to; number++) {
    signal?.throwIfAborted();
    const text = as === 'text' ? await book.text(number) : null;
    const omitted = text === null && !includeImages;
    const cost = omitted ? estimateText(renderPdfResult({ pages: [{ number, kind: 'image', images: [] }] }))
      : text === null ? PDF_IMAGE_TOKENS : estimateText(text);
    if (pages.length && tokens + cost > 20000) break;
    signal?.throwIfAborted();
    if (!claim(cost, text === null && includeImages ? `${path}#page=${number}` : null)) break;
    if (text === null) {
      const images = omitted ? [] : await book.images(number, model);
      if (!images && pages.length) {
        refund();
        break;
      }
      if (!images) return { ok: false, output: unavailable };
      pages.push({ number, kind: 'image', images });
    } else pages.push({ number, kind: 'text', text });
    tokens += cost;
    if (tokens >= 20000) break;
  }
  if (!pages.length) return { ok: false, path, output: exhausted, status: 'context' };
  const pdf = { path, totalPages, content: 'pages', pages };
  return { ok: true, path, pdf, ...(pages.at(-1).number < to && { unreadTo: to }) };
}

async function searchPages(book, { path, pattern }, createWorker, signal) {
  const pages = [];
  for (let number = 1; number <= book.totalPages; number++) {
    // Cached pages resolve in microtasks. Let Stop reach the abort signal.
    if (number % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    const text = await book.text(number);
    if (text !== null) pages.push({ number, text });
  }
  const { matches, lines, error } = await runPdfSearch(createWorker, { pages, pattern }, signal);
  if (error) return { ok: false, path, output: error };
  const skipped = book.totalPages - pages.length;
  const count = `${matches} ${matches === 1 ? 'match' : 'matches'}` + (matches > 20 ? ', first 20 shown' : '');
  const missing = !skipped ? '' : skipped === 1 ? ' 1 page has no text and was not searched.'
    : ` ${skipped} pages have no text and were not searched.`;
  return { ok: true, path, matches, skipped, output: [`${count}.${missing}`, ...lines].join('\n') };
}

function createPdfTools({ files, allowlist, pageKeys = () => new Set(), model, includeImages = supportsImages(model) }) {
  const allowed = new Set(allowlist);
  const books = new Map();
  // Calls in a parallel batch share the space left by committed history.
  let reserved = 0, seen;
  return {
    beginBatch() { reserved = 0; seen = undefined; },
    async execute(call, question, fitsInContext, signal) {
      const path = call.arguments?.path;
      if (!allowed.has(path) || !/\.pdf$/i.test(path)) return { ok: false, output: unavailable };
      const failure = (output, status) => ({ ok: false, path, output, status });
      if (!fitsInContext(path)) return failure(exhausted, 'context');
      if (call.name === 'search-pdf') {
        const { pattern } = call.arguments;
        if (typeof pattern !== 'string') return failure(unavailable);
        try { new RegExp(pattern, 'gimu'); }
        catch (error) {
          return failure('Invalid regular expression: ' + error.message.replace(/^Invalid regular expression: /, ''));
        }
      }
      const claims = [];
      function claim(cost, label) {
        if (label) seen ??= new Map([...pageKeys()].map(key => [JSON.parse(key)[0].replace(/-(top|bottom)$/, ''), 1]));
        const count = label ? seen.get(label) ?? 0 : 0;
        if (!fitsInContext(path, reserved + (count ? 0 : cost))) return false;
        if (!count) reserved += cost;
        if (label) seen.set(label, count + 1);
        claims.push({ cost, label });
        return true;
      }
      function refund() {
        const { cost, label } = claims.pop();
        if (label) seen.set(label, seen.get(label) - 1);
        if (!label || !seen.get(label)) reserved -= cost;
      }
      let book;
      try {
        if (!books.has(path)) books.set(path, openBook(files, path, signal));
        book = await books.get(path);
        if (!book) return failure(unavailable);
        signal?.throwIfAborted();
        const result = call.name === 'search-pdf'
          ? await searchPages(book, call.arguments, files.createSearchWorker, signal)
          : await readPages(book, call.arguments, model, includeImages, signal, claim, refund);
        signal?.throwIfAborted();
        if (!result.ok) return result;
        if (!result.pdf && !claim(estimateText(result.output))) return failure(exhausted, 'context');
        const images = result.pdf ? pdfImages([result.pdf]) : [];
        if (images.length && question.imageTurn && !question.imageTurn.acceptPages(images)) return failure(tooMany, 'limit');
        claims.length = 0;
        return result;
      } catch (error) {
        if (signal?.aborted) return failure('Cancelled');
        console.error(`Quick Ask: ${call.name} failed for ${path}`, error);
        return failure(unavailable);
      } finally {
        if (!book) books.delete(path);
        while (claims.length) refund();
      }
    },
    async release() {
      await Promise.allSettled([...books.values()].map(async book => (await book)?.release()));
      books.clear();
    },
  };
}

module.exports = { PDF_TOOLS, createPdfTools };
