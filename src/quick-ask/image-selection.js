const { imageError, encodedSize, REQUEST_IMAGE_BYTES } = require('./images');
const { imageRef, imageTarget } = require('./session-format');
const { pageImageKey } = require('./pdf-input');

const MAX_COUNT = 100;
function fits(images) {
  return images.length <= MAX_COUNT && images.reduce((bytes, image) => bytes + encodedSize(image), 0) <= REQUEST_IMAGE_BYTES;
}

// A turn owns all transient bytes. Explicit new tool calls read the current
// file, while replay of each accepted result reuses that call's exact bytes.
function createImageTurn(turnId, attachments = [], pages = []) {
  const current = new Map(), reads = new Map();
  for (const image of pages) {
    current.set(pageImageKey(image), image);
    reads.set(image.storedPath, image);
  }
  if (!fits([...attachments, ...current.values()])) throw imageError('IMAGE_TOTAL');
  for (const [index, image] of attachments.entries()) {
    current.set(imageTarget(turnId, null, index), image);
    reads.set(image.path, image);
    if (image.storedPath) reads.set(image.storedPath, image);
  }
  return {
    current, reads,
    acceptPages(pages) {
      const added = new Map(pages.map(({ image }) => [pageImageKey(image), image]));
      if (!fits([...new Map([...current, ...added]).values()])) return false;
      for (const [key, image] of added) {
        current.set(key, image);
        this.reads.set(image.storedPath, image);
      }
      return true;
    },
    accept(call, image) {
      if (!fits([...current.values(), image])) return false;
      current.set(call, image);
      return true;
    },
    // Bind in provider order, even if parallel reads completed out of order.
    bindResult(call, target) {
      const image = current.get(call);
      if (!image) return;
      current.delete(call);
      current.set(target ?? imageTarget(turnId, call.callId, 0, current), image);
      return image;
    },
  };
}

const OMITTED = {
  missing: 'could not be found.',
  changed: 'has changed since it was sent. Call get-image to view the current version.',
  limit: 'was removed to stay within the request size limit. Call get-image to view it again.',
};
const PDF_OMITTED = {
  missing: 'could not be found. Call read-pdf-pages to view it again.',
  changed: 'has changed since it was sent. Call read-pdf-pages to view it again.',
  limit: 'was removed to stay within the request size limit. Call read-pdf-pages to view it again.',
};
function omitted({ path, reference }, reason) {
  if (reference) return `[Image omitted: ${reference} ${PDF_OMITTED[reason]}]`;
  return `[Image omitted: "${path}" ${OMITTED[reason]}]`;
}
// A PDF page image dropped for the request limit, as recorded.
const isPdfLimitOmission = placeholder => placeholder.endsWith(` ${PDF_OMITTED.limit}]`);
// The recorded text is the only durable form of the reason.
function omissionReason(placeholder) {
  return Object.keys(OMITTED).find(reason => placeholder.endsWith(` ${OMITTED[reason]}]`)
    || placeholder.endsWith(` ${PDF_OMITTED[reason]}]`)) ?? 'missing';
}

async function resolve(slot, source, current, reads) {
  if (slot.pending) return slot.pending;
  if (current.has(slot.target)) return current.get(slot.target);
  const path = slot.ref?.storedPath ?? slot.path;
  if (!reads.has(path)) {
    try {
      const [image] = await source.readForSend([path], { exact: Boolean(slot.ref) });
      if (image && image.path !== path) throw imageError('IMAGE_READ', path);
      reads.set(path, image ?? null);
      if (image?.storedPath) reads.set(image.storedPath, image);
    } catch (error) {
      if (['IMAGE_MISSING', 'ENOENT', 'IMAGE_PATH'].includes(error.code)) reads.set(path, null);
      else if (['IMAGE_FORMAT', 'IMAGE_SIZE'].includes(error.code)) reads.set(path, { changed: true });
      else throw imageError('IMAGE_READ', path);
    }
  }
  let image = reads.get(path);
  if (!image && slot.ref && !slot.reference && source.recover) {
    const key = JSON.stringify([path, slot.ref.sha256]);
    try {
      if (!reads.has(key)) reads.set(key, await source.recover(slot.ref));
      image = reads.get(key);
    } catch { throw imageError('IMAGE_READ', path); }
  }
  if (!image) return { placeholder: omitted(slot, 'missing') };
  if (image.changed || (slot.ref && (image.size !== slot.ref.size || image.sha256 !== slot.ref.sha256)))
    return { placeholder: omitted(slot, 'changed') };
  return image;
}

function checkCancellation(signal) {
  if (signal?.aborted) throw Object.assign(new Error('Image selection aborted'), { name: 'AbortError' });
}

// Trim a request-local map in provider order. Estimates use sizes in place of bytes.
function applyImageLimits(selected, current, pendingImages = []) {
  const evicted = new Map();
  let count = selected.size + pendingImages.length;
  let bytes = [...selected.values(), ...pendingImages].reduce((sum, image) => sum + encodedSize(image), 0);
  if (count > MAX_COUNT || bytes > REQUEST_IMAGE_BYTES) {
    for (const [slot, image] of selected) {
      if (slot.pending || current.has(slot.target) || (slot.reference && current.has(slot.pageKey))) continue;
      evicted.set(slot, omitted(slot, 'limit'));
      selected.delete(slot);
      count--;
      bytes -= encodedSize(image);
      if (count <= 75 && bytes <= 33_750_000) break;
    }
    if (count > MAX_COUNT || bytes > REQUEST_IMAGE_BYTES) throw imageError('IMAGE_TOTAL');
  }
  return evicted;
}

function eligible(slot, allowlist, pages) {
  return !slot.placeholder && (slot.reference ? !pages.has(slot.pageKey) : slot.pending || allowlist.has(slot.path));
}

function estimateImages(slots, turn, allowlist) {
  const selected = new Map();
  // A draft can be priced before its turn exists. Protect repeated pages too.
  const current = turn?.current ?? new Set(slots.filter(slot => slot.pending && slot.reference).map(slot => slot.pageKey));
  const pages = new Set();
  for (const slot of slots) {
    if (!eligible(slot, allowlist, pages)) continue;
    if (slot.reference) pages.add(slot.pageKey);
    // Legacy images without a recorded size still occupy one slot.
    selected.set(slot, { size: slot.ref?.size ?? 0 });
  }
  const evicted = applyImageLimits(selected, current);
  return { selected, evicted };
}

// Decide against the complete active history, before projecting a summary
// prefix or converting any slot to a protocol-specific image block.
async function selectImages(slots, { source, turn = createImageTurn(), pendingImages = [], signal, allowlist }) {
  // Publish reads only after the complete selection succeeds.
  const reads = new Map(turn.reads);
  const selected = new Map(), changes = new Map(), pages = new Set();
  const omit = (slot, placeholder) => changes.set(slot.target, { target: slot.target, placeholder });
  for (const slot of slots) {
    if (!eligible(slot, allowlist, pages)) continue;
    checkCancellation(signal);
    const image = await resolve(slot, source, turn.current, reads);
    if (image.placeholder) omit(slot, image.placeholder);
    else {
      if (slot.reference) pages.add(slot.pageKey);
      selected.set(slot, image);
      if (!slot.ref) changes.set(slot.target, { target: slot.target, ref: { ...imageRef(image), path: slot.path } });
    }
  }
  checkCancellation(signal);
  for (const [slot, placeholder] of applyImageLimits(selected, turn.current, pendingImages)) omit(slot, placeholder);
  // One read can back both an omitted occurrence and a surviving one.
  const keep = new Set([...selected.values(), ...turn.current.values()]);
  for (const [key, image] of reads) if (image && !keep.has(image)) reads.delete(key);
  turn.reads = reads;
  return { selected, changes: [...changes.values()] };
}

module.exports = { isPdfLimitOmission, omissionReason, createImageTurn, selectImages, estimateImages };
