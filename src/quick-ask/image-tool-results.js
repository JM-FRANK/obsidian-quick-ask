const { isToolOutput, isUserMessage, messageText, toolOutputId } = require('./protocol');
const { pageImageKey, pdfImageParts, orderedPdfs } = require('./pdf-input');
const { imageTarget, imageRef } = require('./session-format');
const { selectImages, estimateImages } = require('./image-selection');
const { isImageCachePath } = require('./image-files');

function imageReadFailure(error) {
  const code = ['IMAGE_SIZE', 'IMAGE_TOTAL', 'IMAGE_COUNT', 'IMAGE_FORMAT', 'IMAGE_MISSING', 'IMAGE_READ'].includes(error?.code)
    ? error.code : 'IMAGE_MISSING';
  return `Image read failed (${code}).`;
}

// Connection projections can copy native items. Keep the same slots on both
// objects, without attaching application fields or bytes to provider history.
function createImageHistory(cacheDirectory) {
  const references = new WeakMap(), targets = new Map();
  const pageSources = new Map();
  const slotsOf = item => references.get(item)?.slots ?? [];
  // Live input ends with the question. Replayed input can have trailing non-user items.
  const inputOwner = items => items.findLast(isUserMessage);
  function bindImages(item, slots) {
    // Resized Vault attachments keep the original path even if storedPath is cached.
    const labels = isUserMessage(item) ? slots.map(({ path }) => isImageCachePath(path, cacheDirectory) ? undefined : path) : undefined;
    references.set(item, { slots, labels });
  }
  function remember(item, paths, turnId, refs) {
    if (!Array.isArray(paths) || !paths.length) return;
    const callId = isToolOutput(item) ? toolOutputId(item) : null;
    const slots = paths.map((path, index) => {
      const target = imageTarget(turnId, callId, index, targets);
      const slot = { target, path, ref: refs?.[index] };
      targets.set(target, slot);
      return slot;
    });
    bindImages(item, slots);
    return slots[0].target;
  }
  function bindPages(item, pdfs, turnId, offset = 0) {
    const pages = pdfImageParts(pdfs);
    if (!pages.length) return;
    const callId = isToolOutput(item) ? toolOutputId(item) : null;
    // Every reference shares its original slot and durable omission target.
    // Only stored images advance the position within the turn or tool call.
    // Labels belong to the occurrence. A retained reference may carry
    // dimensions even when its original source was recorded without them.
    const slots = [], labels = [];
    for (const { path, reference, image, tokens, label } of pages) {
      const key = path + ' ' + reference;
      if (!image) {
        const source = pageSources.get(key);
        if (source) {
          slots.push(source);
          labels.push(label);
        }
        continue;
      }
      const slot = { path: image.path, ref: image, reference, pageKey: pageImageKey(image), tokens };
      if (turnId == null) slot.pending = image;
      else {
        slot.target = imageTarget(turnId, callId, offset++, targets);
        targets.set(slot.target, slot);
        pageSources.set(key, slot);
      }
      slots.push(slot);
      labels.push(label);
    }
    references.set(item, { slots, labels });
  }

  function pageKeys(items) {
    return new Set(items.flatMap(slotsOf).filter(slot => slot.reference && !slot.placeholder).map(slot => slot.pageKey));
  }

  // A reference carries no version. Replay binds it to the most recent
  // source at this display path, including earlier parts of this input.
  function recordPdfs(items, pdfs) {
    const latest = new Map();
    for (const slot of items.flatMap(slotsOf)) {
      if (slot.reference) latest.set(slot.path, slot.placeholder ? null : slot.pageKey);
    }
    return orderedPdfs(pdfs, true).map(pdf => ({ ...pdf, pages: pdf.pages.map(page => !page.images ? page : {
      ...page, images: page.images.map(({ part, image }) => {
        const key = pageImageKey(image);
        if (latest.get(image.path) === key) return { part, referenceOnly: true };
        latest.set(image.path, key);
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

  function retainedSlots(items, seen = new Set()) {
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
    const results = new Map(), emitted = new Set();
    const projected = items.map(item => {
      const slots = slotsOf(item);
      if (!slots.length) return item;
      const { labels } = references.get(item);
      const images = slots.flatMap((slot, index) => {
        if (emitted.has(slot)) return [];
        emitted.add(slot);
        const placeholder = slot.placeholder ?? evicted?.get(slot);
        if (placeholder) return [{ placeholder }];
        const image = selected?.get(slot);
        if (slot.reference && !image) return [];
        if (selected && !image) return [{ placeholder: 'Image unavailable or not authorized in this session.' }];
        return [{ path: slot.path, label: labels?.[index], url: image?.url }];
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
      if (images.length) bindImages(inputOwner(items), images.map(pending => ({ path: pending.path, pending, ref: pending })));
    },
    rememberInput(items, paths, turnId, refs, pdfs, pdfIndex) {
      bindPages(items[pdfIndex], pdfs, turnId, refs?.length ?? 0);
      if (!refs?.length) return;
      const item = inputOwner(items);
      if (item) remember(item, paths, turnId, refs);
    },
    copy(from, to) { if (references.has(from)) references.set(to, references.get(from)); },
    // Compaction prices one item per history position. Full tool projection
    // can insert extra messages, so expand only the labeled questions here.
    withAttachmentLabels(items, protocol) {
      return items.map(item => {
        const bound = references.get(item);
        if (!bound?.labels?.some((label, i) => label && !bound.slots[i].reference && !bound.slots[i].placeholder)) return item;
        return project([item], protocol)[0];
      });
    },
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
    pdfTokens(items, seen) { return pdfTokens(retainedSlots(items, seen)); },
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
