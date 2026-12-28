// Image bytes are transient request data. Keep only references to the sent bytes in JSONL.
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_MAX_COUNT = 20;
const REQUEST_IMAGE_BYTES = 45_000_000;
const encodedSize = image => 4 * Math.ceil(image.size / 3);
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function imageError(code, path = '') {
  return Object.assign(new Error(`${code}${path ? `: ${path}` : ''}`), { code, path });
}

function imageMime(path) {
  return typeof path === 'string' ? MIME[path.split('.').at(-1).toLowerCase()] ?? null : null;
}

function imagePaths(paths = []) {
  return [...new Set(paths)].map(path => {
    if (typeof path !== 'string' || !path || /[\\\r\n\0]/.test(path) || path.startsWith('/')
      || path.includes(':') || path.split('/').some(part => !part || part === '.' || part === '..')) throw imageError('IMAGE_PATH', path);
    if (!imageMime(path)) throw imageError('IMAGE_FORMAT', path);
    return path;
  });
}

function validateImageBatch(files) {
  if (files.length > IMAGE_MAX_COUNT) throw imageError('IMAGE_COUNT');
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw imageError('IMAGE_MISSING', file.path);
    if (file.size > IMAGE_MAX_BYTES) throw imageError('IMAGE_SIZE', file.path);
  }
}

function byteView(bytes) {
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (Object.prototype.toString.call(bytes) === "[object ArrayBuffer]") return new Uint8Array(bytes);
  throw imageError('IMAGE_READ');
}

function validateImage(bytes, path) {
  const data = byteView(bytes);
  const mime = imageMime(path);
  const png = [137, 80, 78, 71, 13, 10, 26, 10];
  const matches = mime === 'image/png' ? png.every((value, index) => data[index] === value)
    : mime === 'image/jpeg' ? data[0] === 255 && data[1] === 216 && data[2] === 255
      : mime === 'image/webp' ? [82, 73, 70, 70].every((value, index) => data[index] === value)
        && [87, 69, 66, 80].every((value, index) => data[index + 8] === value) : false;
  if (!matches) throw imageError('IMAGE_FORMAT', path);
  validateImageBatch([{ path, size: data.byteLength }]);
  return data;
}

// No Node/DOM dependency and no spread of an entire image onto the call stack.
function base64(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const chunks = [];
  let chunk = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index], b = bytes[index + 1], c = bytes[index + 2];
    chunk += alphabet[a >> 2] + alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]
      + (index + 1 < bytes.length ? alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)] : '=')
      + (index + 2 < bytes.length ? alphabet[c & 63] : '=');
    if (chunk.length >= 16384) { chunks.push(chunk); chunk = ''; }
  }
  chunks.push(chunk);
  return chunks.join('');
}

async function imageHash(data) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readImage(source, path) {
  try {
    const stat = await source.stat(path);
    if (stat === null) throw imageError('IMAGE_MISSING', path);
    if (!Number.isSafeInteger(stat?.size)) throw imageError('IMAGE_READ', path);
    if (stat.size === 0) throw imageError('IMAGE_FORMAT', path);
    validateImageBatch([{ path, size: stat.size }]);
    const bytes = await source.readBinary(path);
    if (bytes?.byteLength !== stat.size) throw imageError('IMAGE_READ', path);
    return validateImage(bytes, path);
  } catch (error) {
    if (error.code?.startsWith('IMAGE_')) throw error;
    throw imageError(error.code === 'ENOENT' ? 'IMAGE_MISSING' : 'IMAGE_READ', path);
  }
}

async function preparedImage(path, data, source, storedPath, mime) {
  const sha256 = await imageHash(data);
  // Projection reads the URL only after verification, limits and commit.
  // Keep just one representation for later requests in this turn.
  let url;
  return { path, size: data.byteLength, sha256, ...(mime && { mime }), ...(storedPath && storedPath !== path && { storedPath }),
    get url() {
      if (!url) {
        const encoded = source.encodeBase64 ? source.encodeBase64(data) : base64(data);
        url = `data:${mime ?? imageMime(path)};base64,${encoded}`;
        data = null;
      }
      return url;
    },
  };
}

async function prepareImages(paths, source, { exact = false } = {}) {
  const references = imagePaths(paths);
  if (references.length > IMAGE_MAX_COUNT) throw imageError('IMAGE_COUNT');
  const images = [];
  let total = 0;
  for (const path of references) {
    const original = await readImage(source, path);
    // Stored bytes were already decoded. Never re-encode them on replay.
    let data = original;
    if (!exact && source.validate) {
      try { data = await source.validate(original, path) ?? original; }
      catch { throw imageError('IMAGE_FORMAT', path); }
    }
    total += encodedSize({ size: data.byteLength });
    if (!exact && total > REQUEST_IMAGE_BYTES) throw imageError('IMAGE_TOTAL');
    const storedPath = data !== original ? await source.store(path, data) : null;
    images.push(await preparedImage(path, data, source, storedPath));
  }
  return images;
}

module.exports = { imageMime, imagePaths, imageError, validateImage, validateImageBatch, prepareImages,
  imageHash, preparedImage, readImage, IMAGE_MAX_BYTES, IMAGE_MAX_COUNT, encodedSize, REQUEST_IMAGE_BYTES };
