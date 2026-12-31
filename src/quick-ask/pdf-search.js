// Serialize both functions into the worker. Unicode mode rejects escapes of
// characters that need none, such as `\,` or `\-`. Write those as code points,
// which also keeps a hyphen from becoming a range inside a character class.
// Letters and digits stay: an unknown one is a real error.
function compilePdfPattern(pattern) {
  const source = pattern.replace(/^\(\?i\)/, '').replace(/\\(.)/gsu, (escape, ch) =>
    /[a-z\d^$\\.*+?()[\]{}|/]/i.test(ch) ? escape : '\\u{' + ch.codePointAt(0).toString(16) + '}');
  return new RegExp(source, 'gimu');
}

function matchPdfPages({ pages, pattern }, compile = compilePdfPattern) {
  const regex = compile(pattern);
  const terms = new Map(), found = [];
  for (const { number, text } of pages) {
    const hits = [];
    for (const match of text.matchAll(regex)) {
      const value = match[0];
      if (!value) continue;
      // PDFs mix the micro sign with Greek mu. The regex treats them as equal, toLowerCase does not.
      const key = value.replace(/\s+/g, ' ').trim().toLowerCase().replaceAll('\u00b5', '\u03bc');
      if (!terms.has(key)) terms.set(key, { value, count: 0 });
      const term = terms.get(key);
      if (term.lastPage === number) continue;
      term.lastPage = number;
      term.count++;
      hits.push({ term, start: match.index, end: match.index + value.length });
    }
    if (hits.length) found.push({ number, text, hits });
  }
  const matches = found.length;
  if (!matches) return { matches, lines: [] };

  // Counts are final only after the last page. Keep the first hit on ties.
  for (const page of found) {
    page.hit = page.hits.reduce((best, hit) => hit.term.count < best.term.count ? hit : best);
  }
  if (matches > 20) found.sort((a, b) => a.hit.term.count - b.hit.term.count);
  const counts = [...terms.values()].sort((a, b) => a.count - b.count).slice(0, 10).map(({ value, count }) => {
    const label = value.replace(/\s+/g, ' ').trim().match(/^.{0,60}/u)[0];
    return `${label} ${count}`;
  });
  const lines = [`Pages per matched text: ${counts.join(', ')}.`];
  for (const { number, text, hit } of found.slice(0, 20)) {
    // A pattern like `error.*` can match a whole paragraph.
    const excerpt = text.slice(Math.max(0, hit.start - 80), Math.min(hit.end, hit.start + 200) + 80)
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
    lines.push(`p. ${number}: ${excerpt}`);
  }
  return { matches, lines };
}

const workerSource = `self.onmessage = ({ data }) => self.postMessage((${matchPdfPages})(data, ${compilePdfPattern}));`;

async function runPdfSearch(createWorker, data, signal) {
  signal?.throwIfAborted();
  const worker = createWorker(workerSource);
  let timer, stop;
  try {
    return await new Promise((resolve, reject) => {
      stop = () => reject(signal.reason);
      signal?.addEventListener('abort', stop, { once: true });
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => {
        event.preventDefault?.();
        reject(new Error(event.message));
      };
      worker.onmessageerror = () => reject(new Error('Unreadable PDF search result'));
      timer = setTimeout(() => resolve({ error: 'Search timed out. Use a simpler pattern.' }), 2000);
      worker.postMessage(data);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
  }
}

module.exports = { compilePdfPattern, matchPdfPages, runPdfSearch };
