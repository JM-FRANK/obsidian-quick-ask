const { createDragCapture } = require('./drag-source');
const { viewer } = require('./pdfjs/index');
const { selectionContext } = require('./selection-position');

function repeatedContext({ full, text, from, to }) {
  const normalized = full.replace(/\s+/g, ' ');
  const quote = text.replace(/\s+/g, ' ');
  if (normalized.indexOf(quote) !== normalized.lastIndexOf(quote))
    return selectionContext(full.slice(0, from), full.slice(to));
}

function capturePdfRange(path, pages, range) {
  const parts = [], spans = [];
  let page, endPage, previous, first, lastOffset, incomplete = false;
  for (const element of pages) {
    if (!range.intersectsNode(element)) continue;
    const selected = viewer.readSelection(element, range);
    if (!selected) return null;
    const { number, complete, text, position } = selected;
    if (!complete || (previous && number !== previous + 1)) incomplete = true;
    previous = number;
    // The range can touch the edge of a page, or cross one without text.
    if (!text.trim() && !incomplete) continue;
    first ??= selected;
    page ??= number;
    endPage = number;
    parts.push(text);
    if (position?.first != null) {
      const { start, end, ...span } = position;
      spans.push(span);
      if (spans.length === 1) span.start = start;
      lastOffset = end;
    }
  }
  if (!page) return null;
  if (spans.length) spans.at(-1).end = lastOffset;
  const context = !incomplete && page === endPage ? repeatedContext(first) : undefined;
  return createDragCapture({ path, page, endPage, ...context, spans: incomplete ? undefined : spans,
    incomplete, text: incomplete ? '' : parts.join('\n') });
}

function createPdfSelections({ workspace, metadataCache, parseLinktext, resolveRole, openLink }) {
  function capture(doc, target) {
    const page = viewer.numberedPageAt(target);
    if (!page) return null;
    const selection = doc.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!range.intersectsNode(page)) return null;
    let source;
    workspace.iterateAllLeaves(({ view }) => {
      if (view.containerEl.contains(target)) source = view;
    });
    const file = source?.file;
    if (!file) return null;
    const embeds = [];
    let node = resolveRole(file.path) === 'markdown' ? page.closest('.internal-embed[src]') : null;
    while (node && source.containerEl.contains(node)) {
      embeds.push(node);
      node = node.parentElement?.closest('.internal-embed[src]');
    }
    const root = embeds[0] ?? source.containerEl;
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    let path = file.path;
    for (const embed of embeds.reverse()) {
      if (resolveRole(path) !== 'markdown') return null;
      path = metadataCache.getFirstLinkpathDest(parseLinktext(embed.getAttribute('src')).path, path)?.path;
      if (!path) return null;
    }
    if (resolveRole(path) !== 'pdf') return null;
    return capturePdfRange(path, viewer.pagesIn(root), range);
  }

  function register(owner, observeWindowDocuments, holder) {
    observeWindowDocuments(owner, workspace.containerEl?.ownerDocument ?? globalThis.document, doc => {
      function start(event) {
        holder.clear();
        const selection = capture(doc, event.target);
        if (selection) holder.set(selection, event.dataTransfer);
      }
      const end = () => holder.clear();
      doc.addEventListener('dragstart', start, true);
      doc.addEventListener('dragend', end, true);
      return () => {
        doc.removeEventListener('dragstart', start, true);
        doc.removeEventListener('dragend', end, true);
      };
    });
  }

  function open({ path, page }, event) {
    openLink(path + '#page=' + page, event);
  }

  return { register, open, isPdfTarget: viewer.isPdfTarget };
}

module.exports = { createPdfSelections, capturePdfRange };
