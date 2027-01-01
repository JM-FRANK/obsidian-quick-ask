const { createPdfAttachments } = require("./pdf-attachments");
const { pdfRows, syncPdfChips, renamePdfDraft, pageChoice } = require("./pdf-draft");
const { renamePdfSelections } = require("./pdf-input");

function createPdfSubmission({ environment, trackerFor, options, onChange }) {
  // Rows hold exact Vault paths, whose names may hold link syntax.
  const attachments = createPdfAttachments({
    prepare: (path, options) => environment.pdfs.prepare(path, options),
    exists: path => environment.vault.exists(path) && environment.vault.resolveRole(path) === "pdf",
    onChange,
  });

  function pendingPdfRows(sessionId, pending, composer) {
    const attached = sessionId ? trackerFor?.(sessionId)?.attachedPdfs?.() ?? [] : [];
    const chips = composer?.markers;
    if (chips) {
      pending = syncPdfChips(pending, chips, text => {
        const file = environment.vault.resolveReference(text);
        return file.status === "supported" ? file.path : null;
      }, attached);
    }
    return { pending, rows: pdfRows({ pending, chips: composer?.paths ?? [], attached }) };
  }

  function prepareForSend(sessionId, submission, reservation, retry) {
    const tracker = trackerFor?.(sessionId);
    return attachments.prepareForSend(sessionId, submission.pdfs, {
      retry, selections: () => submission.pending.selections,
      ...options(sessionId), signal: reservation?.controller.signal,
      attachedAt: path => tracker?.attachedPdfs?.().find(pdf => pdf.path === path) ?? null,
    });
  }

  return { attachments, pendingPdfRows, prepareForSend };
}

// The tracker copies selections in draft order. Replayed additions may
// have separate object identities. Never put final IDs on a retry draft.
function withSelectionImages(additions, pending, selectionImages) {
  const selections = pending.selections.filter(item => item.page != null);
  let index = 0;
  return additions.map(item => {
    if (item.kind !== 'selection' || item.page == null) return item;
    const { images, ...selection } = item;
    const source = selections[index++];
    const refs = selectionImages?.get(source);
    // A move while notes were read changes the draft, but the image
    // and its path in this question were frozen together.
    return refs ? { ...selection, path: source.path, images: refs } : selection;
  });
}

// Only unaccepted document choices need replay. The submission builds
// its selection tasks from the draft, including after a restart.
function retryPdfs(turn) {
  return turn?.pdfDetails?.filter(pdf => pdf.content !== 'region' && pdf.totalPages == null).map(pageChoice);
}

// The tracker has already moved the grant and its staged selections.
// Like a note, a previously sent PDF stays authorized after removal.
function followPdfRename({ drafts, views, trackerFor }, from, to) {
  const sent = id => trackerFor(id)?.pdfAllowlist?.().includes(to);
  const submissions = new Set();
  const moved = new Map();
  const rename = pending => renamePdfDraft(pending, from, to, moved);
  for (const [id, draft] of drafts) {
    if (!sent(id)) continue;
    drafts.set(id, { ...draft, pending: rename(draft.pending) });
    submissions.add(draft.failedSubmission?.submission);
  }
  for (const view of views) {
    if (sent(view.activeSessionId)) {
      view.pending = rename(view.pending);
      submissions.add(view.lastSubmission);
      for (const entry of view.messages) {
        submissions.add(entry.retry ?? entry.submission);
        for (const selection of entry.selections ?? []) {
          if (selection.page != null && selection.path === from) selection.path = to;
        }
      }
    }
    for (const [id, reservation] of view.sendReservations) {
      // A first attachment is already being read, even though the session
      // cannot grant it until acceptance. Its rows follow the move too.
      const submission = reservation?.stagedEntry?.submission;
      if (sent(id) || submission?.pdfs?.some(row => row.path === from)) submissions.add(submission);
    }
  }
  for (const submission of submissions) {
    if (!submission) continue;
    // In place: a send that is still reading holds these rows.
    for (const row of submission.pdfs ?? []) if (row.path === from) row.path = to;
    submission.pending = rename(submission.pending);
    if (submission.additions) submission.additions = renamePdfSelections(submission.additions, from, to);
  }
}

module.exports = { createPdfSubmission, followPdfRename, retryPdfs, withSelectionImages };
