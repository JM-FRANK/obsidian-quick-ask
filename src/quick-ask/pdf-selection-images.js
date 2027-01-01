const layout = require('./pdf-layout');
const { viewer } = require('./pdfjs/index');
const { pageSize } = require('./pdf-input');
const { selectedRegions } = require('./pdf-selection-layout');
const { nextPdfPage } = require('./pdf-reader');

// A whole-document pass can fill in boxes for pending selections as it
// reaches each page. Keep only the chosen boxes, never the layout or heat.
function selectionPlan(selections, path, pageRegions) {
  const pages = new Map();
  const spans = selections.map(selection => selection.spans.map(({ page, first, last, count, start, end }) => {
    const span = { page, first, last, count, start, end };
    if (!pages.has(page)) pages.set(page, { ranges: [] });
    pages.get(page).ranges.push(span);
    return span;
  }));

  function select(page) {
    const group = pages.get(page.number);
    if (!group) return;
    const { ranges } = group;
    const lengths = viewer.spanLengths(page.items);
    // A shared recognition failure skips the callback.
    group.regions = [];
    const valid = ranges.filter(r => r.count === lengths.length && Number.isSafeInteger(r.first) && Number.isSafeInteger(r.last)
      && r.first >= 0 && r.last >= r.first && r.last < lengths.length
      && (r.start === undefined || Number.isSafeInteger(r.start) && r.start >= 0 && r.start < lengths[r.first])
      && (r.end === undefined || Number.isSafeInteger(r.end) && r.end <= lengths[r.last]
        && r.end > (r.first === r.last ? r.start ?? 0 : 0)));
    for (const range of ranges) range.state = { error: 'mismatch' };
    if (valid.length !== ranges.length) console.warn('Quick Ask: PDF selection span count mismatch on page ' + page.number);
    if (!valid.length) return;
    for (const range of valid) range.state = { error: 'unrecognized' };
    return (recognized, data) => {
      try {
        group.size = pageSize(data.input.page);
        group.regions = selectedRegions(recognized, data, valid, pageRegions?.(path, page.number));
      } catch (error) {
        for (const range of valid) range.state = { error: 'unrecognized' };
        console.warn('Quick Ask: PDF selection layout failed on page ' + page.number, error);
      }
    };
  }
  return { pages, spans, selections, select };
}

async function prepareSelectionImages(pdf, path, plan, render, signal) {
  const totalPages = pdf.totalPages, crops = new Map();
  for (const [number, group] of plan.pages) {
    await nextPdfPage(signal);
    try {
      if (!Number.isSafeInteger(number) || number < 1 || number > totalPages) throw Error('PDF selection page unavailable');
      if (!group.regions) {
        const page = await pdf.readPage(number, () => true);
        const select = plan.select(page);
        if (select) await layout.recognizePdfPage(pdf, page, signal, select);
      }
      if (!group.regions.length) continue;
      const images = await render(pdf, path, number, group.regions, signal);
      for (const [index, { id, box }] of group.regions.entries()) {
        crops.set(number + '-' + id, { path, totalPages, content: 'region', pages: [
          { number, kind: 'image', size: group.size, regions: [{ id, box }], images: [images[index]] },
        ] });
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('Quick Ask: PDF selection images failed on page ' + number, error);
      for (const range of group.ranges) {
        if (range.state === 'attached') range.state = { error: 'screenshot' };
        else range.state ??= { error: 'unrecognized' };
      }
    }
  }
  const states = plan.spans.map(ranges => ranges.find(r => r.state?.error)?.state
    ?? (ranges.some(r => r.state === 'attached') ? 'attached' : 'none'));
  // A failed multi-page selection will be read again in full. Keep a
  // shared crop only if at least one successful selection needs it.
  const bySelection = new Map(), kept = new Set();
  plan.spans.forEach((ranges, i) => {
    if (states[i] !== 'attached') return;
    const selected = ranges.flatMap(range => range.ids.map(id => crops.get(range.page + '-' + id)));
    bySelection.set(plan.selections[i], selected);
    for (const pdf of selected) kept.add(pdf);
  });
  return { states, bySelection, pdfs: [...crops.values()].filter(pdf => kept.has(pdf)) };
}

module.exports = { selectionPlan, prepareSelectionImages };
