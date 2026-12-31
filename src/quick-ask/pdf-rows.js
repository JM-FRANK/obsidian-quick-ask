// The pending PDF rows. Typing in a page field updates the row in place, so the
// field keeps the caret; a repaint caused by anything else restores it.
const { parsePageRange, formatPageList } = require('./pdf-pages');

function createPdfRows({ ui, translate, onPages, onRemove, onSubmit }) {
  let fields = new Map();

  function focused() {
    for (const [path, field] of fields) {
      if (field.ownerDocument.activeElement === field) return { path, from: field.selectionStart, to: field.selectionEnd };
    }
    return null;
  }

  function render(parent, items, previewOwner) {
    for (const { row, state, disabled } of items) {
      const element = ui.createEl(parent, 'div', { cls: `scholar-quick-ask-file-row scholar-quick-ask-pdf-row${state.status === 'error' ? ' is-error' : ''}` });
      const label = ui.createEl(element, 'div', { cls: 'scholar-quick-ask-pdf-label' });
      ui.renderInternalLink(label, { path: row.path, label: row.path.split('/').at(-1), sourcePath: row.path, previewOwner });
      const note = text => ui.createEl(label, 'span', { cls: 'scholar-quick-ask-pdf-state', text });
      if (state.status === 'reading') note(` · ${translate('pdf.reading')}`);
      else if (state.status === 'error') note(` · ${translate(`pdf.error.${state.error}`, { page: state.page, reason: state.reason })}`);
      else if (!state.long) {
        note(` · ${translate(state.totalPages === 1 ? 'pdf.wholeOne' : 'pdf.whole', { count: state.totalPages })}`);
        if (state.unseen) ui.setTooltip(label, translate(state.unseen.length === 1 ? 'pdf.unseenPage' : 'pdf.unseenPages',
          { pages: formatPageList(state.unseen, translate('pdf.pageSeparator')) }));
      }
      else renderPageField(label, row, state);
      const remove = ui.createEl(element, 'button', {
        cls: 'scholar-quick-ask-remove',
        attributes: { type: 'button', 'aria-label': translate('context.removeFile', { path: row.path }) },
      });
      ui.setIcon(remove, 'x');
      remove.disabled = disabled;
      remove.addEventListener('click', () => onRemove(row.path));
    }
  }

  function renderPageField(label, row, state) {
    const note = text => ui.createEl(label, 'span', { cls: 'scholar-quick-ask-pdf-state', text });
    note(' ( ');
    const field = ui.createEl(label, 'input', {
      cls: 'scholar-quick-ask-pdf-page-field',
      attributes: { type: 'text', inputmode: 'numeric', 'aria-label': translate('pdf.pageField') },
    });
    note(` / ${state.totalPages} )`);
    const hint = ui.createEl(label, 'small', { cls: 'scholar-quick-ask-pdf-hint', text: translate('pdf.invalidPages') });
    field.value = row.pages;
    fields.set(row.path, field);
    const mark = invalid => {
      field.classList.toggle('is-invalid', invalid);
      field.setAttribute('aria-invalid', String(invalid));
      hint.hidden = !invalid;
    };
    const describe = () => ui.setTooltip(label, field.value.trim() ? '' : translate('pdf.outlineOnly'));
    mark(state.invalid);
    describe();
    field.addEventListener('input', () => {
      onPages(row, field.value);
      mark(Boolean(parsePageRange(field.value, state.totalPages).error));
      describe();
    });
    field.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      onSubmit();
    });
  }

  return {
    // Call around the repaint of the pending area.
    keepFocus() {
      const held = focused();
      fields = new Map();
      return () => {
        const field = held && fields.get(held.path);
        if (!field) return;
        field.focus();
        field.setSelectionRange(held.from, held.to);
      };
    },
    render,
  };
}

module.exports = { createPdfRows };
