const { pdfImages } = require('./pdf-input');
const { imageMime, imagePaths } = require('./images');
const { imageDraftPaths } = require('./image-drafts');
const { isWritableSession, QuickAskSessionStore } = require('./sessions');

function referencedPaths(log) {
  if (!isWritableSession(log) || log.tornTail || log.records.length !== log.nextSeq) throw new Error('Uncertain image ownership');
  const paths = new Set();
  for (const { kind, payload = {} } of log.records) {
    if (kind === 'history/input' || kind === 'history/output') for (const { image } of pdfImages(payload.pdfs)) paths.add(image.storedPath);
    for (const path of [...(payload.images ?? []), ...(payload.imagePaths ?? []),
      ...imageDraftPaths(payload.editDraft), ...imageDraftPaths(payload.draft)]) paths.add(path);
    for (const ref of [...(payload.retainedImages ?? []), ...(payload.changes ?? []).map(change => change.ref)]) {
      if (ref) {
        paths.add(ref.path);
        if (ref.storedPath) paths.add(ref.storedPath);
      }
    }
  }
  return paths;
}

// Single deletion considers only files belonging to the removed session.
// Clear-all may also remove orphaned imports. Neither trusts the derived index
// as a complete list of logs or a path supplied by an imported conversation.
async function cleanupImages({ store, deleted, deletedDraft, drafts, openDrafts, busy }) {
  const adapter = store.pluginData.dataAdapter;
  const directory = `${store.directory}/image-cache`;
  const own = path => path.startsWith(directory + '/') && !path.slice(directory.length + 1).includes('/') && imageMime(path);
  try {
    if (busy()) return;
    const candidates = deleted && referencedPaths(deleted);
    if (candidates) {
      for (const path of [...imageDraftPaths(deletedDraft), ...imageDraftPaths(deletedDraft?.failedSubmission?.submission)])
        candidates.add(path);
      if (![...candidates].some(own)) return;
    }
    // If a session was written or imported during this scan, the snapshot
    // no longer establishes which cache paths are safe to delete.
    const writers = new Map(store.tails);
    await Promise.all(writers.values());
    const protectedPaths = new Set();
    // An imported session can still point into the exporting host's cache.
    const stores = [store];
    const host = /^(.*\/plugins\/)(quick-ask|scholar-workbench)\/quick-ask$/.exec(store.directory);
    if (host) {
      const pluginDirectory = host[1] + (host[2] === 'quick-ask' ? 'scholar-workbench' : 'quick-ask');
      const sibling = new QuickAskSessionStore({ pluginData: { dataAdapter: adapter, pluginDirectory } });
      if (await adapter.exists(sibling.sessionsDirectory)) stores.push(sibling);
    }
    for (const owner of stores) {
      const listed = await adapter.list(owner.sessionsDirectory);
      if (!Array.isArray(listed.files)) return;
      const logs = new Set(listed.files);
      if (owner.index?.sessions.some(({ id }) => !logs.has(owner.adapterPathFor(id)))) return;
      for (const path of logs) {
        if (!path.endsWith('.jsonl')) continue;
        const id = path.slice(owner.sessionsDirectory.length + 1, -6);
        if (owner.adapterPathFor(id) !== path) return;
        const log = await owner.readLog(id);
        if (log.header?.sessionId !== id) return;
        for (const ref of referencedPaths(log)) protectedPaths.add(ref);
      }
    }
    const files = await adapter.list(directory);
    for (const path of files.files) {
      if (!own(path)) continue;
      imagePaths([path]);
      if ((candidates && !candidates.has(path)) || protectedPaths.has(path)) continue;
      // A draft may have changed during any of the preceding awaits.
      if (busy() || (store.tails && (store.tails.size !== writers.size ||
          [...writers].some(([id, tail]) => store.tails.get(id) !== tail)))) return;
      const used = [...drafts.values(), ...openDrafts()].some(draft =>
        imageDraftPaths(draft).includes(path) || imageDraftPaths(draft.failedSubmission?.submission).includes(path));
      if (!used) await adapter.remove(path);
    }
  } catch {
    // A missing directory, failed read or incomplete draft cannot prove safety.
  }
}

module.exports = { cleanupImages };
