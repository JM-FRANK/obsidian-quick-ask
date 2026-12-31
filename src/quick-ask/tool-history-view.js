const { toolImagePath } = require('./tool-history');
const { safeSourceUrl } = require('./web-search');
const { formatPageList } = require('./pdf-pages');

// Native details/summary supplies mouse and keyboard disclosure behavior.
// No Markdown execution, image loads, file reads or network requests on expand.
function createToolHistoryView(parent, { ui, translate, onLayout = () => {}, onToggle = () => {} }) {
  const element = ui.createEl(parent, 'details', { cls: 'scholar-quick-ask-tool-history scholar-quick-ask-process-row' });
  const summary = ui.createEl(element, 'summary');
  const icon = ui.createEl(summary, 'span', { cls: 'scholar-quick-ask-process-icon', attributes: { 'aria-hidden': 'true' } });
  const title = ui.createEl(summary, 'span', { cls: 'scholar-quick-ask-tool-history-title' });
  const label = ui.createEl(title, 'span', { cls: 'scholar-quick-ask-tool-history-label' });
  const target = ui.createEl(title, 'span', { cls: 'scholar-quick-ask-tool-history-target' });
  const prefix = ui.createEl(target, 'span', { cls: 'scholar-quick-ask-tool-history-prefix', attributes: { 'aria-hidden': 'true' } });
  const prefixText = ui.createEl(prefix, 'span');
  const targetText = ui.createEl(target, 'span', { cls: 'scholar-quick-ask-tool-history-tail' });
  // PDF pages or matches, kept outside the truncating target.
  const detail = ui.createEl(title, 'span', { cls: 'scholar-quick-ask-tool-history-detail' });
  const status = ui.createEl(summary, 'span', { cls: 'scholar-quick-ask-tool-history-status' });
  const body = ui.createEl(element, 'div', { cls: 'scholar-quick-ask-tool-history-body' });
  let group = null, painted = null, expectedClosed = false, destroyed = false;
  const names = { 'get-full-file': 'tools.file', 'read-text-file': 'tools.file', 'get-image': 'tools.image', 'read-pdf-pages': 'tools.readPdf', 'read-pdf-region': 'tools.readPdf', 'search-pdf': 'tools.searchPdf' };
  const name = call => translate(call.server ? 'tools.serverSearch' : names[call.name] ?? 'tools.search');
  const pageList = pages => formatPageList(pages, translate('pdf.pageSeparator'));
  const pageLabel = pages => translate(pages.length === 1 ? 'pdf.sourcePage' : 'pdf.sourcePages', { pages: pageList(pages) });
  const matchLabel = count => translate(count === 1 ? 'tools.matchedOne' : 'tools.matched', { count });
  // Search failures are recorded in the model's wording.
  function searchError(error) {
    if (error === 'Search timed out. Use a simpler pattern.') return translate('tools.searchTimedOut');
    // The engine repeats the pattern before its reason; the pattern has its own row.
    const invalid = /^Invalid regular expression: (?:\/.*\/gimu: )?(.*)$/s.exec(error);
    return invalid ? translate('tools.invalidPattern', { reason: invalid[1] }) : error;
  }
  // The pages actually read once known, the requested range until then.
  function readRange(call) {
    if (call.summary?.pages?.length) return call.summary.pages;
    const { from, to } = call.arguments ?? {};
    if (!(from >= 1 && to >= from)) return [];
    // A refused request can name any range, so never expand a long one.
    return to - from < 10000 ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : [from, to];
  }
  // A region is named by its page and caption. Its ID is for the model, and is
  // the only thing left to show when a refused request made one up.
  const regionPage = call => call.summary?.page ?? call.arguments?.page ?? (Number(/^p([1-9]\d*)-r\d+$/.exec(call.arguments?.region)?.[1]) || null);
  function regionName({ type, labels = [] } = {}) {
    if (type === 'paragraph') return translate('pdf.region.paragraph');
    if (!['figure', 'table', 'formula'].includes(type)) return '';
    if (!labels.length) return translate(`pdf.region.${type}`);
    if (type !== 'formula') return translate(`pdf.region.${type}Label`, { label: labels[0] });
    return labels.length === 1 ? translate('pdf.region.formulaLabel', { label: `(${labels[0]})` })
      : translate('pdf.region.formulaLabels', { label: `(${labels[0]})–(${labels.at(-1)})` });
  }
  const row = (parent, label, value) => {
    if (!value) return;
    const line = ui.createEl(parent, 'div', { cls: 'scholar-quick-ask-tool-field' });
    ui.createEl(line, 'span', { cls: 'scholar-quick-ask-tool-field-label', text: label });
    ui.createEl(line, 'span', { text: String(value) });
  };
  function render() {
    if (!element.open || !group || painted === group.calls) return;
    painted = group.calls;
    ui.clear(body);
    for (const call of group.calls) {
      const item = ui.createEl(body, 'section', { cls: 'scholar-quick-ask-tool-call' });
      ui.createEl(item, 'div', { cls: 'scholar-quick-ask-tool-call-title', text: `${name(call)} · ${translate(`tools.${call.status}`)}` });
      const args = call.arguments ?? {}, result = call.summary ?? {};
      row(item, translate('tools.source'), args.sourcePath);
      if (call.name === 'get-image') row(item, translate('tools.imagePath'), toolImagePath(call) ?? translate('tools.pathUnknown'));
      else row(item, translate('tools.path'), args.path);
      if (call.name === 'read-pdf-region') {
        const page = regionPage(call);
        row(item, translate('tools.pdfPages'), page);
        row(item, translate('tools.pdfRegion'), args.box ? args.box.map(n => n + '%').join(', ') : regionName(result) || (page ? '' : args.region));
      }
      if (call.name === 'read-pdf-pages') {
        row(item, translate('tools.pdfPages'), pageList(readRange(call)));
        if (result.imagePages?.length) row(item, translate('tools.imagePages'), pageLabel(result.imagePages));
        if (result.omittedPages?.length) row(item, translate('tools.omittedPages'),
          translate('tools.omittedReason', { pages: pageLabel(result.omittedPages) }));
      }
      row(item, translate('tools.query'), args.query);
      if (call.name === 'search-pdf') {
        row(item, translate('tools.pattern'), args.pattern);
        if (Number.isFinite(result.matches)) row(item, translate('tools.result'), matchLabel(result.matches));
        if (result.skipped) row(item, translate('tools.unsearched'),
          translate(result.skipped === 1 ? 'tools.textlessPage' : 'tools.textlessPages', { count: result.skipped }));
      }
      row(item, translate('tools.provider'), call.provider);
      if (call.server) ui.createEl(item, 'small', { text: translate('tools.serverNote') });
      if (Number.isFinite(result.characters)) row(item, translate('tools.result'), translate('tools.characters', { count: result.characters }));
      else if (result.image) row(item, translate('tools.result'), translate('tools.imageRead'));
      else if (Array.isArray(result.sources)) row(item, translate('tools.result'), translate('tools.sources', { count: result.sources.length }));
      // For a PDF read the limit is the request's image limit, not a call count.
      const reason = result.reason === 'limit' && ['read-pdf-pages', 'read-pdf-region'].includes(call.name) ? 'pdfImageLimit' : result.reason;
      row(item, translate('tools.error'), ['limit', 'context', 'pdfImageLimit'].includes(reason) ? translate(`tools.${reason}`)
        : call.name === 'search-pdf' ? searchError(result.error) : result.error);
      for (const source of result.sources ?? []) {
        const url = safeSourceUrl(source.url);
        if (url) ui.createEl(item, 'a', { text: source.title || url,
          attributes: { href: url, target: '_blank', rel: 'noopener noreferrer' } });
      }
    }
  }
  element.addEventListener('toggle', () => { if (destroyed) return; if (expectedClosed && !element.open) expectedClosed = false; else onToggle(); render(); onLayout(); });
  return {
    element,
    collapse() { expectedClosed = element.open; element.open = false; },
    destroy() { destroyed = true; ui.clear(body); },
    update(value) {
      group = value;
      const calls = group.calls;
      ui.setIcon(icon, calls[0]?.name === 'get-image' ? 'image' : calls[0]?.name === 'web_search' ? 'globe'
        : calls[0]?.name === 'search-pdf' ? 'file-search' : 'file-text');
      const state = calls.some(call => call.status === 'running') ? 'running'
        : calls.some(call => call.status === 'queued') ? 'queued'
        : calls.some(call => call.status === 'failed') ? 'failed'
          : calls.some(call => call.status === 'interrupted') ? 'interrupted'
            : calls.some(call => call.status === 'cancelled') ? 'cancelled' : 'complete';
      const single = calls.length === 1 ? calls[0] : null;
      const region = single?.name === 'read-pdf-region';
      const read = region || single?.name === 'read-pdf-pages', search = single?.name === 'search-pdf';
      let path = single ? single.arguments?.path ?? single.arguments?.query ?? '' : '';
      let extra = '';
      if (read || search) {
        path = single.arguments?.path?.split('/').at(-1) ?? '';
        // Searches made before patterns recorded a query.
        const pattern = search && (single.arguments?.pattern ?? single.arguments?.query);
        if (pattern) path = `${path} “${pattern}”`.trim();
        const pages = region ? [regionPage(single)].filter(Boolean) : read ? readRange(single) : [];
        if (pages.length) extra = pageLabel(pages);
        if (region && extra) extra = translate('pdf.region.onPage',
          { page: extra, region: regionName(single.summary) || translate('pdf.region.unnamed') });
        if (search && Number.isFinite(single.summary?.matches)) extra = `· ${matchLabel(single.summary.matches)}`;
      }
      const file = names[single?.name] === 'tools.file';
      const parts = file ? path.split('/') : [];
      const tail = file ? parts.slice(-2).join('/') : path;
      const before = file && parts.length > 2 ? `${parts.slice(0, -2).join('/')}/` : '';
      ui.setText(label, read ? translate('tools.readVerb') : search ? translate('tools.searchVerb')
        : single ? `${name(single)}${path ? ' ·' : ''}` : translate('tools.batch', { count: calls.length }));
      detail.hidden = !extra;
      title.classList.toggle('has-detail', Boolean(extra));
      ui.setText(detail, extra);
      target.hidden = !path;
      prefix.hidden = !before;
      ui.setText(prefixText, before);
      ui.setText(targetText, tail);
      target.classList.toggle('is-file-path', file);
      ui.setText(status, translate(`tools.${state}`));
      element.dataset.state = state;
      render();
    },
  };
}

module.exports = { createToolHistoryView };
