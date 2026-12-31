const { SELECTION_CONTEXT } = require('./selection-position');
const { pdfSummary, pageReference } = require('./pdf-input');
const { renderContextEnvelope } = require('./prompt-renderer');

function createPdfChecks({ check, checkImage }) {
  function checkSelection(selection, turn) {
    if (!selection || (selection.page == null && selection.spans === undefined && selection.images === undefined)) return;
    const { spans, page, endPage = page, before, after, images } = selection;
    if (before !== undefined || after !== undefined) {
      check(Number.isSafeInteger(page) && page > 0 && endPage === page
        && [before, after].every(text => typeof text === 'string' && text.length <= SELECTION_CONTEXT));
    }
    if (images !== undefined) {
      check(Array.isArray(turn?.pdfs) && Array.isArray(spans) && Array.isArray(images) && images.length && new Set(images).size === images.length);
      let previous = 0;
      for (const ref of images) {
        const match = typeof ref === 'string' && /^p([1-9]\d*)-r[1-9]\d*$/.exec(ref);
        const number = Number(match?.[1]);
        check(Number.isSafeInteger(number) && number >= previous && spans.some(span => span?.page === number)
          && turn.pdfs.some(pdf => pdf?.path === selection.path && pdf.content === 'region' && pdf.pages?.[0] === number));
        previous = number;
      }
    }
    if (spans === undefined) return;
    check(Number.isSafeInteger(page) && page > 0 && Number.isSafeInteger(endPage) && endPage >= page
      && Array.isArray(spans) && spans.length && spans[0]?.page === page && spans.at(-1)?.page === endPage);
    let previous = 0;
    for (const span of spans) {
      check(Number.isSafeInteger(span?.page) && span.page > previous
        && Number.isSafeInteger(span.first) && Number.isSafeInteger(span.last) && Number.isSafeInteger(span.count)
        && span.first >= 0 && span.first <= span.last && span.last < span.count);
      if (span.start !== undefined) check(span.page === page && Number.isSafeInteger(span.start) && span.start >= 0);
      if (span.end !== undefined) check(span.page === endPage && Number.isSafeInteger(span.end) && span.end > 0
        && (span.first !== span.last || span.start === undefined || span.start < span.end));
      previous = span.page;
    }
  }

  // Like note paths, PDF paths may contain characters that image paths reject.
  function checkPdfSummary(pdf) {
    check(typeof pdf?.path === 'string' && /\.pdf$/i.test(pdf.path) && !/[\r\n\0]/.test(pdf.path)
      && pdf.path.split('/').every(part => part && part !== '.' && part !== '..'));
    check(pdf.outline === undefined && pdf.totalPages === undefined && pdf.unreadReason === undefined);
    check(['full', 'outline', 'pages', 'region'].includes(pdf.content) && Array.isArray(pdf.pages)
      && (pdf.content === 'outline') === (pdf.pages.length === 0));
    if (pdf.content === 'region') check(pdf.pages.length === 1 && pdf.unreadTo === undefined);
    check(pdf.pages.every((number, i) => Number.isSafeInteger(number) && number > (pdf.pages[i - 1] ?? 0)));
  }

  function checkRegions(page) {
    check(Array.isArray(page.regions));
    const ids = new Set();
    for (const region of page.regions) {
      check(typeof region?.id === 'string' && /^r[1-9]\d*$/.test(region.id) && !ids.has(region.id));
      ids.add(region.id);
      const { box } = region;
      check(Array.isArray(box) && box.length === 4
        && box.every(n => Number.isFinite(n) && n >= 0 && n === Number(n.toFixed(2)))
        && box[0] < box[2] && box[1] < box[3]);
    }
    return ids;
  }

  function checkTextPage(page) {
    check(typeof page.text === 'string');
    if (page.regions === undefined) {
      check(page.marks === undefined && page.images === undefined);
      return;
    }
    const ids = checkRegions(page);
    check(Array.isArray(page.marks));
    let previous = 0;
    for (const mark of page.marks) {
      check(Number.isSafeInteger(mark?.at) && mark.at >= previous && mark.at <= page.text.length
        && ids.has(mark.region) && ['formula', 'table', 'figure', 'paragraph'].includes(mark.type)
        && Array.isArray(mark.labels) && mark.labels.every(label => typeof label === 'string' && label && !/[\r\n]/.test(label))
        && (mark.labels.length <= 1 || mark.type === 'formula'));
      previous = mark.at;
    }
    if (page.images === undefined) return;
    check(Array.isArray(page.images) && page.images.length);
    for (const entry of page.images) check(ids.delete(entry?.part));
  }

  function checkPdf(pdf, summary) {
    check(pdf?.path === summary.path && pdf.content === summary.content
      && Number.isSafeInteger(pdf.totalPages) && pdf.totalPages > 0
      && Array.isArray(pdf.pages) && pdf.pages.length === summary.pages.length);
    const single = pdf.content === 'region';
    check(pdf.unreadTo === undefined && pdf.unreadReason === undefined);
    if (pdf.content === 'full' || single) check(pdf.outline === undefined);
    else if (pdf.content === 'outline' || pdf.outline !== undefined) check(pdf.outline === null || typeof pdf.outline === 'string');
    for (const [i, page] of pdf.pages.entries()) {
      check(page?.number === summary.pages[i] && page.number <= pdf.totalPages);
      if (page.size !== undefined) check(Array.isArray(page.regions) && page.regions.length
        && Array.isArray(page.size) && page.size.length === 2
        && page.size.every(n => Number.isFinite(n) && n > 0 && n === Number(n.toFixed(2))));
      if (page.kind === 'text') {
        check(!single);
        checkTextPage(page);
      } else {
        check(page.kind === 'image' && page.text === undefined && page.marks === undefined && Array.isArray(page.images));
        if (single) {
          const ids = checkRegions(page);
          check(ids.size === 1 && page.images.length === 1 && ids.has(page.images[0]?.part));
        } else {
          check(page.regions === undefined);
          if (!page.images.length) continue;
          const parts = page.images.length === 1 ? [null] : ['top', 'bottom'];
          check(page.images.length === parts.length && page.images.every((entry, j) => entry?.part === parts[j]));
        }
      }
      for (const entry of page.images ?? []) {
        if (entry.referenceOnly === true) check(entry.image === undefined);
        else {
          const path = pdf.path + '#page=' + page.number + (entry.part ? '-' + entry.part : '');
          check(entry.referenceOnly === undefined && entry.image?.path === path && entry.image.url === undefined);
          checkImage(entry.image, path, true);
        }
      }
    }
  }

  function checkPdfRecord(kind, payload, declared) {
    if (payload.unreadReason !== undefined) check(kind === 'item/output' && payload.pdfs?.length === 1
      && payload.unreadTo !== undefined && ['screenshot', 'render'].includes(payload.unreadReason));
    if (kind === 'turn/started') {
      for (const item of payload.additions ?? []) if (item?.kind === 'selection') checkSelection(item, payload);
      for (const item of payload.editDraft?.pending?.selections ?? []) checkSelection(item);
    }
    if (kind === 'context/selection-added') checkSelection(payload);
    if (kind === 'session/withdrawn') {
      for (const item of payload.draft?.pending?.selections ?? []) checkSelection(item);
    }
    if (payload.pdfs !== undefined && ['turn/started', 'item/input', 'item/output'].includes(kind)) {
      check(declared && Array.isArray(payload.pdfs) && payload.pdfs.length);
      if (kind === 'turn/started') {
        check(typeof payload.turnId === 'string' && payload.turnId.length);
        payload.pdfs.forEach(checkPdfSummary);
      }
    }
  }

  function checkPdfInput(payload, turn, stored) {
    if (!turn?.pdfs && !payload.pdfs && payload.pdfIndex === undefined) return;
    check(payload.unreadTo === undefined && turn?.pdfs && payload.pdfs?.length === turn.pdfs.length && (payload.turnId ?? turn.turnId) === turn.turnId);
    payload.pdfs.forEach((pdf, index) => checkPdf(pdf, turn.pdfs[index]));
    for (const item of turn.additions ?? []) {
      if (item?.kind !== 'selection' || !item.images) continue;
      const refs = new Set(payload.pdfs.filter(pdf => pdf.path === item.path && pdf.content === 'region')
        .map(({ pages: [page] }) => pageReference(page.number, page.images[0].part)));
      check(item.images.every(ref => refs.has(ref)));
    }
    const index = payload.pdfIndex, blocks = stored.payload.event.blocks;
    check(Number.isSafeInteger(index) && index >= 0 && index < blocks.length - 1
      && blocks[index]?.kind === 'message' && blocks[index].purpose === 'context' && blocks[index].role === 'user'
      && blocks.slice(index + 1).some(block => block.role === 'user' && block.purpose === 'question')
      && blocks[index].parts.length === 1 && blocks[index].parts[0].kind === 'text'
      && blocks[index].parts[0].text === renderContextEnvelope(turn.additions, { rendererVersion: turn.rendererVersion }));
  }

  function checkPdfResult(payload, turn, stored, item, tool, paths, refs) {
    const [pdf] = payload.pdfs;
    check(tool && turn?.turnId && (payload.turnId ?? turn.turnId) === turn.turnId && stored.payload.event.kind === 'result'
      && payload.pdfs.length === 1 && !paths && !refs && (item.output ?? item.content) === ''
      && ['pages', 'region'].includes(pdf?.content) && pdf.outline === undefined && Array.isArray(pdf.pages));
    const summary = pdfSummary(pdf);
    checkPdfSummary(summary);
    checkPdf(pdf, summary);
    check(summary.pages.every((number, i) => number === summary.pages[0] + i));
    if (payload.unreadTo !== undefined) check(pdf.content === 'pages' && Number.isSafeInteger(payload.unreadTo)
      && payload.unreadTo > summary.pages.at(-1) && payload.unreadTo <= pdf.totalPages);
  }

  return { checkPdfRecord, checkPdfInput, checkPdfResult };
}

module.exports = { createPdfChecks };
