const { createDragCapture } = require('./drag-source');

// The public API identifies the file, but exposes neither the selected
// physical pages nor their text. Read only the intersecting PDF.js text
// layers. A DOM Range is in document order even for a backwards selection.
function selectedText(node, range) {
  if (!range.intersectsNode(node)) return '';
  if (node.nodeType === 3) {
    return node.data.slice(node === range.startContainer ? range.startOffset : 0,
      node === range.endContainer ? range.endOffset : undefined);
  }
  if (node.nodeName === 'BR') return '\n';
  if (node.nodeName !== 'SPAN' || node.classList.contains('endOfContent')) return '';
  return Array.from(node.childNodes, child => selectedText(child, range)).join('');
}

function capturePdfRange(path, pages, range) {
  const parts = [];
  let page, endPage, previous, incomplete = false;
  for (const element of pages) {
    if (!range.intersectsNode(element)) continue;
    const number = Number(element.dataset.pageNumber);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    if (previous && number !== previous + 1) incomplete = true;
    previous = number;
    const layer = element.querySelector('.textLayer');
    // PDF.js appends endOfContent once a page's text is complete.
    if (!layer?.querySelector('.endOfContent')) incomplete = true;
    const text = layer ? Array.from(layer.childNodes, child => selectedText(child, range)).join('') : '';
    // The range can touch the edge of a page, or cross one without text.
    if (!text.trim() && !incomplete) continue;
    page ??= number;
    endPage = number;
    parts.push(text);
  }
  if (!page) return null;
  return createDragCapture({ path, page, endPage, incomplete, text: incomplete ? '' : parts.join('\n') });
}

function createPdfSelections({ workspace, metadataCache, parseLinktext, resolveRole, openLink }) {
  function pageAt(target) {
    const element = target?.nodeType === 3 ? target.parentElement : target;
    return element?.closest?.('.page');
  }

  function capture(doc, target) {
    const page = pageAt(target);
    if (!page?.dataset.pageNumber) return null;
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
    return capturePdfRange(path, root.querySelectorAll('.page'), range);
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

  function isPdfTarget(target) {
    const page = pageAt(target);
    return Boolean(page && (page.dataset.pageNumber || page.querySelector('.textLayer')));
  }

  return { register, open, isPdfTarget };
}

module.exports = { createPdfSelections, capturePdfRange };
