const { isToolOutput, isUserMessage, messageText, toolOutputId } = require('./protocol');
const { imageTarget } = require('./session-format');
const { selectImages } = require('./image-selection');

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

  function project(items, protocol, selected) {
    const results = new Map();
    const projected = items.map(item => {
      const slots = slotsOf(item);
      if (!slots.length) return item;
      const images = slots.map(slot => {
        if (slot.placeholder) return { placeholder: slot.placeholder };
        if (!selected) return { path: slot.path };
        const image = selected.get(slot);
        return image ? { path: slot.path, url: image.url } : { placeholder: 'Image unavailable or not authorized in this session.' };
      });
      if (!isToolOutput(item)) return protocol.imageMessage(messageText(item), images);
      results.set(item, { images });
      return item;
    });
    return protocol.imageToolResults(projected, results);
  }

  return {
    remember, apply,
    stageInput(items, images) {
      references.set(inputOwner(items), images.map(pending => ({ path: pending.path, pending, ref: pending })));
    },
    rememberInput(items, paths, turnId, refs) {
      if (!refs?.length) return;
      const item = inputOwner(items);
      if (item) remember(item, paths, turnId, refs);
    },
    copy(from, to) { if (references.has(from)) references.set(to, references.get(from)); },
    // Use the same placeholder text and tool framing for local estimates.
    estimateItems(items, protocol) {
      return items.some(item => references.has(item)) ? project(items, protocol) : items;
    },
    keys(items) {
      return items.flatMap(slotsOf).filter(slot => !slot.placeholder).map(slot => slot.ref?.sha256 ?? slot.path);
    },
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
