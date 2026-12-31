const { createPdfRegionIndex } = require('./pdf-region-index');

function createPdfTracking({ emit, queueLifecycle }) {
  // PDF grants survive detachment like note grants. They have no text baseline and
  // never grant the Markdown or image tools access to a path.
  const pdfRegions = createPdfRegionIndex();
  const pdfAllowlisted = new Set();
  const pdfPaths = new Map();
  const pdfSources = new WeakMap();
  // Follow each PDF seen by the current request, including its first input.
  // A reused path must not let that request read a different file.
  const sendingPdfs = new Map();
  let preparingEvents;

  function notify(change) {
    if (preparingEvents) preparingEvents.push(change);
    else change(true);
  }

  function announceDeletion(path, reason) {
    queueLifecycle({ kind: "deleted", path });
    emit({ kind: "context/file-deleted", path, wasSent: true, ...(reason && { reason }) });
  }

  function stagePdfs(pdfs) {
    sendingPdfs.clear();
    for (const path of pdfAllowlisted) sendingPdfs.set(path, path);
    for (const { path } of pdfs) sendingPdfs.set(path, path);
  }

  function preparePdfs(pdfs) {
    stagePdfs(pdfs);
    // Replay learns the original paths from turn/started. Apply moves now,
    // but log them after that record, before any input can be accepted.
    preparingEvents = [];
    function flush(started) {
      const events = preparingEvents;
      preparingEvents = null;
      // A failed preflight must not announce files that were never sent.
      for (const change of events) change(started);
    }
    return {
      started: () => flush(true),
      finish() {
        if (preparingEvents) flush(false);
        sendingPdfs.clear();
      },
    };
  }

  function acceptPdfs(pdfs) {
    for (const pdf of pdfs) {
      const path = sendingPdfs.get(pdf.path);
      if (!path) continue;
      pdfAllowlisted.add(path);
      pdfRegions.add(pdf, path);
      if (pdf.content === 'region') continue;
      // The first addition decides whether follow-ups may pick pages.
      if (!pdfPaths.has(path)) pdfPaths.set(path, { path, totalPages: pdf.totalPages, long: pdf.content !== 'full' });
      pdfSources.set(pdf, pdfPaths.get(path));
    }
  }

  function acceptPdfResult(pdf) {
    const path = sendingPdfs.get(pdf.path);
    if (path && pdfAllowlisted.has(path)) pdfRegions.add(pdf, path);
  }

  function detachPdf(path) {
    const source = pdfPaths.get(path);
    if (!source) return false;
    source.path = null;
    return pdfPaths.delete(path);
  }

  function remove(path, redirects) {
    return detachPdf(path) || pdfAllowlisted.has(path) || [...pdfAllowlisted].some(from => redirects.get(from) === path);
  }

  function deletedFile(normalized, reason) {
    const granted = pdfAllowlisted.has(normalized);
    let sent = detachPdf(normalized) || granted;
    // Sync may recreate a deleted PDF at its original path. A rename,
    // however, must not transfer that grant to an unrelated file.
    if (reason === "renamed") pdfAllowlisted.delete(normalized);
    pdfRegions.delete(normalized);
    for (const [read, current] of sendingPdfs) {
      if (current !== normalized) continue;
      sendingPdfs.set(read, null);
      sent = true;
    }
    if (sent) notify(started => {
      if (started || granted) announceDeletion(normalized, reason);
    });
    return sent;
  }

  function rename(from, to) {
    const pdf = pdfPaths.get(from);
    for (const [read, current] of sendingPdfs) {
      if (current === from) sendingPdfs.set(read, to);
      else if (current === to) sendingPdfs.set(read, null);
    }
    detachPdf(to);
    const displaced = pdfAllowlisted.delete(to);
    const granted = pdfAllowlisted.delete(from);
    if (granted) pdfAllowlisted.add(to);
    pdfRegions.rename(from, to);
    if (pdf) {
      pdfPaths.delete(from);
      pdf.path = to;
      pdfPaths.set(to, pdf);
    }
    notify(started => {
      if (started || granted) {
        queueLifecycle({ kind: "renamed", oldPath: from, newPath: to });
        emit({ kind: "context/file-renamed", oldPath: from, newPath: to });
      } else if (displaced) {
        // Only the destination was known to the session. Revoke its grant
        // without exposing the path of the unsent replacement.
        announceDeletion(to, "renamed");
      }
    });
  }

  function clear() {
    pdfPaths.clear();
    pdfAllowlisted.clear();
    pdfRegions.clear();
    sendingPdfs.clear();
    preparingEvents = null;
  }

  const queries = {
    pdfAvailable: path => sendingPdfs.get(path) === path && pdfAllowlisted.has(path),
    pdfRegion: pdfRegions.get,
    pdfPageRegions: pdfRegions.page,
    pdfPath: pdf => pdfSources.get(pdf)?.path,
    pdfAllowlist: () => [...pdfAllowlisted],
    attachedPdfs: () => [...pdfPaths.values()].map(pdf => ({ ...pdf })),
  };
  return { stagePdfs, preparePdfs, acceptPdfs, acceptPdfResult, clear, queries,
    remove, delete: deletedFile, rename,
    has: path => pdfAllowlisted.has(path) || [...sendingPdfs.values()].includes(path),
    finish: () => sendingPdfs.clear(),
  };
}

module.exports = { createPdfTracking };
