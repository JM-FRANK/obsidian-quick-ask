function pageAt(target) {
  const element = target?.nodeType === 3 ? target.parentElement : target;
  return element?.closest?.('.page');
}

function numberedPageAt(target) {
  const page = pageAt(target);
  return page?.dataset.pageNumber ? page : null;
}

function isPdfTarget(target) {
  const page = pageAt(target);
  return Boolean(page && (page.dataset.pageNumber || page.querySelector('.textLayer')));
}

function pagesIn(root) {
  return root.querySelectorAll('.page');
}

// The viewer's text layer keeps ligatures such as U+FB01, while the text
// items the plugin reads spell them out, as getTextContent does by default.
// Count in the spelled-out text. These are the characters that change length.
function itemOffset(text) {
  return text.replace(/[\u0eb3\ufb00-\ufdfb\ufe71-\ufe7d]/g, char => char.normalize('NFKC')).length;
}

// The public API identifies the file, but exposes neither the selected
// physical pages nor their text. Read only the intersecting PDF.js text
// layers. A DOM Range is in document order even for a backwards selection.
function selectedLayer(layer, range, page) {
  const position = { page, count: 0 };
  let full = '', text = '', from, to;
  // Only the outer item contributes a span. Count all text nodes in it,
  // including unselected siblings of a nested search highlight.
  function read(node, index, base, inside) {
    const hit = inside && range.intersectsNode(node);
    if (node.nodeName === 'SPAN') {
      for (const child of node.childNodes) read(child, index, base, hit);
      return;
    }
    const value = node.nodeName === 'BR' ? '\n' : node.nodeType === 3 ? node.data : '';
    if (hit) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : value.length;
      if (start < end) {
        from ??= full.length + start;
        to = full.length + end;
        text += value.slice(start, end);
        if (index != null) {
          position.first ??= index;
          position.start ??= itemOffset(full.slice(base) + value.slice(0, start));
          position.last = index;
          position.end = itemOffset(full.slice(base) + value.slice(0, end));
        }
      }
    }
    full += value;
  }
  function visit(node) {
    if (node.nodeName === 'BR') read(node, null, full.length, true);
    if (node.nodeName !== 'SPAN' || node.classList.contains('endOfContent')) return;
    if (node.classList.contains('markedContent')) {
      for (const child of node.childNodes) visit(child);
    } else read(node, position.count++, full.length, true);
  }
  for (const node of layer.childNodes) visit(node);
  return { text, position, full, from, to };
}

function readSelection(element, range) {
  const number = Number(element.dataset.pageNumber);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const layer = element.querySelector('.textLayer');
  // PDF.js appends endOfContent once a page's text is complete.
  const complete = Boolean(layer?.querySelector('.endOfContent'));
  const selected = layer ? selectedLayer(layer, range, number) : { text: '' };
  return { number, complete, ...selected };
}

// PDF.js creates spans for spaces too. 008 omits those runs.
function hasSpan(item) {
  return item.str !== '';
}

function spanLengths(items) {
  return items.filter(hasSpan).map(item => item.str.length);
}

function spanRuns(items, indices) {
  const runs = [];
  let run = 0;
  for (const [i, item] of items.entries()) {
    if (hasSpan(item)) runs.push(indices[run] === i ? run++ : null);
  }
  return runs;
}

module.exports = { numberedPageAt, isPdfTarget, pagesIn, readSelection, spanLengths, spanRuns };
