const { isToolOutput, isUserMessage, messageText, toolOutputId } = require('./protocol');
const { pageImageKey, pdfImages } = require('./pdf-input');
const { imageTarget, imageRef } = require('./session-format');
const { selectImages, estimateImages } = require('./image-selection');

function imageReadFailure(error) {
  const code = ['IMAGE_SIZE', 'IMAGE_TOTAL', 'IMAGE_COUNT', 'IMAGE_FORMAT', 'IMAGE_MISSING', 'IMAGE_READ'].includes(error?.code)
    ? error.code : 'IMAGE_MISSING';
  return `Image read failed (${code}).`;
}

// Connection projections can copy native items. Keep the same slots on both
// objects, without attaching application fields or bytes to provider history.
function createImageHistory() {
  const references = new WeakMap(), targets = new Map();
  const slotsOf = item => references.get(item) ?? [];
  // Live input ends with the question. Replayed input can have trailing non-user items.
  const inputOwner = items => items.findLast(isUserMessage);
  function remember(item, paths, turnId, refs) {
    if (!Array.isArray(paths) || !paths.length) return;
    const callId = isToolOutput(item) ? toolOutputId(item) : null;
    references.set(item, paths.map((path, index) => {
      const target = imageTarget(turnId, callId, index, targets);
      const slot = { target, path, ref: refs?.[index] };
      targets.set(target, slot);
      return slot;
    }));
    return references.get(item)[0].target;
  }
  function bindPages(item, pdfs, turnId, offset = 0) {
    const pages = pdfImages(pdfs);
    if (!pages.length) return;
    const callId = isToolOutput(item) ? toolOutputId(item) : null;
    references.set(item, pages.map(({ path, reference, image, tokens }, i) => {
      const slot = { path: image.path, ref: image, reference, label: path + ' ' + reference, pageKey: pageImageKey(image), tokens };
      if (turnId == null) slot.pending = image;
      else {
        slot.target = imageTarget(turnId, callId, offset + i, targets);
        targets.set(slot.target, slot);
      }
      return slot;
    }));
  }

  function pageKeys(items) {
    return new Set(items.flatMap(slotsOf).filter(slot => slot.reference && !slot.placeholder).map(slot => slot.pageKey));
  }

  // Freeze reference-only occurrences on acceptance. A later eviction or
  // compaction must not add an image to an earlier, verbatim question.
  function recordPdfs(items, pdfs) {
    const seen = pageKeys(items);
    return pdfs.map(pdf => ({ ...pdf, pages: pdf.pages.map(page => page.kind === 'text' ? page : {
      ...page, images: page.images.map(({ part, image }) => {
        const key = pageImageKey(image);
        if (seen.has(key)) return { part, referenceOnly: true };
        seen.add(key);
        return { part, image: imageRef(image) };
      }),
    }) }));
  }

  function apply(changes) {
    for (const change of changes) {
      const slot = targets.get(change.target);
      // A withdrawn target is absent from effective history.
      if (!slot || slot.placeholder) continue;
      if (change.placeholder) slot.placeholder = change.placeholder;
      else slot.ref = change.ref;
    }
  }

  function retainedSlots(items) {
    const seen = new Set();
    return items.flatMap(slotsOf).filter(slot => {
      if (slot.placeholder) return false;
      if (!slot.reference) return true;
      if (seen.has(slot.pageKey)) return false;
      seen.add(slot.pageKey);
      return true;
    });
  }

  const imageKeys = slots => slots.map(slot => slot.ref?.sha256 ?? slot.path);
  const pdfTokens = slots => slots.reduce((sum, slot) => sum + (slot.tokens ?? 0), 0);

  function project(items, protocol, selected, evicted) {
    const results = new Map();
    const projected = items.map(item => {
      const slots = slotsOf(item);
      if (!slots.length) return item;
      const images = slots.flatMap(slot => {
        const placeholder = slot.placeholder ?? evicted?.get(slot);
        if (placeholder) return [{ placeholder }];
        const image = selected?.get(slot);
        if (slot.reference && !image) return [];
        if (selected && !image) return [{ placeholder: 'Image unavailable or not authorized in this session.' }];
        return [{ path: slot.path, label: slot.label, url: image?.url }];
      });
      if (!images.length) return item;
      if (!isToolOutput(item)) return protocol.imageMessage(messageText(item), images);
      results.set(item, { images });
      return item;
    });
    return protocol.imageToolResults(projected, results);
  }

  return {
    remember, apply, recordPdfs, bindPages, pageKeys,
    stageInput(items, images = [], pdfs, pdfIndex) {
      bindPages(items[pdfIndex], pdfs);
      if (images.length) references.set(inputOwner(items), images.map(pending => ({ path: pending.path, pending, ref: pending })));
    },
    rememberInput(items, paths, turnId, refs, pdfs, pdfIndex) {
      bindPages(items[pdfIndex], pdfs, turnId, refs?.length ?? 0);
      if (!refs?.length) return;
      const item = inputOwner(items);
      if (item) remember(item, paths, turnId, refs);
    },
    copy(from, to) { if (references.has(from)) references.set(to, references.get(from)); },
    // Use the same placeholder text and tool framing for local estimates.
    estimate(items, protocol, turn, allowlist) {
      const slots = items.flatMap(slotsOf);
      if (!slots.some(slot => slot.reference)) {
        return { history: slots.length ? project(items, protocol) : items,
          imageKeys: imageKeys(slots.filter(slot => !slot.placeholder)), pdfImageTokens: 0 };
      }
      const { selected, evicted } = estimateImages(slots, turn, allowlist);
      const kept = [...selected.keys()];
      return { history: project(items, protocol, selected, evicted), imageKeys: imageKeys(kept), pdfImageTokens: pdfTokens(kept) };
    },
    // Compaction measures the retained prefix after selection against the full history.
    hasImages(item) {
      // Imported history can also carry inline image parts.
      return slotsOf(item).some(slot => !slot.placeholder) || [item.content, item.output].some(parts =>
        Array.isArray(parts) && parts.some(part => part?.type === 'input_image' || part?.type === 'image_url'));
    },
    keys(items) { return imageKeys(retainedSlots(items)); },
    pdfTokens(items) { return pdfTokens(retainedSlots(items)); },
    async materialize(items, options) {
      const slots = (options.active ?? items).flatMap(slotsOf);
      if (!slots.length) return items;
      const { selected, changes } = await selectImages(slots, options);
      if (changes.length) {
        await options.commit(changes);
        apply(changes);
      }
      return project(items, options.protocol, selected);
    },
  };
}

module.exports = { createImageHistory, imageReadFailure };
