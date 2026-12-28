const { imageMime, imageError, validateImage } = require('./images');

const MAX_SIDE = 3000;
const MAX_BYTES = 7_000_000;

// Chromium ImageEncoder::ComputeWebpOptions selects kLossless only at 1.0.
// https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/image-encoders/image_encoder.cc
// Only a top-level VP8L chunk marks the source or output as lossless, even with VP8X.
function losslessWebp(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = data.getUint32(offset);
    const size = data.getUint32(offset + 4, true);
    if (offset + 8 + size > bytes.length || type === 0x56503820) return false; // VP8
    if (type === 0x5650384c) return size > 0 && bytes[offset + 8] === 0x2f; // VP8L
    offset += 8 + size + (size % 2);
  }
  return false;
}

async function resizeImage(bytes, path, owner) {
  const mime = imageMime(path);
  const bitmap = await owner.createImageBitmap(new owner.Blob([bytes], { type: mime }));
  try {
    const { width, height } = bitmap;
    const longest = Math.max(width, height);
    if (!(width > 0 && height > 0)) throw imageError('IMAGE_FORMAT', path);
    if (longest <= MAX_SIDE && bytes.length <= MAX_BYTES) return bytes;
    const canvas = owner.document.createElement('canvas');
    const keepLosslessWebp = mime === 'image/webp' && losslessWebp(bytes);
    const quality = mime === 'image/png' || keepLosslessWebp ? 1 : 0.85;
    let side = Math.min(MAX_SIDE, longest);
    while (side >= 1) {
      canvas.width = Math.max(1, Math.round(width * side / longest));
      canvas.height = Math.max(1, Math.round(height * side / longest));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, mime, quality));
      if (blob?.type !== mime) throw imageError('IMAGE_FORMAT', path);
      if (blob.size <= MAX_BYTES) {
        const data = validateImage(await blob.arrayBuffer(), path);
        if (keepLosslessWebp && !losslessWebp(data)) throw imageError('IMAGE_FORMAT', path);
        return data;
      }
      side = Math.floor(side * Math.min(0.9, Math.sqrt(MAX_BYTES / blob.size)));
    }
    throw imageError('IMAGE_SIZE', path);
  } finally { bitmap.close(); }
}

module.exports = { resizeImage, MAX_SIDE };
