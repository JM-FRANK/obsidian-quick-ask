const { responsesFunctionTool } = require('./transport');
const { wrapContext } = require('./prompt-renderer');
const { estimateText } = require('./tokens');
const { pdfImages, pageImageKey } = require('./pdf-input');
const { createPdfRegionIndex } = require('./pdf-region-index');
const { createImageTurn } = require('./image-selection');
const { openBook, readPages, lookupRegion, readRegion, pdfPageTokens, unavailable, exhausted, regionExhausted } = require('./pdf-tool-pages');
const { supportsImages } = require('./provider-compat');
const { compilePdfPattern, runPdfSearch } = require('./pdf-search');

const pathParameter = { type: 'string', description: 'Exact Vault-relative path of the PDF' };
function pagesTool(description) {
  return responsesFunctionTool({
    name: 'read-pdf-pages',
    description: 'Read pages of a PDF already added to this session. Pages without usable text are returned as images. Returns about 20,000 tokens at most and lists the pages left unread.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParameter,
        from: { type: 'integer', description: 'First page, counted from 1' },
        to: { type: 'integer', description: 'Last page, inclusive' },
        as: { type: 'string', enum: ['text', 'image'], description },
      },
      required: ['path', 'from', 'to', 'as'], additionalProperties: false,
    },
  });
}

const regionTool = responsesFunctionTool({
  name: 'read-pdf-region',
  description: 'View one region of a PDF page as an image. Use it for figures, and for formulas or tables whose image is not in context. Give either a region ID, or a page and a box. If an image cuts off its content, give the page and a larger box.',
  parameters: {
    type: 'object',
    properties: {
      path: { ...pathParameter, type: ['string', 'null'] },
      region: { type: ['string', 'null'], description: 'Region ID as written in the page text, such as `p126-r1`, or null' },
      page: { type: ['integer', 'null'], description: 'Page number, counted from 1, or null' },
      box: { type: ['array', 'null'], items: { type: 'number' }, minItems: 4, maxItems: 4,
        description: '[left, top, right, bottom] in percent of the page, as on the ruler of a page image, or null' },
    },
    required: ['path', 'region', 'page', 'box'], additionalProperties: false,
  },
});

const searchTool = responsesFunctionTool({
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
});

const PDF_TOOLS = [
  pagesTool('"text", or "image" to see formulas, tables or figures that have no region ID'), regionTool, searchTool,
];
const TEXT_PDF_TOOLS = [
  pagesTool('"text", or "image" to see formulas, tables or figures that the text does not show'), searchTool,
];

async function searchPages(book, { path, pattern }, createWorker, signal) {
  const pages = [];
  for (let number = 1; number <= book.totalPages; number++) {
    // Cached pages resolve in microtasks. Let Stop reach the abort signal.
    if (number % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    const text = await book.text(number);
    if (text.trim()) pages.push({ number, text });
  }
  const { matches, lines, error } = await runPdfSearch(createWorker, { pages, pattern }, signal);
  if (error) return { ok: false, path, output: error };
  const skipped = book.totalPages - pages.length;
  const count = `${matches} ${matches === 1 ? 'match' : 'matches'}` + (matches > 20 ? ', first 20 shown' : '');
  const missing = !skipped ? '' : skipped === 1 ? ' 1 page has no text and was not searched.'
    : ` ${skipped} pages have no text and were not searched.`;
  return { ok: true, path, matches, skipped, output: wrapContext([`${count}.${missing}`, ...lines]) };
}

const openErrors = new Map([
  ['missing', 'The PDF file could not be found.'],
  ['password', 'The PDF could not be opened: it is password-protected.'],
  ['damaged', 'The PDF could not be opened: it is damaged.'],
  ['not-pdf', 'The PDF could not be opened: it is not a valid PDF.'],
]);

function createPdfTools({ files, allowlist, pageKeys = () => new Set(), model, includeImages = supportsImages(model) }) {
  const allowed = new Set(allowlist);
  const books = new Map();
  // Calls in a parallel batch share the space left by committed history.
  let reserved = 0, active;
  const seen = new Map();
  // The tracker receives results only after the entire batch finishes.
  const batch = createPdfRegionIndex();
  return {
    beginBatch() { batch.clear(); seen.clear(); reserved = 0; active = undefined; },
    async execute(call, question, fitsInContext, signal) {
      const path = call.arguments?.path;
      const single = call.name === regionTool.name;
      if (single && !includeImages) return { ok: false, output: 'Unsupported tool; not executed' };
      const available = () => allowed.has(path) && /\.pdf$/i.test(path) && question.pdfAvailable?.(path) !== false;
      if (!available()) return { ok: false, output: unavailable };
      const failure = (output, status) => ({ ok: false, path, output, status });
      const region = single && lookupRegion(call.arguments, question);
      if (region?.error) return failure(region.error);
      if (!fitsInContext(path)) return failure(single ? regionExhausted : exhausted, 'context');
      if (call.name === 'search-pdf') {
        const { pattern } = call.arguments;
        if (typeof pattern !== 'string') return failure(unavailable);
        try { compilePdfPattern(pattern); }
        catch (error) {
          return failure('Invalid regular expression: ' + error.message.replace(/^Invalid regular expression: /, ''));
        }
      }
      const claims = [];
      function claim(cost, label, markup = 0) {
        const count = label ? seen.get(label) ?? 0 : 0;
        const tokens = markup + (count ? 0 : cost);
        if (!fitsInContext(path, reserved + tokens)) return false;
        reserved += tokens;
        if (label) seen.set(label, count + 1);
        claims.push({ cost, label, markup });
        return true;
      }
      function refund() {
        const { cost, label, markup } = claims.pop();
        reserved -= markup;
        if (label) seen.set(label, seen.get(label) - 1);
        if (!label || !seen.get(label)) reserved -= cost;
      }
      const search = call.name === 'search-pdf';
      const failed = search ? 'Searching the PDF failed.' : 'Reading the PDF failed.';
      const turn = question.imageTurn ??= createImageTurn();
      const order = search ? null : turn.queueRegionCall();
      let book, restore;
      try {
        if (!books.has(path)) books.set(path, openBook(files, path, includeImages, signal));
        book = await books.get(path);
        if (!available()) return failure(unavailable);
        if (book.error) return failure(openErrors.get(book.error) ?? failed);
        // A deleted file loses its regions, so say first that it is gone.
        if (single && !region) return failure('Region not found. Use a region ID as written in the page text, such as p126-r1.');
        signal?.throwIfAborted();
        let result;
        if (search) {
          result = await searchPages(book, call.arguments, files.createSearchWorker, signal);
          if (result.ok && !claim(estimateText(result.output))) return failure(exhausted, 'context');
        } else {
          await order.ready;
          if (!available()) return failure(unavailable);
          signal?.throwIfAborted();
          restore = turn.pdfCheckpoint();
          active ??= new Set(pageKeys());
          const labels = new Set([...active].map(key => JSON.parse(key)[0]));
          function pageRegions(path, number) {
            const known = question.pdfPageRegions?.(path, number);
            const added = batch.page(path, number);
            return added ? new Map([...(known ?? []), ...added]) : known;
          }
          const options = { includeImages, signal, claim, refund, turn, active, labels, pageRegions };
          result = single ? await readRegion(book, call.arguments, region, options)
            : await readPages(book, call.arguments, options);
        }
        signal?.throwIfAborted();
        if (!result.ok) return result;
        if (result.pdf) {
          batch.add(result.pdf);
          for (const { image } of pdfImages([result.pdf])) active.add(pageImageKey(image));
        }
        restore = null;
        claims.length = 0;
        return result;
      } catch (error) {
        if (signal?.aborted) return failure('Cancelled');
        console.error(`Quick Ask: ${call.name} failed for ${path}`, error);
        return failure(available() ? failed : unavailable);
      } finally {
        restore?.();
        order?.finish();
        if (!book || book.error) books.delete(path);
        while (claims.length) refund();
      }
    },
    async release() {
      await Promise.allSettled([...books.values()].map(async book => (await book)?.release()));
      books.clear();
    },
  };
}

module.exports = { PDF_TOOLS, TEXT_PDF_TOOLS, pdfPageTokens, createPdfTools };
