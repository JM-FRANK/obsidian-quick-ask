const { submissionSelections } = require("./history-selections");
const { settlePdfDraft } = require("./pdf-draft");

const pdfChoices = entries => JSON.stringify((entries ?? []).map(({ path, pages }) => [path, pages]));

// The submitted draft and the next editable draft have different lifetimes.
// PDF rows stay, with empty page fields, while their question is on its way.
function clearSubmittedDraft(draft, pdfs) {
  return { ...draft, ...(draft.images ? { images: [] } : {}), composer: "", pending: { ...draft.pending, selections: [], ...(draft.pending.images ? { images: [] } : {}),
    ...(pdfs?.length ? { pdfs: pdfs.map(({ path }) => ({ path, pages: "", sent: true })) } : {}) } };
}

function recoverSubmittedDraft(current, submission, { restoreDraft = true } = {}) {
  const pending = settlePdfDraft(current.pending);
  // A selection dropped during the failed send still needs its PDF row.
  for (const row of current.pending.pdfs ?? []) {
    if (row.sent && pending.selections.some(item => item.page != null && item.path === row.path)) {
      pending.pdfs.push({ path: row.path, pages: "" });
    }
  }
  const editedPdfs = pending.pdfs?.some(entry => !entry.chip &&
    (entry.pages || !submission.pdfs?.some(row => row.path === entry.path)));
  const untouched = restoreDraft && !current.composer && current.pending.selections.length === 0 && !(current.pending.images?.length) && !editedPdfs;
  const pdfs = untouched ? submission.pending.pdfs : pending.pdfs;
  return {
    ...current,
    pending,
    ...(untouched ? { composer: submission.draft, ...(current.images ? { images: [...(submission.images ?? [])] } : {}), pending: {
      files: current.pending.files,
      ...(current.pending.explorations ? { explorations: current.pending.explorations } : {}),
      selections: [...submission.pending.selections],
      ...(submission.images?.length ? { images: [...submission.images] } : {}),
      ...(pdfs ? { pdfs: [...pdfs] } : {}),
    } } : {}),
    failedSubmission: { submission, restored: untouched },
  };
}

// Identity belongs to the captured submission, never to its question text:
// submitting the same wording anew must still create a separate turn.
function prepareSubmission(messages, current, submission, retry = false) {
  const index = retry ? messages.findIndex(entry => entry.submission === submission || entry.retry === submission) : -1;
  const historySelections = submissionSelections(submission);
  const entry = { role: "user", text: submission.question, ...(submission.images?.length ? { images: submission.images } : {}),
    ...(historySelections.length ? { selections: historySelections } : {}), submission };
  const next = [...messages];
  if (index < 0) next.push(entry);
  else next[index] = entry;
  const failed = current.failedSubmission;
  const selections = submission.pending.selections;
  const restored = failed?.restored && failed.submission === submission && current.composer === submission.draft &&
    selections.length === current.pending.selections.length && selections.every((item, at) => item === current.pending.selections[at]) &&
    (submission.images ?? []).length === (current.pending.images ?? []).length &&
    (submission.images ?? []).every((path, at) => path === current.pending.images[at]) &&
    pdfChoices(current.pending.pdfs) === pdfChoices(submission.pending.pdfs);
  const draft = !retry || restored ? clearSubmittedDraft(current, submission.pdfs?.filter(row => !row.selectionOnly)) : current;
  // `cleared`: this retry took the restored draft, so a failure hands it back.
  return { messages: next, entry, cleared: Boolean(retry && restored), draft: { ...draft, failedSubmission: null } };
}

module.exports = { clearSubmittedDraft, recoverSubmittedDraft, prepareSubmission };
