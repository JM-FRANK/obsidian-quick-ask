const { pageReference } = require('./pdf-input');

// A screenshot has no marks. Keep the caption only for the same crop.
function setRegion(entries, id, region) {
  const prior = entries.get(id);
  if (!region.type && prior?.type && prior.box.join() === region.box.join()) return;
  entries.set(id, region);
}

// Owned by the PDF tracker. Compaction changes the request surface, not
// the accepted inputs and results from which IDs can still be quoted.
function createPdfRegionIndex() {
  const files = new Map();
  const page = (path, number) => files.get(path)?.get(number);
  return {
    clear() { files.clear(); },
    add({ path, pages }, currentPath = path) {
      for (const { number, regions, marks } of pages) {
        if (!regions?.length) continue;
        if (!files.has(currentPath)) files.set(currentPath, new Map());
        const pagesByNumber = files.get(currentPath);
        if (!pagesByNumber.has(number)) pagesByNumber.set(number, new Map());
        const entries = pagesByNumber.get(number);
        for (const { id, box } of regions) {
          const matches = marks?.filter(mark => mark.region === id);
          const type = matches?.[0]?.type;
          setRegion(entries, id, type ? { box, type, labels: matches.flatMap(mark => mark.type === type ? mark.labels : []) }
            : { box });
        }
      }
    },
    delete(path) { files.delete(path); },
    rename(from, to) {
      if (files.has(from)) files.set(to, files.get(from));
      else files.delete(to);
      files.delete(from);
    },
    page,
    mergedPage(path, number, known) {
      const added = page(path, number);
      if (!added) return known;
      const merged = new Map(known);
      for (const [id, region] of added) setRegion(merged, id, region);
      return merged;
    },
    get(path, number, id) { return page(path, number)?.get(id); },
  };
}

// History owns every assigned ID. A detected number is only a preference.
// Reserve IDs outside the current set too (e.g. omitted references).
function pageNumbers(regions, known = new Map()) {
  const used = new Set(known.keys());
  const byBox = new Map([...known].map(([id, { box }]) => [box.join(), id]));
  for (const { id, box } of regions) if (id && !used.has(id)) assign(box, id);
  function assign(box, preferred) {
    const key = box.join();
    if (byBox.has(key)) return byBox.get(key);
    let next = preferred ? Number(preferred.slice(1)) : 1;
    while (used.has('r' + next)) next++;
    const id = 'r' + next;
    used.add(id);
    byBox.set(key, id);
    return id;
  }
  return assign;
}

// A cached layout may predate a tool call. Relabel its marks and stored
// image references together without mutating the original reading.
function numberPage(page, assign, path, known) {
  if (!page.regions?.length) return page;
  const ids = new Map(page.regions.map(({ id, box }) => [id, assign(box, id)]));
  // A single-page read cannot infer the document's caption direction.
  const suppressed = mark => {
    const prior = known?.get(ids.get(mark.region));
    return mark.type === 'table' && mark.labels.length && prior?.type === 'table' && prior.labels?.length === 0;
  };
  if (page.regions.every(r => ids.get(r.id) === r.id) && !page.marks?.some(suppressed)) return page;
  const result = { ...page, regions: page.regions.map(r => ({ ...r, id: ids.get(r.id) })) };
  if (page.marks) result.marks = page.marks.map(m => ({ ...m, region: ids.get(m.region), labels: suppressed(m) ? [] : m.labels }));
  if (page.images) result.images = page.images.map(({ part, image }) => {
    const id = ids.get(part);
    return { part: id, image: { ...image, path: path + '#page=' + page.number + '-' + id } };
  });
  return result;
}

function numberPrepared(addition, selections, pageRegions) {
  const assignments = new Map();
  function numberPdf(pdf) {
    const pages = pdf.pages.map(page => {
      if (!page.regions?.length) return page;
      const { number } = page;
      if (!assignments.has(number)) assignments.set(number, pageNumbers([], pageRegions?.(pdf.path, number)));
      return numberPage(page, assignments.get(number), pdf.path);
    });
    return { ...pdf, pages };
  }
  const document = addition && numberPdf(addition);
  // Independent retries may have captured the same crop.
  const regions = new Map(), references = new Map();
  for (const selection of selections) {
    const pdf = numberPdf(selection);
    const [page] = pdf.pages;
    const ref = pageReference(page.number, page.regions[0].id);
    references.set(selection, ref);
    regions.set(ref, pdf);
  }
  return { document, regions: [...regions.values()], references };
}

module.exports = { createPdfRegionIndex, pageNumbers, numberPage, numberPrepared };
