const { omissionReason } = require('./image-selection');

// Shared pending/history projection; resources and full previews belong to the host.
// Keep only display ratios in memory, so a missing source can preserve a known
// preview shape without adding image metadata or bytes to the session log.
const imageRatios = new WeakMap();

// `slotAt(index)` gives what was sent for a history image: its retained ref and
// the text that replaced it, if any. Read it on every paint, because a question
// is shown before the provider accepts it. Returns one handle per card.
function renderImages({ parent, paths, environment, translate, slotAt = () => null, onRemove = null }) {
  if (!paths?.length) return [];
  const { ui, images } = environment;
  let ratios = imageRatios.get(environment);
  if (!ratios) { ratios = new Map(); imageRatios.set(environment, ratios); }
  const group = ui.createEl(parent, 'div', { cls: 'scholar-quick-ask-images' });
  return paths.map((path, index) => {
    const card = ui.createEl(group, 'div', { cls: 'scholar-quick-ask-image-card' });
    if (ratios.has(path)) card.style.aspectRatio = ratios.get(path);
    const preview = ui.createEl(card, 'button', { cls: 'scholar-quick-ask-image-preview',
      attributes: { type: 'button', 'aria-label': `${translate('images.preview')}: ${path}` } });
    ui.setTooltip(preview, path);
    let running = false, again = false, shown = path, resource = null;
    preview.addEventListener('click', () => { if (resource) ui.previewImage(shown, resource, preview); });

    async function locate() {
      const slot = slotAt(index);
      const recorded = slot?.placeholder ? omissionReason(slot.placeholder) : null;
      // A changed or missing image stays omitted whatever its file does now.
      const verify = slot?.ref && (!recorded || recorded === 'limit');
      const found = verify ? await images.inspect(slot.ref) : { path };
      const url = found.path ? await images.resourcePath(found.path) : null;
      return { url, path: found.path ?? path, reason: recorded ?? found.reason ?? (url ? null : 'missing'),
        picture: Boolean(url) && !found.reason && (!recorded || recorded === 'limit'), sent: Boolean(slot) };
    }

    function show(next) {
      ({ path: shown, url: resource } = next);
      const { reason } = next;
      ui.clear(preview);
      preview.disabled = !resource;
      preview.classList.toggle('is-missing', Boolean(reason));
      ui.setTooltip(preview, reason && next.sent ? `${path}\n${translate(`images.${reason}Tip`)}` : path);
      if (!next.picture) { ui.missingImage(preview, translate(`images.${reason}`)); return; }
      const image = ui.createEl(preview, 'img', { attributes: { src: resource, alt: path, loading: 'lazy' } });
      image.addEventListener('load', () => {
        if (!image.isConnected || !image.naturalWidth || !image.naturalHeight) return;
        const ratio = `${image.naturalWidth} / ${image.naturalHeight}`;
        ratios.set(path, ratio);
        card.style.aspectRatio = ratio;
      }, { once: true });
      image.addEventListener('error', () => { if (image.isConnected) show({ path, url: null, reason: 'missing' }); }, { once: true });
      if (reason) ui.createEl(preview, 'span', { cls: 'scholar-quick-ask-image-missing-label', text: translate(`images.${reason}`) });
    }

    // One lookup at a time. Changes during it, however many, cost one more.
    async function refresh() {
      again = true;
      if (running) return;
      running = true;
      let next;
      while (again) {
        again = false;
        next = await Promise.resolve().then(locate).catch(() => ({ path, url: null, reason: 'missing' }));
      }
      running = false;
      if (preview.isConnected) show(next);
    }
    refresh();

    if (onRemove) {
      const remove = ui.createEl(card, 'button', { cls: 'scholar-quick-ask-image-remove',
        attributes: { type: 'button', 'aria-label': translate('images.remove') } });
      ui.setIcon(remove, 'x');
      remove.addEventListener('click', () => onRemove(path));
    }
    return { refresh, affectedBy(change) {
      const slot = slotAt(index);
      if (!slot || !preview.isConnected) return false;
      if (change.targets) return change.targets.has(slot.target);
      const files = [change.path, change.oldPath];
      // A file of the same size may be the lost image under a new name.
      return files.includes(shown) || files.includes(slot.ref.storedPath ?? slot.ref.path)
        || ((running || !resource) && change.size === slot.ref.size);
    } };
  });
}

module.exports = { renderImages };
