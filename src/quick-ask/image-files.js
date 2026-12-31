const { imageMime, imageError, validateImage, validateImageBatch, prepareImages,
  imageHash, preparedImage, readImage } = require('./images');
const { resizeImage } = require('./image-resize');

// A sibling installation can use a different config directory. Classification
// for display does not grant permission to read that directory.
function isImageCachePath(path, directory) {
  return (directory && path.startsWith(directory + '/'))
    || /^[^/]+\/plugins\/(quick-ask|scholar-workbench)\/quick-ask\/image-cache\//.test(path);
}

function createImageFiles({ adapter, directory, files, readable, owner, encodeBase64 }) {
  const source = {
    stat: path => adapter.stat(path),
    readBinary: path => adapter.readBinary(path),
    validate: (data, path) => resizeImage(data, path, owner()),
    store, encodeBase64,
  };

  // Visible Vault files only. The two plugin directories are never search roots.
  async function find({ path, size, sha256 }) {
    for (const file of files()) {
      if (file.stat?.size !== size || imageMime(file.path) !== imageMime(path)) continue;
      try {
        if (!readable(file.path)) continue;
        const data = await readImage(source, file.path);
        if (data.length === size && await imageHash(data) === sha256) return { path: file.path, data };
      } catch (error) {
        if (!['IMAGE_MISSING', 'IMAGE_FORMAT', 'IMAGE_PATH', 'IMAGE_SIZE'].includes(error.code)) throw error;
      }
    }
    return null;
  }

  async function store(name, data) {
    const sha256 = await imageHash(data);
    const match = await find({ path: name, size: data.length, sha256 });
    if (match) return match.path;
    const extension = imageMime(name) === 'image/jpeg' ? 'jpg' : name.split('.').at(-1).toLowerCase();
    return cache(data, sha256, extension);
  }

  async function cache(data, sha256, extension) {
    const path = `${directory}/${sha256}.${extension}`;
    if (await adapter.exists(path)) {
      const stat = await adapter.stat(path);
      if (stat?.size === data.length) {
        try {
          if (await imageHash(await readImage(source, path)) === sha256) return path;
        } catch (error) {
          if (error.code !== 'IMAGE_FORMAT') throw error;
        }
      }
    }
    let folder = '';
    for (const part of directory.split('/')) {
      folder = folder ? `${folder}/${part}` : part;
      try { await adapter.mkdir(folder); } catch (error) { if (!await adapter.exists(folder)) throw error; }
    }
    await adapter.writeBinary(path, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    return path;
  }

  return {
    cacheDirectory: directory,
    // PDF page labels are display paths only. Always keep the bytes in this plugin.
    async storePdfImage(path, data) {
      const image = await preparedImage(path, data, source, null, 'image/webp');
      image.storedPath = await cache(data, image.sha256, 'webp');
      return image;
    },
    async readForSend(paths, options) {
      for (const path of paths) if (!readable(path)) throw imageError('IMAGE_PATH', path);
      return prepareImages(paths, source, options);
    },
    async recover(ref) {
      const match = await find(ref);
      return match && preparedImage(ref.path, match.data, source, match.path);
    },
    // For display only: the same verdict the next request would reach, without
    // recording it. Unreadable bytes are no evidence of a change.
    async inspect(ref) {
      const path = ref.storedPath ?? ref.path;
      if (readable(path) && await adapter.exists(path)) {
        let same = (await adapter.stat(path))?.size === ref.size;
        try { same &&= await imageHash(await readImage(source, path)) === ref.sha256; }
        catch (error) {
          if (error.code !== 'IMAGE_FORMAT') return { path };
          same = false;
        }
        return same ? { path } : { path, reason: 'changed' };
      }
      const match = await find(ref);
      return match ? { path: match.path } : { path: null, reason: 'missing' };
    },
    async resourcePath(path) {
      if (!readable(path) || !await adapter.exists(path)) return null;
      return adapter.getResourcePath(path);
    },
    async importFiles(files) {
      const inputs = Array.from(files ?? []);
      validateImageBatch(inputs);
      const paths = [];
      for (const file of inputs) {
        const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[file.type];
        const name = imageMime(file.name) ? file.name : `pasted-image.${extension}`;
        const data = validateImage(await file.arrayBuffer(), name);
        let resized;
        try { resized = await source.validate(data, name); }
        catch { throw imageError('IMAGE_FORMAT', name); }
        paths.push(await store(name, resized));
      }
      return paths;
    },
  };
}

module.exports = { createImageFiles, isImageCachePath };
